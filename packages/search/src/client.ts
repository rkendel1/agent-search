/**
 * A small client for the AppPort Search REST API. No dependencies; uses `fetch`.
 *
 *   import { SearchClient } from "@appport/search/client";
 *   const search = new SearchClient({ baseUrl: "http://127.0.0.1:8787", apiKey: process.env.APPPORT_SEARCH_API_KEY! });
 *   const { results } = await search.query({ q: "weather" });
 */

export interface SearchClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  /** Per-request timeout. Default 30 s (browser inspections can take that long). */
  timeoutMs?: number;
}

export class SearchApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "SearchApiError";
  }
}

export interface QueryInput {
  q?: string;
  types?: string[];
  filters?: { protocols?: string[]; networks?: string[]; status?: string[]; labels?: string[]; sourceKinds?: string[]; availability?: string[]; publisherClaimed?: boolean };
  limit?: number;
  cursor?: string;
  /** Where results come from. Default ["index"], or ["web"] when types is ["webpage"]. */
  sources?: ("index" | "web")[];
  web?: { country?: string; language?: string; includeDomains?: string[]; excludeDomains?: string[]; freshness?: "day" | "week" | "month" | "year"; safeSearch?: "off" | "moderate" | "strict" };
}

/** A general web search result: transient, unverified, from a named provider. */
export interface WebResultItem {
  source: "web";
  id: string;
  type: "webpage";
  url: string;
  displayUrl?: string;
  title?: string;
  description?: string;
  domain: string;
  published?: { value: string; iso?: string };
  language?: string;
  provider: { id: string; name: string; rank: number; score?: { value: number; semantics: string }; requestId?: string; retrievedAt: string };
  labels: string[];
  evidence: { indexed: null; retrieved: { methods: [] }; observed: { availability: "unknown" }; publisherClaimed: false; verified: []; sourceKinds: ["search-provider"]; contentRetrieved: false; browserRendered: false };
  retention: { storage: "transient"; cacheSeconds: number; sharedAcrossCustomers: boolean; attribution?: string };
  duplicates?: { removedRanks: number[] };
  possibleDuplicateOf?: string;
  matchedTerms: string[];
  ranking?: { position: number; tier?: "verified" | "unverified"; source?: "index" | "web"; sourcePosition?: number; termCoverage?: number; matchedTerms?: string[] };
}

export interface SourceReport {
  status: "ok" | "failed" | "skipped" | "exhausted";
  returned: number;
  total?: number;
  totalAvailable?: "unknown";
  provider?: { id: string; name: string; requestId?: string; retrievedAt?: string; cached: boolean; attempts: number; moreAvailable?: boolean };
  offset?: number;
  warnings?: string[];
  duplicatesRemoved?: number;
  error?: { category: string; message: string; retryable: boolean; retryAfterMs?: number };
  note?: string;
}

/** The answer to a request that includes the web source. There is no overall total. */
export interface MixedQueryOutput {
  results: (SearchResultItem | WebResultItem)[];
  nextCursor?: string;
  sources: { index?: SourceReport; web?: SourceReport };
  request: { sources: ("index" | "web")[]; sourcesDefaulted: boolean; limit: number };
  ordering: string;
  partial: boolean;
  notice: string;
  index?: QueryOutput["index"];
  coverage?: QueryOutput["coverage"];
}

export interface SearchResultItem {
  source?: "index";
  id: string;
  type: string;
  title: string;
  description?: string;
  url?: string;
  status: string;
  network: string;
  protocols: string[];
  tags: string[];
  labels: string[];
  score: number;
  matchedTerms: string[];
  capabilities: { id: string; title: string }[];
  providers: { id: string; type: string; title: string }[];
  evidence: {
    indexed: { generation: number; indexedAt: string };
    retrieved: { methods: ("http" | "browser" | "submitted")[]; lastObservedAt?: string };
    observed: { availability: string };
    publisherClaimed: boolean;
    verified: string[];
    /** Labels whose checks expired and were not repeated. */
    expired?: string[];
    sourceKinds: string[];
    /** Not observed within this instance's staleness window, or never observed. */
    stale: boolean;
  };
  /** For capabilities: what it takes and offers, as its sources state it. */
  capability?: CapabilityFacet;
  /** Identity in its own protocol (protocol, version, native id, source document). */
  native?: NativeIdentity;
}

export interface SchemaField {
  name: string;
  required: boolean;
  in?: string;
  type?: string;
  description?: string;
}

export interface CapabilityFacet {
  kind?: string;
  name?: string;
  version?: string | number;
  inputs: SchemaField[];
  outputs: SchemaField[];
  hasInputSchema: boolean;
  hasOutputSchema: boolean;
  authRequired?: boolean;
  permissions?: string[];
  effect?: string;
  accepts: string[];
  returns: string[];
}

