import { ProviderError, type ProviderHttp } from "./contract.js";

/**
 * The transport for provider adapters: cancellable, size-bounded, and quiet about secrets.
 *
 * Provider endpoints are fixed operator-configured hosts, not untrusted destinations, so
 * this does not go through the Retriever's destination policy; it does refuse anything
 * but https (http only for an explicitly allowed loopback test endpoint), bounds the body
 * it will read, and never includes request headers (which carry the provider key) or the
 * full URL query (which carries the user's query) in errors.
 */
export interface BoundedHttpOptions {
  maxResponseBytes?: number;
  /** Allow plain http to loopback hosts (tests and local fixtures only). */
  allowInsecureLoopback?: boolean;
  fetch?: typeof fetch;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function boundedHttp(options: BoundedHttpOptions = {}): ProviderHttp {
  const max = options.maxResponseBytes ?? 2 * 1024 * 1024;
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  const check = (raw: string): URL => {
    const u = new URL(raw);
    if (u.protocol === "https:") return u;
    if (u.protocol === "http:" && options.allowInsecureLoopback && LOOPBACK.has(u.hostname)) return u;
    throw new ProviderError("invalid-request", "provider endpoints must use https");
  };

  async function send(url: string, init: RequestInit & { signal: AbortSignal }): Promise<{ status: number; headers: Headers; json: unknown }> {
    const u = check(url);
    let res: Response;
    try {
      res = await doFetch(u, { ...init, redirect: "error" });
    } catch (e) {
      if (init.signal.aborted) throw abortError(init.signal);
      throw new ProviderError("network-error", `could not reach ${u.host}: ${(e as Error).name}`, { retryable: true });
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > max) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderError("response-too-large", `response of ${declared} bytes exceeds ${max}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      const reader = res.body?.getReader();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > max) {
            await reader.cancel().catch(() => {});
            throw new ProviderError("response-too-large", `response exceeds ${max} bytes`);
          }
          chunks.push(value);
        }
      }
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if (init.signal.aborted) throw abortError(init.signal);
      throw new ProviderError("network-error", `connection to ${u.host} failed while reading`, { retryable: true });
    }
    const text = Buffer.concat(chunks).toString("utf8");
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        if (res.ok) throw new ProviderError("invalid-response", `${u.host} returned a body that is not JSON (HTTP ${res.status})`);
      }
    }
    return { status: res.status, headers: res.headers, json };
  }

  return {
    getJson: (url, init) => send(url, { method: "GET", headers: { accept: "application/json", ...init.headers }, signal: init.signal }),
    postJson: (url, body, init) => send(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...init.headers }, body: JSON.stringify(body), signal: init.signal }),
  };
}

export function abortError(signal: AbortSignal): ProviderError {
  const reason = signal.reason as { name?: string } | undefined;
  return reason?.name === "TimeoutError" ? new ProviderError("timeout", "the provider did not answer in time", { retryable: true }) : new ProviderError("cancelled", "the request was cancelled");
}

/** Map an HTTP status from a provider to a category. Adapters may refine with provider-specific codes. */
export function statusError(status: number, provider: string, retryAfter?: string | null): ProviderError {
  const after = parseRetryAfter(retryAfter);
  if (status === 401 || status === 403) return new ProviderError("unauthorized", `${provider} rejected the configured credentials (HTTP ${status})`, { status });
  if (status === 402) return new ProviderError("quota-exhausted", `${provider} reports the plan or credit is exhausted (HTTP ${status})`, { status });
  if (status === 429) return new ProviderError("rate-limited", `${provider} rate limit reached (HTTP 429)`, { status, retryable: true, ...(after !== undefined ? { retryAfterMs: after } : {}) });
  if (status === 400 || status === 404 || status === 422) return new ProviderError("invalid-request", `${provider} rejected the request (HTTP ${status})`, { status });
  if (status >= 500) return new ProviderError("upstream-error", `${provider} failed (HTTP ${status})`, { status, retryable: status !== 501 });
  return new ProviderError("invalid-response", `${provider} answered with unexpected HTTP ${status}`, { status });
}

export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const s = Number(value);
  if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : undefined;
}
