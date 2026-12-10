import { createHash } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Transform } from "node:stream";
import { DestinationPolicy, systemResolver, type ResolvedAddress, type Resolver } from "./destination.js";
import type {
  NetworkAdapter,
  RedirectHop,
  RetrievalErrorCategory,
  RetrievalFailure,
  RetrievalLimits,
  RetrievalRequest,
  RetrievalResult,
  RetrievalSuccess,
} from "./types.js";

export const WEB_ADAPTER_VERSION = "0.1.0";

export const DEFAULT_LIMITS: RetrievalLimits = {
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 15_000,
  maxRedirects: 3,
  maxBytes: 2 * 1024 * 1024,
  maxWireBytes: 2 * 1024 * 1024,
  maxCompressionRatio: 50,
  sameOriginRedirects: false,
};

export interface WebAdapterOptions {
  policy?: DestinationPolicy;
  resolver?: Resolver;
  /** Upper bounds a request may not exceed. Defaults to DEFAULT_LIMITS. */
  limits?: Partial<RetrievalLimits>;
  /** Sent on every request. Identify the crawler; never a person. */
  userAgent?: string;
  /** Allow https -> http redirects. Off by default. */
  allowDowngrade?: boolean;
}

class Stop extends Error {
  constructor(
    readonly category: RetrievalErrorCategory,
    message: string,
    readonly status?: number,
    readonly mediaType?: string,
  ) {
    super(message);
  }
}

