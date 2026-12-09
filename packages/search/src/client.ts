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
}

export interface SearchResultItem {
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
    sourceKinds: string[];
  };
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

  query(input: QueryInput = {}): Promise<QueryOutput> {
    return this.#call("POST", "/v1/search", input);
  }

  discover(input: { intent: string; types?: string[]; limit?: number; cursor?: string }): Promise<QueryOutput & { interpretation: { method: "keywords"; terms: string[]; types?: string[]; protocols?: string[] } }> {
    return this.#call("POST", "/v1/discover", input);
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
