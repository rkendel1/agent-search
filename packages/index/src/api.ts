import { LedgerError, RESOURCE_TYPES, visibilityOfScope, type RelationshipKind, type ResourceLedger, type ResourceView, type Viewer } from "@appport/search-core";
import { IndexReader, MAX_LIMIT, MAX_QUERY_CHARS, SearchError, type Hit, type QueryFilters } from "./reader.js";
import { IndexProjector, readState, type IndexState, type StoredDoc } from "./store.js";
import { tokenize } from "./text.js";

/**
 * The search operations: query, discover, get, related, rebuild, status.
 *
 * Every operation takes the caller's scope keys ("public", "org:<id>") which the host
 * derives from an authenticated principal; nothing here trusts a scope supplied in a
 * request body. Ordinary search is keyword ranking over the index — no model, no
 * external provider. Results describe what this instance's ledger holds, never the web.
 */

export const COVERAGE_NOTE =
  "Results come only from resources recorded in this Search instance's ledger by its configured sources. This is not a live web search and does not claim complete coverage.";

export interface Evidence {
  /** The index document this result came from. */
  indexed: { generation: number; indexedAt: string };
  /** How content was obtained: HTTP retrieval, browser rendering, or publisher submission. */
  retrieved: { methods: StoredDoc["retrievalMethods"]; lastObservedAt?: string };
  /** What we witnessed ourselves, independent of any claim. */
  observed: { availability: string };
  /** A registered publisher declared this resource. Self-declared, not verified. */
  publisherClaimed: boolean;
  /** Current independent verification labels, e.g. "protocol-verified". Empty means unverified. */
  verified: string[];
  /** Kinds of sources behind the claims, e.g. crawler, directory, publisher. */
  sourceKinds: string[];
}

export interface SearchResult {
  id: string;
  type: string;
  title: string;
  description?: string;
  url?: string;
  status: string;
  network: string;
  protocols: string[];
  tags: string[];
  capabilities: { id: string; title: string }[];
  providers: { id: string; type: string; title: string }[];
  labels: string[];
  score: number;
  matchedTerms: string[];
  evidence: Evidence;
}

export interface Coverage {
  note: string;
  documents: number;
  byType: Record<string, number>;
  bySourceKind: Record<string, number>;
  byNetwork: Record<string, number>;
}

export interface QueryResponse {
  results: SearchResult[];
  total: number;
  nextCursor?: string;
  index: { generation: number; lastRefresh: string | null };
  coverage: Coverage;
}

export interface DiscoverResponse extends QueryResponse {
  interpretation: { method: "keywords"; terms: string[]; types?: string[]; protocols?: string[] };
}

const VERIFIED = new Set(["ownership-verified", "endpoint-verified", "protocol-verified", "capability-verified", "independently-corroborated"]);

/** Words in an intent that name a resource type. Deterministic; no model. */
const TYPE_WORDS: Record<string, string[]> = {
  agent: ["agent", "agents", "assistant", "assistants", "bot", "bots"],
  mcp_server: ["mcp"],
  api: ["api", "apis", "endpoint", "endpoints", "openapi", "rest"],
  capability: ["capability", "capabilities", "skill", "skills", "tool", "tools"],
  dataset: ["dataset", "datasets", "data"],
  website: ["website", "websites", "site", "sites"],
  service: ["service", "services"],
  document: ["document", "documents", "doc", "docs", "documentation"],
  organization: ["organization", "organisations", "organizations", "company", "companies"],
};
const PROTOCOL_WORDS: Record<string, string[]> = { a2a: ["a2a"], mcp: ["mcp"], openapi: ["openapi"], appport: ["appport"] };

const RELATIONSHIPS: readonly RelationshipKind[] = ["implements", "exposes", "uses", "belongs_to", "published_by", "describes", "has_documentation", "available_through", "fulfills", "links_to"];