function mediaTypeOf(contentType: string | undefined): { mediaType?: string; charset?: string } {
  if (!contentType) return {};
  const [type, ...params] = contentType.split(";");
  const mediaType = type!.trim().toLowerCase();
  const charset = params
    .map((p) => p.trim().toLowerCase())
    .find((p) => p.startsWith("charset="))
    ?.slice(8)
    .replace(/"/g, "");
  return { mediaType, ...(charset ? { charset } : {}) };
}

/** Whether a media type is accepted by any pattern ("a/b", "a/*", "a/*+json"). */
export function acceptsMediaType(accept: readonly string[], mediaType: string | undefined): boolean {
  if (!mediaType) return false;
  const [top, sub = ""] = mediaType.split("/");
  return accept.some((pattern) => {
    const p = pattern.toLowerCase();
    if (p === "*/*") return true;
    if (p === mediaType) return true;
    const [pt, ps = ""] = p.split("/");
    if (pt !== top) return false;
    if (ps === "*") return true;
    if (ps.startsWith("*+")) return sub.endsWith(ps.slice(1));
    return false;
  });
}

function hostOf(url: URL): string {
  // URL.hostname keeps IPv6 brackets.
  return url.hostname.replace(/^\[|\]$/g, "");
}

function portOf(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

/**
 * HTTP(S) retrieval for the public web.
 *
 * Guarantees: only http/https; only allowed ports; every hostname resolved once and
 * every resolved address checked against the destination policy; the socket is pinned
 * to the checked address (a second DNS answer is never used); every redirect is
 * revalidated the same way; bodies are bounded on the wire and after decoding; nothing
 * returned is executed or interpreted here. `.onion` hosts are refused: they belong to
 * a separate Tor adapter.
 */
export class WebNetworkAdapter implements NetworkAdapter {
  readonly network = "web" as const;
  readonly id = "web-http";
  readonly version = WEB_ADAPTER_VERSION;
  readonly #policy: DestinationPolicy;
  readonly #resolver: Resolver;
  readonly #max: RetrievalLimits;
  readonly #userAgent: string;
  readonly #allowDowngrade: boolean;

  constructor(options: WebAdapterOptions = {}) {
    this.#policy = options.policy ?? new DestinationPolicy();
    this.#resolver = options.resolver ?? systemResolver;
    this.#max = { ...DEFAULT_LIMITS, ...options.limits };
    this.#userAgent = options.userAgent ?? "AppPortSearchBot/0.1 (+https://appport.dev/search/bot)";
    this.#allowDowngrade = options.allowDowngrade ?? false;
  }

  #limits(request: RetrievalRequest): RetrievalLimits {
    const req = request.limits ?? {};
    const min = (k: keyof RetrievalLimits) => Math.min(Number(req[k] ?? this.#max[k]), Number(this.#max[k]));
    return {
      connectTimeoutMs: min("connectTimeoutMs"),
      totalTimeoutMs: min("totalTimeoutMs"),
      maxRedirects: min("maxRedirects"),
      maxBytes: min("maxBytes"),
      maxWireBytes: min("maxWireBytes"),
      maxCompressionRatio: min("maxCompressionRatio"),
      // A credential is bound to the origin it was configured for.
      sameOriginRedirects: request.authorization !== undefined ? true : (req.sameOriginRedirects ?? this.#max.sameOriginRedirects),
    };
  }

  /** Parse and check a URL without network access. */
  #checkUrl(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Stop("invalid-url", "not an absolute URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Stop("unsupported-scheme", `scheme ${url.protocol} is not retrievable`);
    if (url.username || url.password) throw new Stop("invalid-url", "URLs with credentials are refused");
    const host = hostOf(url);
    if (host.endsWith(".onion")) throw new Stop("network-mismatch", ".onion destinations require the Tor network adapter");
    if (!this.#policy.ports.has(portOf(url))) throw new Stop("blocked-port", `port ${portOf(url)} is not allowed`);
    if (isIP(host) === 0) {
      const refusal = this.#policy.hostRefusal(host);
      if (refusal) throw new Stop("blocked-destination", refusal);
    }
    return url;
  }

  /** Resolve once; every answer must be allowed. Returns the address to pin to. */
  async #destination(url: URL): Promise<ResolvedAddress> {
    const host = hostOf(url);
    const literal = isIP(host);
    let addresses: ResolvedAddress[];
    if (literal) {
      addresses = [{ address: host, family: literal === 6 ? 6 : 4 }];
    } else {
      try {
        addresses = await this.#resolver(host);
      } catch (error) {
        throw new Stop("dns-failure", `could not resolve ${host}: ${(error as Error).message}`);
      }
    }
    if (addresses.length === 0) throw new Stop("dns-failure", `no addresses for ${host}`);
    const refused = addresses.find((a) => !this.#policy.isAllowedAddress(a.address));
    if (refused) throw new Stop("blocked-destination", `${host} resolves to a non-public address`);
    return addresses[0]!;
  }

  async retrieve(request: RetrievalRequest): Promise<RetrievalResult> {
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const limits = this.#limits(request);
    const redirects: RedirectHop[] = [];
    let currentUrl = request.url;
    let remoteAddress: string | undefined;

    const total = new AbortController();
    const timer = setTimeout(() => total.abort(new Stop("timeout", "retrieval exceeded its total time limit")), limits.totalTimeoutMs);
    const onAbort = () => total.abort(new Stop("aborted", "retrieval was cancelled"));
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const base = () => {
      const completed = Date.now();
      return {
        requestedUrl: request.url,
        url: currentUrl,
        network: "web" as const,
        redirects,
        ...(remoteAddress ? { remoteAddress } : {}),
        startedAt,
        completedAt: new Date(completed).toISOString(),
        durationMs: completed - started,
        adapter: { id: this.id, version: this.version },
      };
    };

    try {
      if (request.network !== "web") throw new Stop("network-mismatch", `the web adapter cannot retrieve from network ${request.network}`);
      if (request.signal?.aborted) throw new Stop("aborted", "retrieval was cancelled");
      const origin = this.#checkUrl(request.url).origin;
      for (let hop = 0; ; hop++) {
        const url = this.#checkUrl(currentUrl);
        if (limits.sameOriginRedirects && hop > 0 && url.origin !== origin) {
          throw new Stop("redirect-blocked", "redirect left the requested origin");
        }
        const pinned = await this.#destination(url);
        if (total.signal.aborted) throw total.signal.reason;
        remoteAddress = pinned.address;
        const response = await this.#send(url, pinned, request, hop === 0, limits, total.signal);
        const status = response.statusCode ?? 0;

        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          const location = response.headers.location;
          if (!location) throw new Stop("protocol-error", `redirect ${status} without Location`, status);
          if (redirects.length >= limits.maxRedirects) throw new Stop("too-many-redirects", `more than ${limits.maxRedirects} redirects`, status);
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            throw new Stop("redirect-blocked", "redirect Location is not a valid URL", status);
          }
          if (url.protocol === "https:" && next.protocol === "http:" && !this.#allowDowngrade) {
            throw new Stop("redirect-blocked", "redirect downgrades https to http", status);
          }
          next.hash = "";
          redirects.push({ from: url.toString(), to: next.toString(), status });
          currentUrl = next.toString();
          continue;
        }

        const headers = {
          ...(typeof response.headers["content-type"] === "string" ? { contentType: response.headers["content-type"] } : {}),
          ...(typeof response.headers.etag === "string" ? { etag: response.headers.etag } : {}),
          ...(typeof response.headers["last-modified"] === "string" ? { lastModified: response.headers["last-modified"] } : {}),
          ...(typeof response.headers["cache-control"] === "string" ? { cacheControl: response.headers["cache-control"] } : {}),
          ...(typeof response.headers["content-encoding"] === "string" ? { contentEncoding: response.headers["content-encoding"] } : {}),
        };
        const { mediaType, charset } = mediaTypeOf(headers.contentType);

        if (status === 304 && hop === 0 && request.conditional) {
          response.resume();
          const success: RetrievalSuccess = {
            ok: true,
            ...base(),
            status,
            notModified: true,
            headers,
            body: new Uint8Array(),
            bytes: 0,
            wireBytes: 0,
            ...(mediaType ? { mediaType } : {}),
          };
          return success;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          const category: RetrievalErrorCategory =
            status === 404 ? "not-found" : status === 410 ? "gone" : status === 429 ? "rate-limited" : status >= 500 ? "server-error" : "client-error";
          throw new Stop(category, `HTTP ${status}`, status, mediaType);
        }
        if (!acceptsMediaType(request.accept, mediaType)) {
          response.resume();
          throw new Stop("unsupported-content-type", `content type ${mediaType ?? "(none)"} is not accepted`, status, mediaType);
        }
        const declared = Number(response.headers["content-length"]);
        if (Number.isFinite(declared) && declared > limits.maxWireBytes) {
          response.resume();
          throw new Stop("too-large", `declared length ${declared} exceeds ${limits.maxWireBytes}`, status, mediaType);
        }
        const { body, wireBytes } = await readBody(response, headers.contentEncoding, limits, status, mediaType);
        const success: RetrievalSuccess = {
          ok: true,
          ...base(),
          status,
          notModified: false,
          headers,
          body,
          bytes: body.byteLength,
          wireBytes,
          contentHash: `sha256:${createHash("sha256").update(body).digest("hex")}`,
          ...(mediaType ? { mediaType } : {}),
          ...(charset ? { charset } : {}),
        };
        return success;
      }
    } catch (error) {
      const stop =
        error instanceof Stop
          ? error
          : total.signal.reason instanceof Stop
            ? total.signal.reason
            : classifySocketError(error);
      const failure: RetrievalFailure = {
        ok: false,
        ...base(),
        category: stop.category,
        message: stop.message,
        ...(stop.status !== undefined ? { status: stop.status } : {}),
        ...(stop.mediaType ? { mediaType: stop.mediaType } : {}),
      };
      return failure;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  #send(
    url: URL,
    pinned: ResolvedAddress,
    request: RetrievalRequest,
    firstHop: boolean,
    limits: RetrievalLimits,
    signal: AbortSignal,
  ): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      // Every lookup for this request answers with the address that was checked.
      const lookup: LookupFunction = (_hostname, options, callback) => {
        if ((options as { all?: boolean }).all) {
          (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      };
      const headers: Record<string, string> = {
        "user-agent": this.#userAgent,
        accept: request.accept.join(", "),
        "accept-encoding": "gzip, deflate, br",
      };
      if (request.authorization !== undefined) headers["authorization"] = request.authorization;
      if (firstHop && request.conditional?.etag) headers["if-none-match"] = request.conditional.etag;
      if (firstHop && request.conditional?.lastModified) headers["if-modified-since"] = request.conditional.lastModified;
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const host = hostOf(url);
      const req = send(
        {
          protocol: url.protocol,
          hostname: host,
          port: portOf(url),
          path: `${url.pathname}${url.search}`,
          method: "GET",
          headers,
          agent: false,
          lookup,
          ...(url.protocol === "https:" && isIP(host) === 0 ? { servername: host } : {}),
          signal,
        },
        (response) => {
          // Belt and braces: the connected peer must be the checked address.
          const peer = response.socket?.remoteAddress?.replace(/^::ffff:/, "");
          if (peer && peer !== pinned.address.replace(/^::ffff:/, "")) {
            response.destroy();
            reject(new Stop("blocked-destination", "connected peer differs from the checked address"));
            return;
          }
          resolve(response);
        },
      );
      const connectTimer = setTimeout(() => req.destroy(new Stop("timeout", "connection was not established in time")), limits.connectTimeoutMs);
      req.on("socket", (socket) => {
        const done = () => clearTimeout(connectTimer);
        socket.once(url.protocol === "https:" ? "secureConnect" : "connect", done);
        socket.once("close", done);
      });
      req.on("error", (error) => {
        clearTimeout(connectTimer);
        reject(signal.aborted && signal.reason instanceof Stop ? signal.reason : error);
      });
      req.end();
    });
  }
}

function classifySocketError(error: unknown): Stop {
  const code = (error as { code?: string })?.code ?? "";
  const message = (error as Error)?.message ?? String(error);
  if (code === "ABORT_ERR") return new Stop("aborted", "retrieval was cancelled");
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ETIMEDOUT"].includes(code)) return new Stop("connect-failure", message);
  if (code.startsWith("ERR_TLS") || code.includes("CERT") || code === "EPROTO" || /certificate|ssl|tls/i.test(message)) {
    return new Stop("tls-failure", message);
  }
  if (code === "HPE_INVALID_CONSTANT" || code.startsWith("HPE_")) return new Stop("protocol-error", message);
  return new Stop("connect-failure", message);
}

async function readBody(
  response: IncomingMessage,
  encoding: string | undefined,
  limits: RetrievalLimits,
  status: number,
  mediaType: string | undefined,
): Promise<{ body: Uint8Array; wireBytes: number }> {
  const enc = (encoding ?? "identity").trim().toLowerCase();
  let decoder: Transform | undefined;
  if (enc === "gzip" || enc === "x-gzip") decoder = createGunzip();
  else if (enc === "deflate") decoder = createInflate();
  else if (enc === "br") decoder = createBrotliDecompress();
  else if (enc !== "identity" && enc !== "") {
    response.resume();
    throw new Stop("decompression-failure", `unsupported content-encoding ${enc}`, status, mediaType);
  }

  return new Promise((resolve, reject) => {
    let wireBytes = 0;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let settled = false;
    const fail = (stop: Stop) => {
      if (settled) return;
      settled = true;
      response.destroy();
      decoder?.destroy();
      reject(stop);
    };
    response.on("data", (chunk: Buffer) => {
      wireBytes += chunk.byteLength;
      if (wireBytes > limits.maxWireBytes) fail(new Stop("too-large", `body exceeds ${limits.maxWireBytes} bytes on the wire`, status, mediaType));
    });
    const out = decoder ? response.pipe(decoder) : response;
    out.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > limits.maxBytes) {
        fail(new Stop("too-large", `decoded body exceeds ${limits.maxBytes} bytes`, status, mediaType));
        return;
      }
      if (decoder && bytes > 64 * 1024 && bytes > wireBytes * limits.maxCompressionRatio) {
        fail(new Stop("too-large", `compression ratio exceeds ${limits.maxCompressionRatio}:1`, status, mediaType));
        return;
      }
      chunks.push(chunk);
    });
    out.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ body: new Uint8Array(Buffer.concat(chunks)), wireBytes });
    });
    out.on("error", (error: Error) => {
      if (error instanceof Stop) fail(error);
      else if (decoder && out === decoder) fail(new Stop("decompression-failure", error.message, status, mediaType));
      else fail(classifySocketError(error));
    });
    response.on("error", (error: Error) => fail(error instanceof Stop ? error : classifySocketError(error)));
    response.on("aborted", () => fail(new Stop("connect-failure", "response was aborted", status, mediaType)));
  });
}
