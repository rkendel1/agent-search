import { LedgerError, RESOURCE_TYPES, visibilityOfScope, type RelationshipKind, type ResourceLedger, type ResourceView, type Viewer } from "@appport/search-core";
import { IndexReader, MAX_LIMIT, MAX_QUERY_CHARS, SearchError, effectiveLabels, type Hit, type QueryFilters } from "./reader.js";
import { capabilityFacet as capabilityFacetOf, type CapabilityFacet, type SchemaField } from "./projection.js";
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
  /** Labels whose checks have expired and were not repeated: no longer counted as verified. */
  expired?: string[];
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
  /**
   * Relative relevance within this response (BM25 over this instance's index, scaled by the
   * share of query terms matched). Not a probability and not comparable across queries.
   */
  score: number;
  matchedTerms: string[];
  evidence: Evidence;
  /** For capabilities: what it takes and offers, as its sources state it. */
  capability?: CapabilityFacet;
}

/** How a discovered result matched, field by field. Deterministic; see `matchKind`. */
export interface MatchExplanation {
  /**
   * exact: every intent term is in the capability or resource name. name: some are.
   * description: none in the name, some in the description. schema: only in input fields or
   * media types. related: only through providers, capabilities or tags. none: no term matched
   * (the result passed on filters alone).
   */
  kind: "exact" | "name" | "description" | "schema" | "related" | "none";
  /** Intent terms matched anywhere / intent terms. */
  coverage: number;
  fields: { name: string[]; description: string[]; schema: string[]; related: string[] };
  protocol?: { requested: string[]; matched: string[] };
  /** Capability constraints the request applied, with this result's stated value. */
  constraints: { constraint: string; requested: unknown; stated: unknown }[];
  evidence: { verified: string[]; expired: string[]; selfDeclared: boolean; availability: string; status: string };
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
  interpretation: { method: "keywords"; terms: string[]; types?: string[]; protocols?: string[]; filters?: QueryFilters };
  results: (SearchResult & { match: MatchExplanation })[];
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
  // A "service" in everyday speech is any of these.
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

const CAPABILITY_FILTERS = ["requiresAuth", "effects", "accepts", "returns", "capabilityKinds"] as const;
const SERVICE_TYPES = ["service", "api", "mcp_server"];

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
    labels: hit.labels,
    score: hit.score,
    matchedTerms: hit.matchedTerms,
    ...(d.capability ? { capability: d.capability } : {}),
    evidence: {
      indexed: { generation: d.gen, indexedAt: d.indexedAt },
      retrieved: { methods: d.retrievalMethods, ...(d.lastObservedAt ? { lastObservedAt: d.lastObservedAt } : {}) },
      observed: { availability: d.availability },
      publisherClaimed: d.publisherClaimed,
      verified: hit.labels.filter((l) => VERIFIED.has(l)),
      ...(hit.expired.length ? { expired: hit.expired } : {}),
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
    this.reader = options.reader ?? new IndexReader(options.ledger, options.now ? { now: options.now } : {});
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
  async discover(scopeKeys: readonly string[], request: { intent: string; types?: string[]; filters?: QueryFilters; limit?: number; cursor?: string }): Promise<DiscoverResponse> {
    if (!request || typeof request.intent !== "string" || !request.intent.trim()) throw new SearchError("INVALID_ARGUMENT", "intent is required");
    if (request.intent.length > MAX_QUERY_CHARS) throw new SearchError("INVALID_ARGUMENT", `intent must be at most ${MAX_QUERY_CHARS} characters`);
    const words = request.intent.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const inferredTypes = [...new Set(Object.entries(TYPE_WORDS).filter(([, ws]) => ws.some((w) => words.includes(w))).flatMap(([t]) => (t === "service" ? SERVICE_TYPES : [t])))];
    const protocols = Object.entries(PROTOCOL_WORDS).filter(([, ws]) => ws.some((w) => words.includes(w))).map(([p]) => p);
    const typeWords = new Set(Object.values(TYPE_WORDS).flat());
    const keywords = words.filter((w) => !typeWords.has(w) && !protocols.includes(w)).join(" ");
    let types = request.types ?? (inferredTypes.length ? inferredTypes : undefined);
    // "mcp" names both a protocol and a server type; a protocol filter already covers it.
    if (!request.types && types && protocols.includes("mcp")) types = types.filter((t) => t !== "mcp_server").length ? types : undefined;
    const q = keywords.trim() ? keywords : request.intent;
    if (request.filters !== undefined && (typeof request.filters !== "object" || request.filters === null || Array.isArray(request.filters))) throw new SearchError("INVALID_ARGUMENT", "filters must be an object");
    const filters: QueryFilters = { ...(request.filters ?? {}), ...(protocols.length && !request.filters?.protocols ? { protocols } : {}) };
    const response = await this.query(scopeKeys, {
      q,
      ...(types ? { types } : {}),
      ...(Object.keys(filters).length ? { filters } : {}),
      ...(request.limit !== undefined ? { limit: request.limit } : {}),
      ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
    });
    const terms = [...new Set(tokenize(q))];
    const requestedProtocols = filters.protocols ?? [];
    return {
      ...response,
      results: response.results.map((r) => ({ ...r, match: explain(r, terms, requestedProtocols, filters, this.reader.doc(r.id, scopeKeys)?.providers ?? []) })),
      interpretation: { method: "keywords", terms, ...(types ? { types } : {}), ...(protocols.length ? { protocols } : {}), ...(Object.keys(filters).length ? { filters } : {}) },
    };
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

  /**
   * A capability, normalized for a developer deciding whether and how to use it: what it does,
   * who exposes it, its stated contract with the source of each fact, what was checked and what
   * was not, its history, and how to continue through its own protocol. Read-only: nothing here
   * contacts the capability, and nothing here grants anything.
   */
  async capability(scopeKeys: readonly string[], request: { id: string; asOf?: string }) {
    checkScopes(scopeKeys);
    if (request?.asOf !== undefined && (typeof request.asOf !== "string" || Number.isNaN(Date.parse(request.asOf)))) throw new SearchError("INVALID_ARGUMENT", "asOf must be an ISO timestamp");
    const asOf = request?.asOf ? new Date(request.asOf).toISOString() : undefined;
    const current = await this.#describe(scopeKeys, request?.id);
    if (current.resource.type !== "capability") throw new SearchError("INVALID_ARGUMENT", `resource is a ${current.resource.type}, not a capability`, { type: current.resource.type });
    const viewer = viewerOf(scopeKeys);
    const view = asOf ? await this.#ledger.describe(current.resource.id, viewer, { at: asOf }) : current;
    const now = asOf ? new Date(asOf) : this.#now();
    const d = view.display;
    const facet = capabilityFacetOf(d);

    const sourced = (predicate: string) => {
      const list = view.claims[predicate];
      if (!list?.length) return undefined;
      const top = list[0]!;
      return { value: top.value, source: { kind: top.source.kind, id: top.source.id, adapter: top.source.adapter }, basis: top.basis, observedAt: top.observedAt, ...(list.length > 1 ? { otherSources: list.length - 1 } : {}) };
    };

    const providers = [];
    for (const r of view.relationships.incoming.filter((x) => x.kind === "exposes" || x.kind === "implements")) {
      try {
        const p = await this.#ledger.describe(r.from, viewer, asOf ? { at: asOf } : {});
        if (p.resource.status === "suspended") continue;
        const docs = [];
        for (const rel of p.relationships.outgoing.filter((x) => x.kind === "has_documentation")) {
          try {
            const doc = await this.#ledger.describe(rel.to, viewer);
            const url = doc.identifiers.find((i) => i.scheme === "url")?.value;
            if (url) docs.push({ id: doc.resource.id, url });
          } catch {
            // not visible
          }
        }
        providers.push({
          id: p.resource.id,
          type: p.resource.type,
          relationship: r.kind,
          title: (p.display["name"] as string | undefined) ?? p.identifiers[0]?.value ?? p.resource.id,
          status: p.resource.status,
          identifiers: p.identifiers.filter((i) => i.scheme !== "name"),
          labels: p.evidence.labels,
          documentation: docs,
          ...(typeof p.display["appport.application.id"] === "string" ? { appportApplicationId: p.display["appport.application.id"] } : {}),
        });
      } catch {
        // Not visible to this caller: not part of the answer.
      }
    }

    const doc = this.reader.doc(view.resource.id, scopeKeys);
    const eff = doc && !asOf ? effectiveLabels(doc, now) : { labels: view.evidence.labels, expired: [] as string[] };
    const checks = Object.entries(view.evidence.dimensions).flatMap(([dimension, sum]) =>
      Object.entries(sum.targets).map(([target, t]) => ({
        dimension,
        target,
        state: t.state === "verified" && t.expiresAt && t.expiresAt <= now.toISOString() ? "expired" : t.state,
        checkedAt: t.checkedAt,
        method: t.method,
        ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
      })),
    );
    const { events, observations } = await this.#ledger.history(view.resource.id, viewer);
    const inTime = <T extends { at?: string; observedAt?: string }>(x: T) => !asOf || (x.at ?? x.observedAt ?? "") <= asOf;
    const kind = facet.kind;
    const appportProvider = providers.find((p) => p.identifiers.some((i) => i.scheme === "appport-origin"));
    const origin = appportProvider?.identifiers.find((i) => i.scheme === "appport-origin")?.value;
    const reference = checks.find((c) => c.target === "appport/1:capability-reference");
    const appportName = facet.name;
    const usable = view.resource.status === "active" && appportProvider?.status === "active";

    return {
      id: view.resource.id,
      type: "capability" as const,
      status: view.resource.status,
      asOf: view.asOf,
      identifiers: view.identifiers,
      name: (d["name"] as string | undefined) ?? facet.name ?? view.resource.id,
      ...(typeof d["description"] === "string" ? { description: d["description"], descriptionIsPublisherText: true } : {}),
      kind: kind ?? null,
      protocols: Array.isArray(d["protocols"]) ? d["protocols"] : [],
      ...(facet.version !== undefined ? { version: facet.version } : {}),
      providers,
      contract: {
        inputSchema: sourced("inputSchema") ?? null,
        outputSchema: sourced("outputSchema") ?? null,
        inputs: facet.inputs,
        accepts: facet.accepts,
        returns: facet.returns,
        ...(sourced("interfaces") ? { interfaces: sourced("interfaces") } : {}),
        ...(sourced("appport.kind") ? { appportKind: sourced("appport.kind") } : {}),
        ...(sourced("appport.idempotency") ? { idempotency: sourced("appport.idempotency") } : {}),
        ...(sourced("appport.capabilityDigest") ? { appportDigest: sourced("appport.capabilityDigest") } : {}),
        ...(sourced("appport.schemaOmitted") ? { schemaOmitted: sourced("appport.schemaOmitted") } : {}),
      },
      requirements: {
        authentication: sourced("auth.required") ?? { value: null, note: "no source states whether authentication is required" },
        ...(sourced("appport.permissions") ? { permissions: sourced("appport.permissions") } : {}),
        ...(sourced("appport.declared") ? { declared: sourced("appport.declared") } : {}),
        ...(sourced("appport.effect") ? { effect: sourced("appport.effect") } : {}),
        ...(sourced("securityRequirements") ? { securityRequirements: sourced("securityRequirements") } : {}),
        ...(sourced("mcp.annotations") ? { hints: { ...sourced("mcp.annotations")!, note: "MCP tool annotations are hints from the publisher, not guarantees" } } : {}),
        authority: "Search grants nothing. Your Search API key is not a credential for this capability. Authority to invoke it comes from the application that exposes it, or the authority service it relies on (for AppPort: a delegated grant, e.g. from AuthBoundry).",
      },
      evidence: {
        labels: eff.labels,
        expired: eff.expired,
        checks,
        availability: view.evidence.availability,
        declaredBy: view.evidence.declaredBy,
        publisherClaimed: view.evidence.declaredBy.filter((k) => k.startsWith("publisher:")),
        ...(view.lastObservedAt ? { lastObservedAt: view.lastObservedAt } : {}),
        checked: checks.filter((c) => c.state === "verified").map((c) => CHECK_MEANING[c.target] ?? `${c.dimension} check "${c.target}" passed (${c.method})`),
        notChecked: [
          "that the capability does what its description says",
          ...(checks.some((c) => c.dimension === "ownership" && c.state === "verified") ? [] : ["who the publisher is"]),
          "whether you are authorized to invoke it",
          ...(checks.some((c) => c.state === "expired") ? ["the expired checks above have not been repeated since they expired"] : []),
        ],
      },
      history: {
        observations: observations.filter(inTime).length,
        ...(observations[0] ? { firstObservedAt: observations[0].observedAt } : {}),
        events: events.filter(inTime).map((e) => ({ kind: e.kind, from: e.from ?? null, to: e.to, at: e.at, reason: e.reason ?? null })),
      },
      next: nextSteps({ kind, origin, name: appportName, version: facet.version, applicationId: appportProvider?.appportApplicationId as string | undefined, usable, reference: reference?.state, digest: sourced("appport.capabilityDigest")?.value as string | undefined, interfaces: d["interfaces"] }),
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
      visible.push({ kind: e.kind, direction: e.direction, resource: toResult({ doc: d, score: 0, matchedTerms: [], ...effectiveLabels(d, this.reader.now()) }) });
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

/** Field-by-field explanation of why a result matched. Pure, so it is unit-tested. */
export function explain(r: SearchResult, terms: readonly string[], protocols: readonly string[], filters: QueryFilters, providers: readonly { title: string }[]): MatchExplanation {
  const split = (x?: string) => (x ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]/g, " ");
  const bag = (...texts: (string | undefined)[]) => new Set(tokenize(texts.map((t) => split(t)).join(" ")));
  const name = bag(r.title, r.capability?.name);
  const description = bag(r.description);
  const schema = bag(...(r.capability?.inputs ?? []).flatMap((f) => [f.name, f.description]), ...(r.capability?.accepts ?? []), ...(r.capability?.returns ?? []));
  const related = bag(...providers.map((p) => p.title), ...r.capabilities.map((c) => c.title), ...r.tags);
  const hit = (set: Set<string>) => terms.filter((t) => set.has(t));
  const fields = { name: hit(name), description: hit(description), schema: hit(schema), related: hit(related) };
  const matched = new Set([...fields.name, ...fields.description, ...fields.schema, ...fields.related]);
  const kind: MatchExplanation["kind"] =
    terms.length === 0 || matched.size === 0
      ? "none"
      : fields.name.length === terms.length
        ? "exact"
        : fields.name.length
          ? "name"
          : fields.description.length
            ? "description"
            : fields.schema.length
              ? "schema"
              : "related";
  const stated: Record<(typeof CAPABILITY_FILTERS)[number], unknown> = {
    requiresAuth: r.capability?.authRequired,
    effects: r.capability?.effect,
    accepts: r.capability?.accepts,
    returns: r.capability?.returns,
    capabilityKinds: r.capability?.kind,
  };
  return {
    kind,
    coverage: terms.length ? Math.round((matched.size / terms.length) * 100) / 100 : 0,
    fields,
    ...(protocols.length ? { protocol: { requested: [...protocols], matched: r.protocols.filter((p) => protocols.includes(p)) } } : {}),
    constraints: CAPABILITY_FILTERS.filter((c) => filters[c] !== undefined).map((c) => ({ constraint: c, requested: filters[c], stated: stated[c] ?? null })),
    evidence: {
      verified: r.evidence.verified,
      expired: r.evidence.expired ?? [],
      selfDeclared: r.labels.includes("self-declared"),
      availability: r.evidence.observed.availability,
      status: r.status,
    },
  };
}

export type { SchemaField };

const CHECK_MEANING: Record<string, string> = {
  "appport/1:capability-reference": "AppPort reference check: the published capability matches the application's authoritative manifest (digest)",
  "appport/1": "AppPort discovery: the application's published description is consistent with its manifest",
};

/** What a developer does next, per protocol. Instructions only: Search performs none of them. */
function nextSteps(c: { kind?: string; origin?: string; name?: string; version?: string | number; applicationId?: string; usable: boolean; reference?: string; digest?: string; interfaces?: unknown }) {
  if (c.kind === "appport-capability" && c.origin && c.name) {
    const blocked = !c.usable ? "the capability or its application is retired" : c.reference !== "verified" ? `the AppPort reference check is ${c.reference ?? "missing"}: re-check it (re-ingest the origin) or compare the live contract before relying on it` : undefined;
    return {
      via: "appport" as const,
      available: !blocked,
      ...(blocked ? { reason: blocked } : {}),
      target: { origin: c.origin, ...(c.applicationId ? { applicationId: c.applicationId } : {}), capability: c.name, version: c.version, ...(c.digest ? { digest: c.digest } : {}) },
      steps: [
        { step: "discover", package: "@appport/client", call: "AppPort.discover({ origin, transports: { http: createHttpTransport } })", note: "connects to the application you chose; verifies nothing about trust" },
        { step: "inspect", package: "@appport/client", call: "await client.load()", note: "the live manifest; compare it with this record using compareContract() from @appport/search/appport" },
        { step: "authorize", package: "@appport/authorization", call: "invocation: { grantRef }", note: "obtain a grant from the application's authority (AuthBoundry or the application's own). Search cannot issue one." },
        { step: "use", package: "@appport/client", call: `await client.call(${JSON.stringify(c.name)}, input, { invocation: { grantRef } })`, note: "an explicit call from your code; Search never invokes capabilities" },
      ],
    };
  }
  const reason =
    c.kind === "mcp-tool"
      ? "an MCP tool: connect with an MCP client to the server's endpoint; AppPort is not involved"
      : c.kind === "openapi-operation"
        ? "an HTTP operation described by OpenAPI: call it over HTTP as its document describes"
        : c.kind === "a2a-skill"
          ? "an A2A agent skill: send the agent a task over A2A"
          : "not exposed by an AppPort application known to this instance";
  return { via: (c.kind?.split("-")[0] ?? "unknown") as string, available: false, reason, ...(c.interfaces ? { interfaces: c.interfaces } : {}) };
}