export interface SearchApiOptions {
  ledger: ResourceLedger;
  /** Shared reader; one per process is enough. */
  reader?: IndexReader;
  /** Needed only for rebuild(). */
  projector?: IndexProjector;
  /** Minimum time between index refreshes on the read path. Default 1000 ms; 0 refreshes on every call. */
  refreshIntervalMs?: number;
  now?: () => Date;
}

export function viewerOf(scopeKeys: readonly string[]): Viewer {
  return { scopes: scopeKeys.map(visibilityOfScope) };
}

function checkScopes(scopeKeys: readonly string[]): void {
  if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) throw new SearchError("FORBIDDEN", "no readable scopes");
  for (const k of scopeKeys) {
    try {
      visibilityOfScope(k);
    } catch {
      throw new SearchError("FORBIDDEN", "invalid scope");
    }
  }
}

function toResult(hit: Hit): SearchResult {
  const d = hit.doc;
  return {
    id: d.resourceId,
    type: d.type,
    title: d.title,
    ...(d.description ? { description: d.description } : {}),
    ...(d.url ? { url: d.url } : {}),
    status: d.status,
    network: d.network,
    protocols: d.protocols,
    tags: d.tags,
    capabilities: d.capabilities,
    providers: d.providers,
    labels: d.labels,
    score: hit.score,
    matchedTerms: hit.matchedTerms,
    evidence: {
      indexed: { generation: d.gen, indexedAt: d.indexedAt },
      retrieved: { methods: d.retrievalMethods, ...(d.lastObservedAt ? { lastObservedAt: d.lastObservedAt } : {}) },
      observed: { availability: d.availability },
      publisherClaimed: d.publisherClaimed,
      verified: d.labels.filter((l) => VERIFIED.has(l)),
      sourceKinds: d.sourceKinds,
    },
  };
}

export class SearchApi {
  readonly reader: IndexReader;
  readonly #ledger: ResourceLedger;
  readonly #projector: IndexProjector | undefined;
  readonly #interval: number;
  readonly #now: () => Date;
  #lastRefresh = 0;

  constructor(options: SearchApiOptions) {
    this.#ledger = options.ledger;
    this.reader = options.reader ?? new IndexReader(options.ledger);
    this.#projector = options.projector;
    this.#interval = options.refreshIntervalMs ?? 1000;
    this.#now = options.now ?? (() => new Date());
  }

  async #fresh(): Promise<void> {
    const t = this.#now().getTime();
    if (this.reader.loaded && t - this.#lastRefresh < this.#interval) return;
    await this.reader.refresh();
    this.#lastRefresh = t;
  }

