import { LedgerError, RESOURCE_TYPES, visibilityOfScope, type RelationshipKind, type ResourceLedger, type ResourceView, type Viewer } from "@appport/search-core";
import { IndexReader, MAX_LIMIT, MAX_QUERY_CHARS, SearchError, effectiveLabels, signatureOf, type FederationReadPolicy, type Hit, type QueryFilters } from "./reader.js";
import { createHash } from "node:crypto";
import { capabilityFacet as capabilityFacetOf, federationOrigin, nativeIdentity, type FederationOrigin, type CapabilityFacet, type NativeIdentity, type SchemaField } from "./projection.js";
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
  /**
   * Not observed for longer than this instance's staleness window (`staleAfterDays`), or never
   * observed. A stale record may no longer match its source.
   */
  stale: boolean;
}

export interface SearchResult {
  /** "federated": imported from a federation peer (see `federation`); "local": recorded here. */
  origin: "local" | "federated";
  federation?: FederationOrigin & { signature?: { state: string; explanation: string } };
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
  /**
   * How evidence adjusted the score: score = relevance x factor. Signals and their meaning
   * are listed; ownership and registration are never signals.
   */
  ranking?: { relevance: number; factor: number; signals: { signal: string; factor: number; via: string; meaning: string }[] };
  matchedTerms: string[];
  evidence: Evidence;
  /** For capabilities: what it takes and offers, as its sources state it. */
  capability?: CapabilityFacet;
  /** Identity in its own protocol: protocol and version, native id, the document that states it. */
  native?: NativeIdentity;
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
  fields: {
    name: string[];
    description: string[];
    /** Terms in input or output field names and descriptions, or media types (input ∪ output). */
    schema: string[];
    input: string[];
    output: string[];
    related: string[];
  };
  /** Which related resources (providers, capabilities) matched, by id and title. */
  relatedMatches: { id: string; title: string; via: "provider" | "capability" }[];
  protocol?: { requested: string[]; matched: string[] };
  /** Capability constraints the request applied, with this result's stated value. */
  constraints: { constraint: string; requested: unknown; stated: unknown }[];
  evidence: { verified: string[]; expired: string[]; selfDeclared: boolean; availability: string; status: string; stale: boolean; lastObservedAt: string | null; signals: { signal: string; factor: number; via: string; meaning: string }[] };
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
  /** A record not observed for longer than this is reported stale. A policy, not a protocol rule. Default 30. */
  staleAfterDays?: number;
  now?: () => Date;
  /** The operator's per-peer visibility, applied to every query. Absent: no federation. */
  federationPolicy?: () => Promise<FederationReadPolicy>;
  /** Current state of a federation peer, for "is the remote still available". */
  peerStatus?: (peerId: string) => Promise<{ name: string; state: string; lastSuccessAt?: string; lastAttemptAt?: string; removed: boolean; enabled: boolean } | null>;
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

const CAPABILITY_FILTERS = ["requiresAuth", "effects", "accepts", "returns", "capabilityKinds", "providers", "inputFields", "outputFields", "observedSince"] as const;
const SERVICE_TYPES = ["service", "api", "mcp_server"];

const DAY_MS = 24 * 3600 * 1000;

/** A federated result says how its signature reads now: separately from publisher, network and local verification. */
function withSignature(r: SearchResult, policy: FederationReadPolicy | undefined): SearchResult {
  if (!r.federation || !policy?.signature) return r;
  const reading = policy.signature(r.federation.peerId, signatureOf(r.federation));
  return { ...r, federation: { ...r.federation, signature: { state: reading.state, explanation: reading.explanation } } };
}

function toResult(hit: Hit, now: Date, staleMs: number): SearchResult {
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
    ...(hit.ranking ? { ranking: { relevance: hit.relevance ?? hit.score, factor: hit.ranking.factor, signals: hit.ranking.signals } } : {}),
    matchedTerms: hit.matchedTerms,
    ...(d.capability ? { capability: d.capability } : {}),
    ...(d.native ? { native: d.native } : {}),
    // Where the record came from. Federation is provenance, never a ranking signal.
    origin: d.federation ? "federated" : "local",
    ...(d.federation ? { federation: d.federation } : {}),
    evidence: {
      indexed: { generation: d.gen, indexedAt: d.indexedAt },
      retrieved: { methods: d.retrievalMethods, ...(d.lastObservedAt ? { lastObservedAt: d.lastObservedAt } : {}) },
      observed: { availability: d.availability },
      publisherClaimed: d.publisherClaimed,
      verified: hit.labels.filter((l) => VERIFIED.has(l)),
      ...(hit.expired.length ? { expired: hit.expired } : {}),
      sourceKinds: d.sourceKinds,
      stale: isStale(d.lastObservedAt, now, staleMs),
    },
  };
}