export interface DiscoverFilters {
  protocols?: string[];
  networks?: string[];
  status?: string[];
  labels?: string[];
  sourceKinds?: string[];
  availability?: string[];
  publisherClaimed?: boolean;
  requiresAuth?: boolean;
  effects?: string[];
  accepts?: string[];
  returns?: string[];
  capabilityKinds?: string[];
  /** Resource ids of parents (application, agent, MCP server, API). */
  providers?: string[];
  /** Every one of these top-level input fields must be stated. */
  inputFields?: string[];
  /** Every one of these top-level output fields must be stated. */
  outputFields?: string[];
  /** Observed at or after this ISO time. */
  observedSince?: string;
}

/** A resource's identity in its own protocol. */
export interface NativeIdentity {
  protocol: string;
  protocolVersion?: string;
  kind?: string;
  id?: string;
  version?: string | number;
  method?: string;
  path?: string;
  document?: string;
  documentVersion?: string;
  contractDigest?: string;
}

export interface MatchExplanation {
  kind: "exact" | "name" | "description" | "schema" | "related" | "none";
  coverage: number;
  fields: { name: string[]; description: string[]; schema: string[]; input: string[]; output: string[]; related: string[] };
  relatedMatches: { id: string; title: string; via: "provider" | "capability" }[];
  protocol?: { requested: string[]; matched: string[] };
  constraints: { constraint: string; requested: unknown; stated: unknown }[];
  evidence: { verified: string[]; expired: string[]; selfDeclared: boolean; availability: string; status: string; stale: boolean; lastObservedAt: string | null };
}

export interface DiscoverOutput extends Omit<QueryOutput, "results"> {
  results: (SearchResultItem & { match: MatchExplanation })[];
  interpretation: { method: "keywords"; terms: string[]; types?: string[]; protocols?: string[]; filters?: DiscoverFilters };
}

/** A fact and the source that stated it. */
export interface Sourced<T = unknown> {
  value: T;
  source: { kind: string; id: string; adapter: string };
  basis: string;
  observedAt: string;
  otherSources?: number;
}

export interface CapabilityView {
  id: string;
  type: "capability";
  status: string;
  asOf: string;
  identifiers: { scheme: string; value: string }[];
  name: string;
  description?: string;
  descriptionIsPublisherText?: true;
  kind: string | null;
  protocols: string[];
  native: (NativeIdentity & ({ source: { kind: string; id: string; adapter: string }; observedAt: string } | { derived: string })) | null;
  version?: string | number;
  providers: { id: string; type: string; relationship: string; title: string; status: string; identifiers: { scheme: string; value: string }[]; labels: string[]; documentation: { id: string; url: string }[]; appportApplicationId?: string }[];
  contract: { inputSchema: Sourced | null; outputSchema: Sourced | null; inputs: SchemaField[]; accepts: string[]; returns: string[]; interfaces?: Sourced; appportKind?: Sourced; idempotency?: Sourced; appportDigest?: Sourced<string>; schemaOmitted?: Sourced<string>;
    outputs: SchemaField[];
    conflicts: { predicate: string; selected: { source: string; observedAt: string }; values: { source: string; basis: string; observedAt: string; digest: string }[] }[];
    selection: string;
    history: { digest: string; source: string; adapter: string; firstObservedAt: string; lastObservedAt: string; observations: number; hasInputSchema: boolean; hasOutputSchema: boolean; version: unknown; documentVersion: unknown; current: boolean }[];
  };
  freshness: { lastObservedAt: string | null; ageDays: number | null; stale: boolean; staleAfterDays: number; note: string };
  unknown: string[];
  requirements: { authentication: Sourced<boolean> | { value: null; note: string }; permissions?: Sourced<string[]>; declared?: Sourced; effect?: Sourced<string>; securityRequirements?: Sourced; hints?: Sourced & { note: string }; authority: string };
  evidence: { labels: string[]; expired: string[]; checks: { dimension: string; target: string; state: string; checkedAt: string; method: string; expiresAt?: string }[]; availability: string; declaredBy: string[]; publisherClaimed: string[]; lastObservedAt?: string; checked: string[]; notChecked: string[] };
  history: { observations: number; firstObservedAt?: string; events: { kind: string; from: string | null; to: string; at: string; reason: string | null }[] };
  next:
    | { via: "appport"; path: "appport"; available: boolean; reason?: string; searchConnects: false; target: { origin: string; applicationId?: string; capability: string; version?: string | number; digest?: string }; steps: { step: string; package: string; call: string; note: string }[] }
    | { via: "a2a" | "mcp" | "openapi"; path: "native"; available: boolean; reason?: string; searchConnects: false; note: string; target: Record<string, unknown>; requirements: Record<string, unknown>; steps: { step: string; action: string; target?: unknown }[] }
    | { via: string; path: "none"; available: false; reason: string; searchConnects: false; interfaces?: unknown };
}

