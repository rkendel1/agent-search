/**
 * The retrieval contract. Independent of any search provider and of any network:
 * a `NetworkAdapter` implements it for one network (web today; Tor and authorized
 * private networks are separate adapters behind the same boundary).
 */

export type RetrievalNetwork = "web" | "tor" | "private";

export interface RetrievalRequest {
  /** An explicitly supplied absolute URL. Treated as untrusted. */
  url: string;
  network: RetrievalNetwork;
  /**
   * Accepted media types. Exact ("application/json"), structured-suffix
   * ("application/*+json") or top-level wildcard ("text/*"). A response whose
   * type matches none is refused unread.
   */
  accept: readonly string[];
  /** Conditional retrieval from an earlier response. */
  conditional?: { etag?: string; lastModified?: string };
  /** Per-request overrides of the adapter's limits (never above the adapter's maximums). */
  limits?: Partial<RetrievalLimits>;
  /**
   * An Authorization header value for an explicitly configured endpoint (a federation peer).
   * Sending one forces same-origin redirects: a credential never follows a redirect to
   * another origin. Never recorded in results, evidence or logs.
   */
  authorization?: string;
  signal?: AbortSignal;
}

export interface RetrievalLimits {
  /** Time allowed to establish a connection (per hop). */
  connectTimeoutMs: number;
  /** Total time for the whole retrieval including redirects. */
  totalTimeoutMs: number;
  maxRedirects: number;
  /** Maximum decoded body size. */
  maxBytes: number;
  /** Maximum bytes on the wire (compressed). */
  maxWireBytes: number;
  /** Maximum decoded/compressed ratio before a body is treated as a decompression bomb. */
  maxCompressionRatio: number;
  /** Refuse redirects that leave the requested origin. */
  sameOriginRedirects: boolean;
}

export interface RedirectHop {
  from: string;
  to: string;
  status: number;
}

export type RetrievalErrorCategory =
  | "invalid-url"
  | "unsupported-scheme"
  | "blocked-destination"
  | "blocked-port"
  | "network-mismatch"
  | "network-unavailable"
  | "dns-failure"
  | "connect-failure"
  | "tls-failure"
  | "timeout"
  | "aborted"
  | "too-many-redirects"
  | "redirect-blocked"
  | "not-found"
  | "gone"
  | "rate-limited"
  | "client-error"
  | "server-error"
  | "unsupported-content-type"
  | "too-large"
  | "decompression-failure"
  | "protocol-error";

/** Whether retrying later could change the outcome. Pure classification; callers decide. */
export function isRetryable(category: RetrievalErrorCategory): boolean {
  return ["dns-failure", "connect-failure", "timeout", "rate-limited", "server-error", "tls-failure"].includes(category);
}

interface RetrievalBase {
  requestedUrl: string;
  /** The URL that produced the final response (after redirects). */
  url: string;
  network: RetrievalNetwork;
  redirects: RedirectHop[];
  /** The address actually connected to for the final hop. */
  remoteAddress?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  /** The adapter that performed the retrieval, for provenance. */
  adapter: { id: string; version: string };
}

export interface RetrievalSuccess extends RetrievalBase {
  ok: true;
  status: number;
  /** True for a 304 answer to a conditional request: no body, the earlier content stands. */
  notModified: boolean;
  /** Lower-case media type without parameters, e.g. "application/json". */
  mediaType?: string;
  charset?: string;
  headers: { contentType?: string; etag?: string; lastModified?: string; cacheControl?: string; contentEncoding?: string };
  /** Decoded body. Empty when notModified. */
  body: Uint8Array;
  bytes: number;
  wireBytes: number;
  /** "sha256:<hex>" of the decoded body; absent when notModified. */
  contentHash?: string;
}

export interface RetrievalFailure extends RetrievalBase {
  ok: false;
  category: RetrievalErrorCategory;
  message: string;
  status?: number;
  /** Media type of a refused response, when known. */
  mediaType?: string;
}

export type RetrievalResult = RetrievalSuccess | RetrievalFailure;

/** One network's retrieval implementation. */
export interface NetworkAdapter {
  readonly network: RetrievalNetwork;
  readonly id: string;
  readonly version: string;
  retrieve(request: RetrievalRequest): Promise<RetrievalResult>;
}