function isStale(lastObservedAt: string | undefined, now: Date, staleMs: number): boolean {
  return !lastObservedAt || now.getTime() - Date.parse(lastObservedAt) > staleMs;
}

export class SearchApi {
  readonly reader: IndexReader;
  readonly #ledger: ResourceLedger;
  readonly #projector: IndexProjector | undefined;
  readonly #interval: number;
  readonly #now: () => Date;
  readonly #staleMs: number;
  readonly #federationPolicy: SearchApiOptions["federationPolicy"];
  readonly #peerStatus: SearchApiOptions["peerStatus"];
  #policyCache: { at: number; value: FederationReadPolicy } | null = null;
  #lastRefresh = 0;

  constructor(options: SearchApiOptions) {
    this.#ledger = options.ledger;
    this.reader = options.reader ?? new IndexReader(options.ledger, { ...(options.now ? { now: options.now } : {}), ...(options.staleAfterDays !== undefined ? { staleAfterDays: options.staleAfterDays } : {}) });
    this.#projector = options.projector;
    this.#interval = options.refreshIntervalMs ?? 1000;
    this.#now = options.now ?? (() => new Date());
    this.#staleMs = (options.staleAfterDays ?? 30) * DAY_MS;
    this.#federationPolicy = options.federationPolicy;
    this.#peerStatus = options.peerStatus;
  }