export interface QueryOutput {
  results: SearchResultItem[];
  total: number;
  nextCursor?: string;
  index: { generation: number; lastRefresh: string | null };
  coverage: { note: string; documents: number; byType: Record<string, number>; bySourceKind: Record<string, number>; byNetwork: Record<string, number> };
}

export type Seed = { kind: "origin"; url: string } | { kind: "document"; url: string; adapter: string } | { kind: "mcp-registry"; url: string };

export class SearchClient {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;

  constructor(options: SearchClientOptions) {
    if (!options?.baseUrl) throw new Error("baseUrl is required");
    if (!options.apiKey) throw new Error("apiKey is required");
    this.#base = options.baseUrl.replace(/\/+$/, "");
    this.#key = options.apiKey;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeout = options.timeoutMs ?? 30_000;
  }

  async #call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await this.#fetch(this.#base + path, {
      method,
      headers: { authorization: `Bearer ${this.#key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.#timeout),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new SearchApiError(res.status, "INVALID_RESPONSE", `the server returned non-JSON (HTTP ${res.status})`);
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: string; message?: string; details?: unknown; retryable?: boolean } } | undefined)?.error;
      throw new SearchApiError(res.status, e?.code ?? "HTTP_ERROR", e?.message ?? `HTTP ${res.status}`, e?.details, !!e?.retryable);
    }
    return json as T;
  }

  /** Index-only requests return QueryOutput; requests that include the web source return MixedQueryOutput. */
  query(input: QueryInput & { sources: ("index" | "web")[] }): Promise<MixedQueryOutput>;
  query(input: QueryInput & { types: ["webpage"] }): Promise<MixedQueryOutput>;
  query(input?: QueryInput): Promise<QueryOutput>;
  query(input: QueryInput = {}): Promise<QueryOutput | MixedQueryOutput> {
    return this.#call("POST", "/v1/search", input);
  }

  /** Retrieve one page under Search's retrieval controls (search.browse permission). Nothing is stored. */
  retrieve(url: string): Promise<{ ok: boolean; category?: string; message?: string; page?: { title?: string; description?: string; text: string; textTruncated: boolean; lang?: string; canonical?: string }; evidence: Record<string, unknown> & { method: "http-retrieval"; stored: false } }> {
    return this.#call("POST", "/v1/retrieve", { url });
  }

  /** Find resources and capabilities for a stated need; each result explains its match. */
  discover(input: { intent: string; types?: string[]; filters?: DiscoverFilters; limit?: number; cursor?: string }): Promise<DiscoverOutput> {
    return this.#call("POST", "/v1/discover", input);
  }

  /** One capability: contract, requirements, evidence, history and next steps. Read-only. */
  capability(id: string, options: { asOf?: string } = {}): Promise<CapabilityView> {
    return this.#call("GET", `/v1/capabilities/${encodeURIComponent(id)}${options.asOf ? `?asOf=${encodeURIComponent(options.asOf)}` : ""}`);
  }

  get(id: string): Promise<Record<string, unknown>> {
    return this.#call("GET", `/v1/resources/${encodeURIComponent(id)}`);
  }

  related(id: string, options: { relationship?: string; direction?: "outgoing" | "incoming" | "both"; limit?: number; cursor?: string } = {}): Promise<{ id: string; related: { kind: string; direction: string; resource: SearchResultItem }[]; total: number; nextCursor?: string }> {
    const q = new URLSearchParams(Object.entries(options).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    return this.#call("GET", `/v1/resources/${encodeURIComponent(id)}/related${q.size ? `?${q}` : ""}`);
  }

  ingest(input: { seeds?: Seed[]; provider?: { id: string; query: string }; visibility?: string }): Promise<{ run: { id: string; status: string }; tasks: Record<string, number> }> {
    return this.#call("POST", "/v1/ingest", input);
  }

  ingestion(runId: string): Promise<{ run: { id: string; status: string }; tasks: Record<string, number>; details: unknown[] }> {
    return this.#call("GET", `/v1/ingest/${encodeURIComponent(runId)}`);
  }

  browse(input: { url: string; interactions?: { expand?: boolean; scroll?: number; follow?: { max: number; match?: string; sameOrigin?: boolean }; screenshot?: boolean }; includeHtml?: boolean; record?: boolean; visibility?: string }): Promise<Record<string, unknown>> {
    return this.#call("POST", "/v1/browse", input);
  }

  status(): Promise<Record<string, unknown>> {
    return this.#call("GET", "/v1/status");
  }

  rebuild(): Promise<{ accepted: boolean; state: string }> {
    return this.#call("POST", "/v1/admin/rebuild", {});
  }
}