  #coverage(scopeKeys: readonly string[]): Coverage {
    return { note: COVERAGE_NOTE, ...this.reader.coverage(scopeKeys) };
  }

  async query(scopeKeys: readonly string[], request: { q?: string; types?: string[]; filters?: QueryFilters; limit?: number; cursor?: string }): Promise<QueryResponse> {
    checkScopes(scopeKeys);
    if (request === null || typeof request !== "object") throw new SearchError("INVALID_ARGUMENT", "request must be an object");
    if (request.types) for (const t of request.types) if (!(RESOURCE_TYPES as readonly string[]).includes(t)) throw new SearchError("INVALID_ARGUMENT", `unknown type "${t}"`, { allowed: RESOURCE_TYPES });
    await this.#fresh();
    const r = this.reader.search(scopeKeys, request);
    const st = this.reader.status();
    return {
      results: r.hits.map(toResult),
      total: r.total,
      ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}),
      index: { generation: st.generation, lastRefresh: st.lastRefresh },
      coverage: this.#coverage(scopeKeys),
    };
  }

  /**
   * Find resources for a stated need. The intent is interpreted deterministically:
   * type and protocol words become filters, the rest become keywords. Explicit `types`
   * override inferred ones. No model is consulted.
   */
  async discover(scopeKeys: readonly string[], request: { intent: string; types?: string[]; limit?: number; cursor?: string }): Promise<DiscoverResponse> {
    if (!request || typeof request.intent !== "string" || !request.intent.trim()) throw new SearchError("INVALID_ARGUMENT", "intent is required");
    if (request.intent.length > MAX_QUERY_CHARS) throw new SearchError("INVALID_ARGUMENT", `intent must be at most ${MAX_QUERY_CHARS} characters`);
    const words = request.intent.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const inferredTypes = Object.entries(TYPE_WORDS).filter(([, ws]) => ws.some((w) => words.includes(w))).map(([t]) => t);
    const protocols = Object.entries(PROTOCOL_WORDS).filter(([, ws]) => ws.some((w) => words.includes(w))).map(([p]) => p);
    const typeWords = new Set(Object.values(TYPE_WORDS).flat());
    const keywords = words.filter((w) => !typeWords.has(w) && !protocols.includes(w)).join(" ");
    let types = request.types ?? (inferredTypes.length ? inferredTypes : undefined);
    // "mcp" names both a protocol and a server type; a protocol filter already covers it.
    if (!request.types && types && protocols.includes("mcp")) types = types.filter((t) => t !== "mcp_server").length ? types : undefined;
    const q = keywords.trim() ? keywords : request.intent;
    const response = await this.query(scopeKeys, {
      q,
      ...(types ? { types } : {}),
      ...(protocols.length ? { filters: { protocols } } : {}),
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
    });
    return { ...response, interpretation: { method: "keywords", terms: [...new Set(tokenize(q))], ...(types ? { types } : {}), ...(protocols.length ? { protocols } : {}) } };
  }

  async #describe(scopeKeys: readonly string[], id: unknown): Promise<ResourceView> {
    checkScopes(scopeKeys);
    if (typeof id !== "string" || !id || id.length > 200) throw new SearchError("INVALID_ARGUMENT", "id is required");
    try {
      const view = await this.#ledger.describe(id, viewerOf(scopeKeys));
      // Suspended resources are withheld from search entirely; not visible is reported as not found.
      if (view.resource.status === "suspended") throw new SearchError("NOT_FOUND", "resource not found");
      return view;
    } catch (e) {
      if (e instanceof LedgerError && e.code === "NOT_FOUND") throw new SearchError("NOT_FOUND", "resource not found");
      throw e;
    }
  }

  /** One resource with its claims and evidence in layers, from the ledger (not the index). */
  async get(scopeKeys: readonly string[], request: { id: string }) {
    const view = await this.#describe(scopeKeys, request?.id);
    await this.#fresh();
    const doc = this.reader.doc(view.resource.id, scopeKeys);
    const claims = Object.entries(view.claims).flatMap(([predicate, list]) =>
      list.map((c) => ({
        predicate,
        value: c.value,
        basis: c.basis,
        source: { kind: c.source.kind, id: c.source.id, adapter: c.source.adapter },
        retrieval: c.source.kind === "publisher" ? "submitted" : c.source.adapter.startsWith("browser") ? "browser" : "http",
        observedAt: c.observedAt,
        ownerVerified: c.ownerVerified,
      })),
    );
    const verifications = Object.fromEntries(Object.entries(view.evidence.dimensions).map(([dim, s]) => [dim, s]));
    return {
      id: view.resource.id,
      ...(view.resolvedFrom ? { resolvedFrom: view.resolvedFrom } : {}),
      type: view.resource.type,
      status: view.resource.status,
      network: view.resource.network,
      identifiers: view.identifiers,
      display: view.display,
      labels: view.evidence.labels,
      evidence: {
        indexed: doc ? { generation: doc.gen, indexedAt: doc.indexedAt } : null,
        retrieved: [...new Map(claims.filter((c) => c.retrieval !== "submitted").map((c) => [`${c.source.kind}:${c.source.id}:${c.source.adapter}`, { retrieval: c.retrieval, source: c.source, observedAt: c.observedAt }])).values()],
        observed: claims.filter((c) => c.basis === "observed"),
        claimed: claims.filter((c) => c.basis === "declared"),
        publisherClaimed: view.evidence.declaredBy.filter((k) => k.startsWith("publisher:")),
        verified: verifications,
        availability: view.evidence.availability,
        lastObservedAt: view.lastObservedAt ?? null,
      },
      relationships: {
        outgoing: view.relationships.outgoing.map(({ kind, to }) => ({ kind, id: to })),
        incoming: view.relationships.incoming.map(({ kind, from }) => ({ kind, id: from })),
      },
      asOf: view.asOf,
    };
  }

  /** Resources related to one resource, limited to what the caller may see. */
  async related(scopeKeys: readonly string[], request: { id: string; relationship?: string; direction?: "outgoing" | "incoming" | "both"; limit?: number; cursor?: string }) {
    const view = await this.#describe(scopeKeys, request?.id);
    const kind = request.relationship;
    if (kind !== undefined && !RELATIONSHIPS.includes(kind as RelationshipKind)) throw new SearchError("INVALID_ARGUMENT", `unknown relationship "${kind}"`, { allowed: RELATIONSHIPS });
    const direction = request.direction ?? "both";
    if (!["outgoing", "incoming", "both"].includes(direction)) throw new SearchError("INVALID_ARGUMENT", "direction must be outgoing, incoming or both");
    const limit = request.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new SearchError("INVALID_ARGUMENT", `limit must be an integer from 1 to ${MAX_LIMIT}`);
    let offset = 0;
    if (request.cursor !== undefined) {
      const n = Number(Buffer.from(String(request.cursor), "base64url").toString("utf8"));
      if (!Number.isInteger(n) || n < 0) throw new SearchError("INVALID_ARGUMENT", "cursor is not valid");
      offset = n;
    }
    await this.#fresh();
    const edges = [
      ...(direction !== "incoming" ? view.relationships.outgoing.map((r) => ({ kind: r.kind, direction: "outgoing" as const, id: r.to })) : []),
      ...(direction !== "outgoing" ? view.relationships.incoming.map((r) => ({ kind: r.kind, direction: "incoming" as const, id: r.from })) : []),
    ].filter((e) => !kind || e.kind === kind);
    const seen = new Set<string>();
    const visible: { kind: string; direction: "outgoing" | "incoming"; resource: SearchResult }[] = [];
    for (const e of edges) {
      const key = `${e.kind}\u0000${e.direction}\u0000${e.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Only indexed documents in the caller's scopes: suspended, merged-away and other scopes drop out.
      const d = this.reader.doc(e.id, scopeKeys);
      if (!d) continue;
      visible.push({ kind: e.kind, direction: e.direction, resource: toResult({ doc: d, score: 0, matchedTerms: [] }) });
    }
    visible.sort((a, b) => a.kind.localeCompare(b.kind) || a.direction.localeCompare(b.direction) || a.resource.title.localeCompare(b.resource.title) || a.resource.id.localeCompare(b.resource.id));
    const page = visible.slice(offset, offset + limit);
    return {
      id: view.resource.id,
      related: page,
      total: visible.length,
      ...(offset + limit < visible.length ? { nextCursor: Buffer.from(String(offset + limit)).toString("base64url") } : {}),
    };
  }

  /** Rebuild the index from the ledger. Requires the projector (the writer). */
  async rebuild() {
    if (!this.#projector) throw new SearchError("UNAVAILABLE", "this process does not own the index writer");
    return this.#projector.rebuild();
  }

  async status(): Promise<{ state: IndexState | null; reader: ReturnType<IndexReader["status"]> }> {
    const state = await readState(this.#ledger.db);
    if (state) {
      const { lease: _lease, __version: _v, ...rest } = state as IndexState & { __version?: number };
      return { state: rest as IndexState, reader: this.reader.status() };
    }
    return { state: null, reader: this.reader.status() };
  }
}