  /** Peer policy, read at most once a second (a policy change applies within that). */
  async #policy(): Promise<FederationReadPolicy | undefined> {
    if (!this.#federationPolicy) return undefined;
    const t = this.#now().getTime();
    if (this.#policyCache && t - this.#policyCache.at < 1000) return this.#policyCache.value;
    const value = await this.#federationPolicy();
    this.#policyCache = { at: t, value };
    return value;
  }

  /**
   * For an imported resource: who published it, which network first recorded it, which peer
   * introduced it, whether this installation verified it, what the originating network reports,
   * whether the peer is still reachable, and the record behind each answer. Null for local ones.
   */
  async #federationOf(view: ResourceView, viewer: Viewer) {
    const origin = federationOrigin(view.display);
    if (!origin) return null;
    const claimOf = (predicate: string) => view.claims[predicate]?.find((c) => c.source.kind === "federation");
    const prov = claimOf("federation.provenance");
    const pub = claimOf("federation.publisher");
    const remote = claimOf("federation.remoteVerification");
    // A capability is checked through the resource that exposes it.
    let checked = view;
    if (view.resource.type === "capability") {
      const provider = view.relationships.incoming.find((r) => r.kind === "exposes" || r.kind === "implements");
      if (provider) checked = await this.#ledger.describe(provider.from, viewer).catch(() => view);
    }
    const local = (await this.#ledger.verifications(checked.resource.id, viewer, { dimension: "protocol" }).catch(() => [])).slice(-20);
    const latest = (target: (t: string) => boolean) => [...local].reverse().find((v) => target(v.target ?? ""));
    const descriptor = latest((t) => t.endsWith(":descriptor"));
    const consistency = latest((t) => t === "federation:declared-consistency");
    const associations = (await this.#ledger.associations(checked.resource.id, viewer).catch(() => [])).filter((a) => a.status === "current").slice(0, 20);
    const peer = this.#peerStatus ? await this.#peerStatus(origin.peerId).catch(() => null) : null;
    const now = this.reader.now().toISOString();
    const pv = (prov?.value ?? {}) as Record<string, unknown>;
    const policy = await this.#policy();
    const reading = policy?.signature?.(origin.peerId, signatureOf(origin));
    const sigChecks = (await this.#ledger.verifications(view.resource.id, viewer, { dimension: "provenance" }).catch(() => [])).filter((v) => v.target === "federation:signature").slice(-5);
    return {
      origin: "federated" as const,
      signature: {
        state: reading?.state ?? (origin.signingKid ? "unclassified" : "legacy-unsigned"),
        ...(reading ? { explanation: reading.explanation } : {}),
        ...(origin.signingKid ? { kid: origin.signingKid, ...(origin.signingFingerprint ? { fingerprint: origin.signingFingerprint } : {}), ...(origin.signedReceivedAt ? { receivedAt: origin.signedReceivedAt } : {}) } : {}),
        ...(reading?.key ? { key: reading.key } : {}),
        ...(reading?.peerTrust ? { peerTrust: reading.peerTrust } : {}),
        evidence: sigChecks.map((v) => ({ id: v.id, checkedAt: v.checkedAt, ...(v.evidence?.digest ? { signedDigest: v.evidence.digest } : {}), kid: (v.evidence?.data as Record<string, unknown> | undefined)?.["kid"] })),
        note: "Proves only that the originating network's key signed the record this installation received. It does not make the publisher, the resource or its claims true, safe or authorized, and it is not a ranking signal.",
      },
      distinctions: {
        networkIdentity: `${origin.networkId}: the originating Search installation, identified by its signing keys, not by its URL.`,
        publisherIdentity: "Who that network says published the resource. A peer's statement; this installation did not check it.",
        signingKey: "The network key that signed the record. A valid signature means the network sent exactly this; nothing more.",
        peerTrust: "This installation's operator's decision to accept that network's keys (approved fingerprints, rotations, revocations).",
        verificationResult: "This installation's own retrieval and check of the canonical URL (localVerification). Independent of the signature.",
      },
      publishedBy: pub
        ? { ...(pub.value as object), statedBy: origin.networkId, basis: "declared by the originating network; this installation did not verify the publisher's identity or ownership" }
        : { unknown: true },
      firstRecordedBy: { networkId: origin.networkId, ...(origin.networkName ? { networkName: origin.networkName } : {}), basis: "the network whose feed carried the publication as its own; transitive re-export is not supported" },
      introducedBy: { peerId: origin.peerId, ...(origin.peerName ? { peerName: origin.peerName } : {}), ...(typeof pv["peerBaseUrl"] === "string" ? { baseUrl: pv["peerBaseUrl"] } : {}), basis: "a peer this installation's operator registered and pinned to that network id" },
      remote: {
        ...(origin.remoteResourceId ? { resourceId: origin.remoteResourceId } : {}),
        ...(origin.remotePublicationId ? { publicationId: origin.remotePublicationId } : {}),
        ...(typeof pv["revision"] === "string" ? { revision: pv["revision"] } : {}),
        ...(typeof pv["canonicalUrl"] === "string" ? { canonicalUrl: pv["canonicalUrl"] } : {}),
        ...(origin.remoteLifecycle ? { lifecycle: origin.remoteLifecycle } : {}),
        ...(origin.receivedAt ? { receivedAt: origin.receivedAt } : {}),
      },
      localVerification: {
        state: descriptor ? (descriptor.outcome === "verified" && (!descriptor.expiresAt || descriptor.expiresAt > now) ? "verified" : descriptor.outcome === "verified" ? "expired" : descriptor.outcome) : "not-checked",
        ...(descriptor ? { checkedAt: descriptor.checkedAt, verificationId: descriptor.id, ...(descriptor.contract?.fingerprint ? { fingerprint: descriptor.contract.fingerprint } : {}), ...(descriptor.failure ? { failure: descriptor.failure } : {}) } : {}),
        ...(consistency ? { matchesRemoteReport: consistency.outcome === "verified" ? true : consistency.outcome === "failed" ? false : null, consistencyVerificationId: consistency.id } : {}),
        note: "This installation's own check of the canonical URL.",
      },
      remoteVerification: remote ? { ...(remote.value as object), label: "reported by the originating network; recorded as its claim, not as verification here" } : null,
      remoteAvailable: peer
        ? { peerState: peer.state, enabled: peer.enabled, removed: peer.removed, ...(peer.lastSuccessAt ? { lastSuccessfulSync: peer.lastSuccessAt } : {}), ...(peer.lastAttemptAt ? { lastAttempt: peer.lastAttemptAt } : {}), note: "whether the peer answered its latest sync; an unreachable peer withdraws nothing" }
        : { peerState: "unknown" },
      evidence: {
        provenance: prov ? { observationId: prov.observationId, observedAt: prov.observedAt, source: { kind: prov.source.kind, id: prov.source.id, ...(prov.source.originalId ? { url: prov.source.originalId } : {}) } } : null,
        publisher: pub ? { observationId: pub.observationId, observedAt: pub.observedAt } : null,
        localChecks: local.filter((v) => v.target?.endsWith(":descriptor") || v.target === "federation:declared-consistency").map((v) => ({ id: v.id, target: v.target, outcome: v.outcome, checkedAt: v.checkedAt })).slice(-5),
        associations: associations.map((a) => ({ kind: a.kind, with: a.a === checked.resource.id ? a.b : a.a, strength: a.strength, basis: a.basis })),
      },
    };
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
    const federation = await this.#policy();
    const r = this.reader.search(scopeKeys, { ...request, ...(federation ? { federation } : {}) });
    const st = this.reader.status();
    return {
      results: r.hits.map((h) => withSignature(toResult(h, this.reader.now(), this.#staleMs), federation)),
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
      results: response.results.map((r) => ({ ...r, match: explain(r, terms, requestedProtocols, filters, r.providers) })),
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
      assurance: assuranceOf({
        labels: view.evidence.labels,
        declaredBy: view.evidence.declaredBy,
        sourceKinds: Object.values(view.claims).flat().map((c) => c.source.kind),
        conflicts: 0,
        stale: isStale(view.lastObservedAt, this.reader.now(), this.#staleMs),
        availability: view.evidence.availability,
        own: verificationTargets(view.evidence, this.reader.now()),
        providers: [],
      }),
      relationships: {
        outgoing: view.relationships.outgoing.map(({ kind, to }) => ({ kind, id: to })),
        incoming: view.relationships.incoming.map(({ kind, from }) => ({ kind, id: from })),
      },
      ...(await this.#federationOf(view, viewerOf(scopeKeys)).then((f) => (f ? { federation: f } : {}))),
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
    /** What each provider states about connecting to it, for the native integration path. */
    const providerFacts: ProviderFacts[] = [];
    const providerEdges = [
      ...view.relationships.incoming.filter((x) => x.kind === "exposes" || x.kind === "implements").map((x) => ({ id: x.from, kind: x.kind })),
      ...view.relationships.outgoing.filter((x) => x.kind === "available_through").map((x) => ({ id: x.to, kind: x.kind })),
    ].filter((e, i, all) => all.findIndex((o) => o.id === e.id) === i);
    for (const r of providerEdges) {
      try {
        const p = await this.#ledger.describe(r.id, viewer, asOf ? { at: asOf } : {});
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
        providerFacts.push({
          id: p.resource.id,
          type: p.resource.type,
          status: p.resource.status,
          identifiers: p.identifiers,
          display: Object.fromEntries(PROVIDER_FACTS.filter((k) => p.display[k] !== undefined).map((k) => [k, p.display[k]])),
        });
        providers.push({
          id: p.resource.id,
          type: p.resource.type,
          relationship: r.kind,
          title: (p.display["name"] as string | undefined) ?? p.identifiers[0]?.value ?? p.resource.id,
          status: p.resource.status,
          identifiers: p.identifiers.filter((i) => i.scheme !== "name"),
          labels: p.evidence.labels,
          verification: verificationTargets(p.evidence, now),
          documentation: docs,
          ...(typeof p.display["appport.application.id"] === "string" ? { appportApplicationId: p.display["appport.application.id"] } : {}),
          ...(await this.#publisherOf(p, viewer, now)),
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
    const native = nativeIdentity(d);
    const contractHistory = contractVersions(observations.filter((o) => !asOf || o.observedAt <= asOf));
    const conflicts = CONTRACT_PREDICATES.flatMap((predicate) => {
      const list = view.claims[predicate] ?? [];
      const digests = new Set(list.map((c) => digestOf(c.value)));
      if (digests.size < 2) return [];
      return [{ predicate, selected: { source: list[0]!.sourceKey, observedAt: list[0]!.observedAt }, values: list.map((c) => ({ source: c.sourceKey, basis: c.basis, observedAt: c.observedAt, digest: digestOf(c.value) })) }];
    });
    const lastObservedAt = view.lastObservedAt;
    const ageDays = lastObservedAt ? Math.floor((now.getTime() - Date.parse(lastObservedAt)) / DAY_MS) : null;
    const stale = isStale(lastObservedAt, now, this.#staleMs);
    const interfacesKnown = Array.isArray(d["interfaces"]) && d["interfaces"].length > 0 || providerFacts.some((p) => Array.isArray(p.display["interfaces"]) && (p.display["interfaces"] as unknown[]).length > 0);
    const unknown = [
      ...(sourced("inputSchema") ? [] : ["its input schema: no source states one"]),
      ...(sourced("outputSchema") ? [] : ["its output schema: no source states one"]),
      ...(sourced("auth.required") ? [] : ["whether authentication is required"]),
      ...(providers.length ? [] : ["which application, agent, server or API exposes it (no visible provider)"]),
      ...(interfacesKnown ? [] : ["an endpoint to connect to"]),
      ...(stale ? [lastObservedAt ? `its current state at the source: last observed ${ageDays} days ago` : "its current state at the source: never observed"] : []),
      ...(conflicts.length ? [`which of the conflicting ${conflicts.map((c) => c.predicate).join(", ")} statements the source holds now`] : []),
    ];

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
      native: native ? { ...native, ...(sourced("native") ? { source: sourced("native")!.source, observedAt: sourced("native")!.observedAt } : { derived: "from claims recorded before native identity was stated" }) } : null,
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
        outputs: facet.outputs,
        /** Sources that state different contracts. The selected one is shown above; none is hidden. */
        conflicts,
        selection: "When sources differ: a source whose ownership is verified first, then observed over declared over extracted, then the most recent.",
        /** One entry per distinct contract a source stated, oldest first. The current one is marked. */
        // A contract that returns (A, B, A) is listed three times; only its latest listing is current.
        history: ((cur) => {
          const at = contractHistory.map((h) => h.digest).lastIndexOf(cur);
          return contractHistory.map((h, i) => ({ ...h, current: i === at }));
        })(digestOf({ inputSchema: d["inputSchema"] ?? null, outputSchema: d["outputSchema"] ?? null, version: native?.version ?? null, documentVersion: native?.documentVersion ?? null })),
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
      freshness: { lastObservedAt: lastObservedAt ?? null, ageDays, stale, staleAfterDays: this.#staleMs / DAY_MS, note: "Staleness is this instance's policy. Being observed recently does not mean the capability works." },
      unknown,
      assurance: assuranceOf({
        labels: eff.labels,
        declaredBy: view.evidence.declaredBy,
        sourceKinds: Object.values(view.claims).flat().map((c) => c.source.kind),
        conflicts: conflicts.length,
        stale,
        availability: view.evidence.availability,
        own: verificationTargets(view.evidence, now),
        providers: providers.map((p) => ({ id: p.id, targets: (p as { verification?: ReturnType<typeof verificationTargets> }).verification ?? [] })),
      }),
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
          "that an endpoint which answers serves this capability correctly: availability is not proof that it works",
          ...(checks.some((c) => c.state === "expired") ? ["the expired checks above have not been repeated since they expired"] : []),
        ],
      },
      history: {
        observations: observations.filter(inTime).length,
        ...(observations[0] ? { firstObservedAt: observations[0].observedAt } : {}),
        events: events.filter(inTime).map((e) => ({ kind: e.kind, from: e.from ?? null, to: e.to, at: e.at, reason: e.reason ?? null })),
      },
      ...(await this.#federationOf(view, viewer).then((f) => (f ? { federation: f } : {}))),
      next: nextSteps({ kind, origin, name: appportName, version: facet.version, applicationId: appportProvider?.appportApplicationId as string | undefined, usable, reference: reference?.state, digest: sourced("appport.capabilityDigest")?.value as string | undefined, interfaces: d["interfaces"], active: view.resource.status === "active", native, display: d, providers: providerFacts }),
    };
  }

  /**
   * Who registered a provider and what ownership evidence exists for it, read from the ledger
   * at request time. Registration is a publisher's claim of the resource; ownership is a
   * recorded check of its origin. Neither verifies the capability or grants anything.
   */
  async #publisherOf(p: Awaited<ReturnType<ResourceLedger["describe"]>>, viewer: Viewer, now: Date) {
    const reg = await this.#ledger.getRegistration(p.resource.id, viewer).catch(() => null);
    const ownership = Object.entries(p.evidence.dimensions["ownership"]?.targets ?? {}).map(([target, t]) => ({
      target,
      state: t.state === "verified" && t.expiresAt && t.expiresAt <= now.toISOString() ? "expired" : t.state,
      method: t.method,
      checkedAt: t.checkedAt,
      ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}),
    }));
    if (!reg && !ownership.length) return {};
    let identity: { id: string; name?: string; kind?: string } | undefined;
    if (reg) {
      const rec = await this.#ledger.getPublisher(reg.publisherId, viewer).catch(() => null);
      identity = { id: reg.publisherId, ...(rec ? { name: rec.name, kind: rec.kind ?? "individual" } : {}) };
    }
    const current = reg ? ownership.find((o) => o.target === `publisher:${reg.publisherId}`) : undefined;
    return {
      publisher: {
        registered: !!reg,
        ...(identity ? { identity, registeredAt: reg!.registeredAt } : {}),
        ownership: current ?? { state: "not-checked" },
        ...(ownership.length > (current ? 1 : 0) ? { otherOwnershipRecords: ownership.filter((o) => o !== current) } : {}),
        note: "Registration is the publisher's claim to this resource. An ownership check records that the publisher controlled the origin (HTTPS file or DNS record) when checked. Neither verifies this capability, its behaviour or its contract, and neither grants any authority to use it.",
      },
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
      visible.push({ kind: e.kind, direction: e.direction, resource: toResult({ doc: d, score: 0, matchedTerms: [], ...effectiveLabels(d, this.reader.now()) }, this.reader.now(), this.#staleMs) });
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
export function explain(r: SearchResult, terms: readonly string[], protocols: readonly string[], filters: QueryFilters, providers: readonly { id?: string; title: string }[]): MatchExplanation {
  const split = (x?: string) => (x ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]/g, " ");
  const bag = (...texts: (string | undefined)[]) => new Set(tokenize(texts.map((t) => split(t)).join(" ")));
  const name = bag(r.title, r.capability?.name, r.native?.id);
  const description = bag(r.description);
  const input = bag(...(r.capability?.inputs ?? []).flatMap((f) => [f.name, f.description]), ...(r.capability?.accepts ?? []));
  const output = bag(...(r.capability?.outputs ?? []).flatMap((f) => [f.name, f.description]), ...(r.capability?.returns ?? []));
  const related = bag(...providers.map((p) => p.title), ...r.capabilities.map((c) => c.title), ...r.tags);
  const hit = (set: Set<string>) => terms.filter((t) => set.has(t));
  const inputHits = hit(input);
  const outputHits = hit(output);
  const fields = { name: hit(name), description: hit(description), schema: [...new Set([...inputHits, ...outputHits])], input: inputHits, output: outputHits, related: hit(related) };
  const relatedMatches = [
    ...providers.filter((p) => p.id && hit(bag(p.title)).length).map((p) => ({ id: p.id!, title: p.title, via: "provider" as const })),
    ...r.capabilities.filter((c) => hit(bag(c.title)).length).map((c) => ({ id: c.id, title: c.title, via: "capability" as const })),
  ];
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
    providers: r.providers.map((p) => p.id),
    inputFields: r.capability?.inputs.map((f) => f.name),
    outputFields: r.capability?.outputs.map((f) => f.name),
    observedSince: r.evidence.retrieved.lastObservedAt,
  };
  return {
    kind,
    coverage: terms.length ? Math.round((matched.size / terms.length) * 100) / 100 : 0,
    fields,
    relatedMatches,
    ...(protocols.length ? { protocol: { requested: [...protocols], matched: r.protocols.filter((p) => protocols.includes(p)) } } : {}),
    constraints: CAPABILITY_FILTERS.filter((c) => filters[c] !== undefined).map((c) => ({ constraint: c, requested: filters[c], stated: stated[c] ?? null })),
    evidence: {
      verified: r.evidence.verified,
      expired: r.evidence.expired ?? [],
      selfDeclared: r.labels.includes("self-declared"),
      availability: r.evidence.observed.availability,
      status: r.status,
      stale: r.evidence.stale,
      lastObservedAt: r.evidence.retrieved.lastObservedAt ?? null,
      signals: r.ranking?.signals ?? [],
    },
  };
}

/** Protocol, capability and endpoint checks of a resource as of `now` (ownership excluded). */
export function verificationTargets(evidence: { dimensions: Record<string, { targets: Record<string, { state: string; checkedAt: string; method: string; expiresAt?: string; lastVerifiedAt?: string }> }> }, now: Date) {
  const t = now.toISOString();
  return (["protocol", "capability", "endpoint"] as const).flatMap((dimension) =>
    Object.entries(evidence.dimensions[dimension]?.targets ?? {}).map(([target, x]) => ({
      dimension,
      target,
      state: x.state === "verified" && x.expiresAt && x.expiresAt <= t ? "expired" : x.state,
      checkedAt: x.checkedAt,
      method: x.method,
      ...(x.expiresAt ? { expiresAt: x.expiresAt } : {}),
      lastVerifiedAt: x.lastVerifiedAt ?? null,
    })),
  );
}

/**
 * What kind of knowledge Search has about a resource, kept apart:
 *  - publisherAsserted:      a registered publisher submitted claims about it;
 *  - independentlyObserved:  Search (crawler, directory, protocol probe) recorded claims itself;
 *  - independentlyVerified:  a check of its description (or its provider's) passed and is current;
 *  - stale, conflicting, unavailable: as named; unknown: nothing is recorded beyond its identity.
 * Ownership is not part of verification. None of this implies safety or authority.
 */
export function assuranceOf(input: {
  labels: readonly string[];
  declaredBy: readonly string[];
  sourceKinds: readonly string[];
  conflicts: number;
  stale: boolean;
  availability: string;
  own: ReturnType<typeof verificationTargets>;
  providers: { id: string; targets: ReturnType<typeof verificationTargets> }[];
}) {
  const verifiedVia = input.own.some((c) => c.state === "verified") ? "own" : input.providers.find((p) => p.targets.some((c) => c.state === "verified"))?.id;
  const failedVia = input.own.some((c) => c.state === "failed") ? "own" : input.providers.find((p) => p.targets.some((c) => c.state === "failed"))?.id;
  const relevant = verifiedVia === "own" || (!verifiedVia && input.own.length) ? input.own : (input.providers.find((p) => p.id === (verifiedVia ?? failedVia))?.targets ?? []);
  const observed = input.sourceKinds.some((k) => k === "crawler" || k === "directory" || k === "protocol-probe" || k === "search-provider");
  const asserted = input.declaredBy.some((k) => k.startsWith("publisher:"));
  // Imported from a federation peer and not checked here: the peer's (and its publisher's) assertion only.
  const peerAsserted = input.sourceKinds.includes("federation");
  const state = verifiedVia && !(failedVia && failedVia === verifiedVia) ? "independently-verified" : observed ? "independently-observed" : asserted ? "publisher-asserted" : peerAsserted ? "peer-asserted" : "unknown";
  return {
    state,
    publisherAsserted: asserted,
    peerAsserted,
    independentlyObserved: observed,
    independentlyVerified: verifiedVia ? { via: verifiedVia === "own" ? "own" : { provider: verifiedVia }, checks: relevant } : null,
    ...(failedVia ? { latestCheckFailed: { via: failedVia === "own" ? "own" : { provider: failedVia } } } : {}),
    stale: input.stale,
    conflicting: input.conflicts > 0 || input.labels.includes("declared-mismatch"),
    unavailable: input.availability === "unavailable",
    unknown: !observed && !asserted && !verifiedVia && !peerAsserted,
    note: "Verified means Search retrieved the description and it held up when checked: not that the capability works, is safe, or that anyone may use it. Ownership verification says who controls the origin and is reported separately.",
  };
}

export type { SchemaField };

const CHECK_MEANING: Record<string, string> = {
  "appport/1:capability-reference": "AppPort reference check: the published capability matches the application's authoritative manifest (digest)",
  "appport/1": "AppPort discovery: the application's published description is consistent with its manifest",
};

/** Provider statements that matter for connecting: shown as stated, never contacted. */
const PROVIDER_FACTS = ["name", "interfaces", "securitySchemes", "securityRequirements", "auth.required", "a2a.extendedCard.declared", "native", "servers", "packages", "mcp.name"] as const;

interface ProviderFacts {
  id: string;
  type: string;
  status: string;
  identifiers: { scheme: string; value: string }[];
  display: Record<string, unknown>;
}

/** The predicates that make up a capability's contract. */
const CONTRACT_PREDICATES = ["inputSchema", "outputSchema", "native", "description"] as const;

/** A short, stable digest of a JSON value (key order normalized). */
export function digestOf(value: unknown): string {
  const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v);
  return `sha256:${createHash("sha256").update(JSON.stringify(canon(value) ?? null)).digest("hex").slice(0, 16)}`;
}

/**
 * The distinct contracts each source stated over time: input schema, output schema and the native
 * version. Consecutive observations with the same contract are one entry; a change starts a new one.
 * Observations that state no contract (retrieval evidence, verifications) do not count.
 */
export function contractVersions(observations: readonly { observedAt: string; source: { kind: string; id: string; adapter: string }; statements: readonly { predicate: string; value: unknown }[] }[]) {
  const out: { digest: string; source: string; adapter: string; firstObservedAt: string; lastObservedAt: string; observations: number; hasInputSchema: boolean; hasOutputSchema: boolean; version: unknown; documentVersion: unknown }[] = [];
  const last = new Map<string, (typeof out)[number]>();
  for (const o of observations) {
    const get = (p: string) => o.statements.find((st) => st.predicate === p)?.value;
    const native = get("native") as Record<string, unknown> | undefined;
    if (get("inputSchema") === undefined && get("outputSchema") === undefined && native === undefined) continue;
    const contract = { inputSchema: get("inputSchema") ?? null, outputSchema: get("outputSchema") ?? null, version: native?.["version"] ?? null, documentVersion: native?.["documentVersion"] ?? null };
    const digest = digestOf(contract);
    const source = `${o.source.kind}:${o.source.id}`;
    const prev = last.get(source);
    if (prev && prev.digest === digest) {
      prev.lastObservedAt = o.observedAt;
      prev.observations++;
      continue;
    }
    const entry = { digest, source, adapter: o.source.adapter, firstObservedAt: o.observedAt, lastObservedAt: o.observedAt, observations: 1, hasInputSchema: contract.inputSchema !== null, hasOutputSchema: contract.outputSchema !== null, version: contract.version, documentVersion: contract.documentVersion };
    out.push(entry);
    last.set(source, entry);
  }
  return out;
}

/** What a developer does next, per protocol. Instructions only: Search performs none of them. */
interface StepInput {
  kind?: string;
  origin?: string;
  name?: string;
  version?: string | number;
  applicationId?: string;
  usable: boolean;
  reference?: string;
  digest?: string;
  interfaces?: unknown;
  active: boolean;
  native?: NativeIdentity;
  display: Record<string, unknown>;
  providers: ProviderFacts[];
}

const NOT_CONNECTED = "Search has not connected to it, called it or checked that it works. These are the publisher's stated requirements.";

/**
 * The native path for a capability that AppPort does not expose: what its own protocol needs, as
 * the documents state it. Search performs none of these steps.
 */
function nativeSteps(c: StepInput) {
  const isArr = (v: unknown): v is unknown[] => Array.isArray(v);
  const provider = (type: string) => c.providers.find((p) => p.type === type);
  const ident = (p: ProviderFacts | undefined, scheme: string) => p?.identifiers.find((i) => i.scheme === scheme)?.value;
  const base = (via: string, endpoints: unknown[], parent: ProviderFacts | undefined) => {
    const blocked = !c.active ? "the capability is retired: its source no longer lists it" : parent && parent.status !== "active" ? `its ${parent.type.replace("_", " ")} is ${parent.status}` : endpoints.length === 0 ? "no endpoint is stated for it" : undefined;
    return { via, path: "native" as const, available: !blocked, ...(blocked ? { reason: blocked } : {}), searchConnects: false, note: NOT_CONNECTED };
  };
  if (c.kind === "a2a-skill") {
    const agent = provider("agent");
    const interfaces = isArr(agent?.display["interfaces"]) ? (agent!.display["interfaces"] as unknown[]) : [];
    return {
      ...base("a2a", interfaces, agent),
      target: { agentCard: ident(agent, "a2a-agent-card") ?? null, agent: agent?.display["name"] ?? null, skill: c.native?.id ?? null, protocolVersion: c.native?.protocolVersion ?? null },
      requirements: {
        interfaces,
        securitySchemes: agent?.display["securitySchemes"] ?? null,
        securityRequirements: c.display["securityRequirements"] ?? agent?.display["securityRequirements"] ?? null,
        authRequired: typeof c.display["auth.required"] === "boolean" ? c.display["auth.required"] : null,
        ...(agent?.display["a2a.extendedCard.declared"] === true ? { extendedCard: "the agent declares an extended Agent Card for authenticated clients; it may list skills or details the public card does not" } : {}),
      },
      steps: [
        { step: "inspect", action: "Fetch the Agent Card yourself and compare it with this record.", target: ident(agent, "a2a-agent-card") ?? null },
        { step: "connect", action: "Use an A2A client for one of the listed interfaces, with its protocolBinding and protocolVersion." },
        { step: "authorize", action: "Obtain credentials for one of the card's security requirements from the agent's operator. Search holds none and issues none." },
        { step: "use", action: "Send the agent a message for this task over A2A. The skill is the agent's own description of what it can do." },
      ],
    };
  }
  if (c.kind === "mcp-tool") {
    const server = provider("mcp_server");
    const endpoint = c.native?.document ?? ident(server, "mcp-endpoint") ?? null;
    const remotes = isArr(server?.display["interfaces"]) ? (server!.display["interfaces"] as { url?: string }[]).filter((r) => !endpoint || r.url === endpoint) : [];
    return {
      ...base("mcp", endpoint ? [endpoint] : [], server),
      target: { server: server?.display["mcp.name"] ?? server?.display["name"] ?? null, endpoint, tool: c.native?.id ?? null },
      requirements: {
        transports: remotes,
        authRequired: typeof server?.display["auth.required"] === "boolean" ? server.display["auth.required"] : null,
        ...(c.display["mcp.annotations"] ? { annotations: c.display["mcp.annotations"], annotationsNote: "MCP tool annotations are hints from the publisher, not guarantees" } : {}),
      },
      steps: [
        { step: "connect", action: "Connect an MCP client to the endpoint with one of its stated transports and initialize a session.", target: endpoint },
        { step: "inspect", action: "Call tools/list yourself and compare the tool's schema with this record (it came from a publisher's submission)." },
        { step: "authorize", action: "Supply the credentials the server requires (see its stated headers, or MCP authorization). Search holds none and issues none." },
        { step: "use", action: `Call tools/call with name ${JSON.stringify(c.native?.id ?? "")} from your MCP client.` },
      ],
    };
  }
  if (c.kind === "openapi-operation") {
    const api = provider("api");
    const interfaces = isArr(c.interfaces) ? (c.interfaces as unknown[]) : [];
    return {
      ...base("openapi", interfaces, api),
      target: { document: c.native?.document ?? ident(api, "openapi-document") ?? null, operation: c.native?.id ?? null, method: c.native?.method ?? null, path: c.native?.path ?? null },
      requirements: {
        servers: interfaces,
        securitySchemes: api?.display["securitySchemes"] ?? null,
        securityRequirements: c.display["securityRequirements"] ?? null,
        authRequired: typeof c.display["auth.required"] === "boolean" ? c.display["auth.required"] : null,
      },
      steps: [
        { step: "inspect", action: "Read the OpenAPI document yourself; it is the contract.", target: c.native?.document ?? null },
        { step: "authorize", action: "Obtain credentials for one of the operation's security requirements from the API's operator. Search holds none and issues none." },
        { step: "use", action: `Send ${c.native?.method ?? "the"} ${c.native?.path ?? "request"} to one of the servers, as the document describes.` },
      ],
    };
  }
  return { via: (c.kind?.split("-")[0] ?? "unknown") as string, path: "none" as const, available: false, reason: "not exposed by an AppPort application, an A2A agent, an MCP server or an OpenAPI document known to this instance", searchConnects: false, ...(c.interfaces ? { interfaces: c.interfaces } : {}) };
}

function nextSteps(c: StepInput) {
  if (c.kind === "appport-capability" && c.origin && c.name) {
    const blocked = !c.usable ? "the capability or its application is retired" : c.reference !== "verified" ? `the AppPort reference check is ${c.reference ?? "missing"}: re-check it (re-ingest the origin) or compare the live contract before relying on it` : undefined;
    return {
      via: "appport" as const,
      path: "appport" as const,
      available: !blocked,
      searchConnects: false,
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
  return nativeSteps(c);
}
