/**
 * The provider-neutral web search contract.
 *
 * An adapter turns a `WebQuery` into one upstream request and normalizes the answer into
 * `ProviderResult`s. Everything provider-specific stays inside the adapter: field names,
 * score semantics, pagination style and error shapes. The public Search API is built only
 * from the normalized fields below, so replacing or adding a provider does not change it.
 *
 * Normalization never invents metadata. A field the provider did not supply is absent;
 * it is not defaulted, guessed or derived from another field. The provider's original
 * fields for each result are kept beside the normalized ones (`original`), for evidence
 * and debugging inside this process; they are not part of the public response.
 */

/** What a caller may ask of a web provider. Each adapter declares which parts it supports. */
export interface WebQuery {
  q: string;
  /** Results wanted from this request (the adapter clamps to its maximum). */
  limit: number;
  /** Zero-based offset into the provider's result window, for providers that paginate by offset. */
  offset?: number;
  /** ISO 3166-1 alpha-2 country, e.g. "us". */
  country?: string;
  /** ISO 639-1 language, e.g. "en". */
  language?: string;
  /** Only results from these domains (and their subdomains). */
  includeDomains?: string[];
  /** No results from these domains (or their subdomains). */
  excludeDomains?: string[];
  /** Only results published or updated within this window. */
  freshness?: "day" | "week" | "month" | "year";
  /** "strict" by default. */
  safeSearch?: "off" | "moderate" | "strict";
}

export type WebQueryFeature = "offset" | "country" | "language" | "includeDomains" | "excludeDomains" | "freshness" | "safeSearch";

/** What the provider's terms allow us to do with its output, as recorded in the provider ADR. */
export interface RetentionTerms {
  /** Where the terms were read, and when. */
  source: { url: string; reviewed: string }[];
  /** May responses be cached at all, and for how long (seconds)? 0 = no caching. */
  cacheSeconds: number;
  /** May one customer's cached response be served to another? */
  shareAcrossCustomers: boolean;
  /** May results be stored durably (ledger, index, files)? */
  durableStorage: boolean;
  /** Display obligations shown with every result from this provider, verbatim. */
  attribution?: string;
  /** Plain statement of the commercial-use position, for status and docs. */
  commercialUse: "permitted" | "permitted-with-conditions" | "requires-written-authorization" | "prohibited";
  notes: string;
}

export interface ProviderDescriptor {
  /** Stable id, e.g. "brave". */
  id: string;
  name: string;
  /** Upstream API version or adapter-observed API identity. */
  apiVersion: string;
  /** Largest `limit` one request may ask for. */
  maxResultsPerRequest: number;
  /** Largest offset the provider honours, if it paginates by offset. */
  maxOffset?: number;
  features: readonly WebQueryFeature[];
  /** What a provider score means, or null when the provider supplies none. Scores are never compared across providers. */
  scoreSemantics: string | null;
  retention: RetentionTerms;
}

/** One normalized result. Optional fields are present only when the provider supplied them. */
export interface ProviderResult {
  /** The URL as normalized conservatively (see canonicalUrl); the key for duplicate detection. */
  url: string;
  /** The URL exactly as the provider returned it. */
  providerUrl: string;
  /** A human-readable URL, when the provider supplied one. */
  displayUrl?: string;
  title?: string;
  snippet?: string;
  /** Host of `url`, lower-case. Derived from the URL itself, not from provider claims. */
  domain: string;
  /** Publication or update date exactly as the provider stated it. */
  published?: { value: string; iso?: string };
  /** 1-based position in the provider's response, after offset. */
  rank: number;
  /** The provider's own score, on its own scale (see ProviderDescriptor.scoreSemantics). */
  score?: number;
  language?: string;
  /** The provider's original fields for this result, unmodified (bounded). Not part of the public API. */
  original: Record<string, unknown>;
}

export interface ProviderUsage {
  /** Upstream requests made (retries included). */
  requests: number;
  /** Cost reported by the provider, in its unit, when it reports one. */
  reportedCost?: { amount: number; unit: string };
  /** Cost estimated from the configured price, when configured. Not an invoice. */
  estimatedCostUsd?: number;
}

export interface ProviderPage {
  results: ProviderResult[];
  /** The provider's own request identifier, when it supplies one. */
  requestId?: string;
  /** When the response was received. */
  retrievedAt: string;
  /** Whether the provider indicated more results exist beyond this page. Undefined = it did not say. */
  moreAvailable?: boolean;
  /** Notices from the provider or the adapter: ignored filters, altered queries, dropped results. */
  warnings: string[];
  usage: ProviderUsage;
}

export type ProviderErrorCategory =
  | "not-configured"
  | "invalid-request"
  | "unauthorized"
  | "quota-exhausted"
  | "rate-limited"
  | "timeout"
  | "cancelled"
  | "upstream-error"
  | "network-error"
  | "invalid-response"
  | "response-too-large"
  | "circuit-open"
  | "busy";

export class ProviderError extends Error {
  constructor(
    readonly category: ProviderErrorCategory,
    message: string,
    readonly options: { retryable?: boolean; retryAfterMs?: number; status?: number } = {},
  ) {
    super(message);
    this.name = "ProviderError";
  }
  get retryable(): boolean {
    return this.options.retryable ?? false;
  }
}

/** The transport an adapter uses: bounded, cancellable, never logging secrets. */
export interface ProviderHttp {
  getJson(url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{ status: number; headers: Headers; json: unknown }>;
  postJson(url: string, body: unknown, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<{ status: number; headers: Headers; json: unknown }>;
}

export interface WebSearchProvider {
  readonly descriptor: ProviderDescriptor;
  /** One upstream request. Throws ProviderError. Must honour `signal`. */
  search(query: WebQuery, context: { http: ProviderHttp; signal: AbortSignal }): Promise<ProviderPage>;
}
