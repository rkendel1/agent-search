import { createHash } from "node:crypto";
import type { ResourceLedger } from "@appport/search-core";
import { INDEX_FORMAT } from "./projection.js";
import { LOOKBACK_MS, docsOf, readState, type IndexState, type StoredDoc } from "./store.js";
import { tokenize } from "./text.js";

/**
 * In-memory query side of the index, loaded from the durable projection and kept
 * current by polling it. Documents are partitioned by visibility scope: a query
 * only ever touches the partitions its viewer may see, and term statistics are
 * computed over those partitions alone, so another scope's documents cannot even
 * influence a score.
 */

export class SearchError extends Error {
  constructor(
    readonly code: "INVALID_ARGUMENT" | "NOT_FOUND" | "CURSOR_STALE" | "UNAVAILABLE" | "FORBIDDEN" | "RATE_LIMITED" | "UNAUTHENTICATED",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SearchError";
  }
}

export const MAX_LIMIT = 50;
export const MAX_QUERY_CHARS = 512;
const DEFAULT_STATUS = ["active"];

export interface QueryFilters {
  protocols?: string[];
  networks?: string[];
  /** Default ["active"]. Retired resources are available on request; suspended ones never are. */
  status?: string[];
  /** Every listed label must be present, e.g. ["protocol-verified"]. */
  labels?: string[];
  sourceKinds?: string[];
  availability?: string[];
  publisherClaimed?: boolean;
  /** Capabilities whose sources state that authentication is (true) or is not (false) required. Unknown matches neither. */
  requiresAuth?: boolean;
  /** Capabilities whose stated effect is one of these (AppPort: "observation", "consequential"). */
  effects?: string[];
  /** Capabilities that state they accept one of these media types (e.g. "text/csv"). */
  accepts?: string[];
  /** Capabilities that state they return one of these media types. */
  returns?: string[];
  /** capability.kind: appport-capability, mcp-tool, openapi-operation, a2a-skill. */
  capabilityKinds?: string[];
  /** Resources provided by one of these parents (resource ids of an application, agent, MCP server or API). */
  providers?: string[];
  /** Capabilities whose input schema states every one of these top-level fields (case-insensitive). */
  inputFields?: string[];
  /** Capabilities whose output schema states every one of these top-level fields (case-insensitive). */
  outputFields?: string[];
  /** Resources observed at or after this time (ISO-8601). Older ones are stale for this query. */
  observedSince?: string;
  /** "local": recorded by this installation; "federated": imported from a federation peer. */
  origin?: string[];
  /** Imports from these peers only (peer ids). */
  peers?: string[];
}

/** Per-peer visibility, decided by this installation's operator. Applied to every query. */
export interface FederationReadPolicy {
  /** Peers whose imports never appear in results (not visible, or removed). */
  hidden: ReadonlySet<string>;
  /** Peers whose imports appear only once this installation verified them itself. */
  requireVerified: ReadonlySet<string>;
  /**
   * Slice 10: how an import's signature reads now (the host classifies it from the current trust
   * in the signing key). Hidden classes never appear. Signing is not a ranking signal.
   */
  signature?: (peerId: string, signature: { kid: string; receivedAt: string } | undefined) => SignatureReading;
}

export interface SignatureReading {
  /** valid-current, valid-historical, key-compromised, signed-after-compromise, revoked, key-unknown, legacy-unsigned. */
  state: string;
  hidden: boolean;
  /** Why it reads this way, for a person. */
  explanation: string;
  key?: { kid: string; status: string; fingerprint?: string; compromisedAt?: string; retiredAt?: string; revokedAt?: string };
  peerTrust?: string;
}

const VERIFIED_LABELS = new Set(["ownership-verified", "endpoint-verified", "protocol-verified", "capability-verified", "independently-corroborated"]);

/**
 * A document's labels as of `now`: a verified label whose checks have all expired is dropped
 * and reported as expired, and a resource left with no verified label reads "unverified".
 */
export function effectiveLabels(doc: Pick<StoredDoc, "labels" | "labelExpiry">, now: Date): { labels: string[]; expired: string[] } {
  const t = now.toISOString();
  const expired = Object.entries(doc.labelExpiry ?? {})
    .filter(([label, until]) => until !== null && until <= t && doc.labels.includes(label))
    .map(([label]) => label)
    .sort();
  if (!expired.length) return { labels: doc.labels, expired };
  const labels = doc.labels.filter((l) => !expired.includes(l));
  if (!labels.some((l) => VERIFIED_LABELS.has(l)) && !labels.includes("unverified")) labels.push("unverified");
  return { labels, expired };
}

/**
 * Evidence signals that adjust relevance. Each multiplies the BM25 relevance; the product is
 * clamped to [0.6, 1.1], so evidence reorders results of similar relevance but cannot lift an
 * irrelevant result over a relevant one. A capability takes a signal from its own evidence or,
 * when it has none of its own, from a provider's (checks are recorded on the descriptor).
 *
 * Not signals, by design: ownership verification and publisher registration (they say who
 * controls an origin, not whether the description is real), duplicate candidates (shown, never
 * demoted), and anything a model infers. A high score does not mean safe, authorized or endorsed.
 */
export const RANKING_SIGNALS: Readonly<Record<string, { factor: number; meaning: string }>> = {
  verified: { factor: 1.1, meaning: "Search retrieved and checked the description itself and the check is current (protocol, capability or endpoint verification)" },
  "verification-failed": { factor: 0.85, meaning: "the latest check of the published description ran and did not pass (absent, invalid, cross-origin, identity mismatch)" },
  "declared-mismatch": { factor: 0.9, meaning: "what the registered publisher submitted differs from what Search retrieved" },
  unavailable: { factor: 0.9, meaning: "the description could not be retrieved at the latest attempt (not a withdrawal)" },
  stale: { factor: 0.95, meaning: "not observed within the staleness window" },
};
export const RANKING_BOUNDS = { min: 0.6, max: 1.1 } as const;
const RANKING_VERIFIED = new Set(["protocol-verified", "capability-verified", "endpoint-verified"]);

export interface RankingSignal {
  signal: string;
  factor: number;
  /** "own" or the provider resource id the signal came from. */
  via: string;
  meaning: string;
}

/** The evidence factor for one document. Pure. */
export function evidenceRanking(
  doc: Pick<StoredDoc, "availability" | "lastObservedAt">,
  labels: readonly string[],
  providers: readonly { id: string; labels: readonly string[]; availability: string }[],
  now: Date,
  staleMs: number,
): { factor: number; signals: RankingSignal[] } {
  const signals: RankingSignal[] = [];
  const add = (signal: string, via: string) => signals.push({ signal, factor: RANKING_SIGNALS[signal]!.factor, via, meaning: RANKING_SIGNALS[signal]!.meaning });
  const has = (ls: readonly string[], test: (l: string) => boolean) => ls.some(test);
  const from = (test: (l: string) => boolean): string | undefined => (has(labels, test) ? "own" : providers.find((p) => has(p.labels, test))?.id);
  const verified = from((l) => RANKING_VERIFIED.has(l));
  const failed = from((l) => l === "verification-failed");
  const mismatch = from((l) => l === "declared-mismatch");
  // A failure at the latest check outweighs an older pass on the same resource: no boost then.
  if (verified && !(failed && failed === verified)) add("verified", verified);
  if (failed) add("verification-failed", failed);
  if (mismatch) add("declared-mismatch", mismatch);
  const unavailable = doc.availability === "unavailable" ? "own" : providers.find((p) => p.availability === "unavailable")?.id;
  if (unavailable) add("unavailable", unavailable);
  if (!doc.lastObservedAt || now.getTime() - Date.parse(doc.lastObservedAt) > staleMs) add("stale", "own");
  const raw = signals.reduce((f, s) => f * s.factor, 1);
  const factor = Math.round(Math.min(RANKING_BOUNDS.max, Math.max(RANKING_BOUNDS.min, raw)) * 1e6) / 1e6;
  return { factor, signals };
}

export interface QueryRequest {
  q?: string;
  types?: string[];
  filters?: QueryFilters;
  limit?: number;
  cursor?: string;
  /** Set by the host from the operator's peer configuration, never from a request. */
  federation?: FederationReadPolicy;
}

export interface Hit {
  doc: StoredDoc;
  /** relevance x evidence factor. */
  score: number;
  /** BM25 relevance before evidence. */
  relevance?: number;
  ranking?: { factor: number; signals: RankingSignal[] };
  matchedTerms: string[];
  /** Labels as of the query: see effectiveLabels. */
  labels: string[];
  expired: string[];
}

interface Partition {
  docs: Map<string, StoredDoc>;
  postings: Map<string, Set<string>>;
  totalLength: number;
}

const strArr = (v: unknown, name: string, max = 20): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string") || v.length > max) throw new SearchError("INVALID_ARGUMENT", `${name} must be an array of at most ${max} strings`);
  return v as string[];
};

export class IndexReader {
  readonly #db: ResourceLedger["db"];
  #gen = -1;
  #format = 0;
  #partitions = new Map<string, Partition>();
  #loadedThrough = new Date(0).toISOString();
  #lastRefresh: string | null = null;
  #refreshing: Promise<void> | null = null;

  readonly #now: () => Date;

  readonly #staleMs: number;

  constructor(ledger: ResourceLedger, options: { now?: () => Date; staleAfterDays?: number } = {}) {
    this.#staleMs = (options.staleAfterDays ?? 30) * 24 * 3600_000;
    this.#db = ledger.db;
    this.#now = options.now ?? (() => new Date());
  }

  now(): Date {
    return this.#now();
  }

  get generation(): number {
    return this.#gen;
  }

  get loaded(): boolean {
    return this.#gen > 0;
  }

  /** Reload the active generation when it changed; otherwise pick up recent documents. */
  refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #refresh(): Promise<void> {
    const state = await readState(this.#db);
    const started = new Date().toISOString();
    if (!state || state.activeGen === 0) {
      this.#lastRefresh = started;
      return;
    }
    if (state.activeGen !== this.#gen) {
      const partitions = new Map<string, Partition>();
      for await (const d of docsOf(this.#db, state.activeGen)) this.#put(partitions, d);
      this.#partitions = partitions;
      this.#gen = state.activeGen;
      this.#format = state.format;
    } else {
      const since = new Date(Date.parse(this.#loadedThrough) - LOOKBACK_MS).toISOString();
      for await (const d of docsOf(this.#db, this.#gen, since)) this.#put(this.#partitions, d);
    }
    this.#loadedThrough = started;
    this.#lastRefresh = started;
  }

  #put(partitions: Map<string, Partition>, d: StoredDoc): void {
    // Remove any previous version wherever it was.
    for (const p of partitions.values()) {
      const old = p.docs.get(d.resourceId);
      if (!old) continue;
      p.docs.delete(d.resourceId);
      p.totalLength -= old.length ?? 0;
      for (const t of Object.keys(old.terms ?? {})) p.postings.get(t)?.delete(d.resourceId);
    }
    if (d.deleted) return;
    let p = partitions.get(d.scopeKey);
    if (!p) partitions.set(d.scopeKey, (p = { docs: new Map(), postings: new Map(), totalLength: 0 }));
    p.docs.set(d.resourceId, d);
    p.totalLength += d.length;
    for (const t of Object.keys(d.terms)) {
      let set = p.postings.get(t);
      if (!set) p.postings.set(t, (set = new Set()));
      set.add(d.resourceId);
    }
  }

  /** The visible document of a resource, or null. */
  doc(resourceId: string, scopeKeys: readonly string[]): StoredDoc | null {
    for (const k of scopeKeys) {
      const d = this.#partitions.get(k)?.docs.get(resourceId);
      if (d) return d;
    }
    return null;
  }

  /** Counts per scope the viewer can see, for coverage reporting. */
  coverage(scopeKeys: readonly string[]): { documents: number; byType: Record<string, number>; bySourceKind: Record<string, number>; byNetwork: Record<string, number> } {
    const byType: Record<string, number> = {};
    const bySourceKind: Record<string, number> = {};
    const byNetwork: Record<string, number> = {};
    let documents = 0;
    for (const k of new Set(scopeKeys)) {
      for (const d of this.#partitions.get(k)?.docs.values() ?? []) {
        documents++;
        byType[d.type] = (byType[d.type] ?? 0) + 1;
        byNetwork[d.network] = (byNetwork[d.network] ?? 0) + 1;
        for (const s of d.sourceKinds) bySourceKind[s] = (bySourceKind[s] ?? 0) + 1;
      }
    }
    return { documents, byType, bySourceKind, byNetwork };
  }

  status(): { generation: number; format: number; formatCurrent: boolean; lastRefresh: string | null; documents: number } {
    let documents = 0;
    for (const p of this.#partitions.values()) documents += p.docs.size;
    return { generation: this.#gen, format: this.#format, formatCurrent: this.#format === INDEX_FORMAT, lastRefresh: this.#lastRefresh, documents };
  }

  /** Ranked, filtered, paginated search over the viewer's partitions only. */
  search(scopeKeys: readonly string[], request: QueryRequest): { hits: Hit[]; total: number; nextCursor?: string; terms: string[] } {
    if (!this.loaded) throw new SearchError("UNAVAILABLE", "the index has not been built yet");
    const q = request.q ?? "";
    if (typeof q !== "string" || q.length > MAX_QUERY_CHARS) throw new SearchError("INVALID_ARGUMENT", `q must be a string of at most ${MAX_QUERY_CHARS} characters`);
    const types = strArr(request.types, "types");
    const f = request.filters ?? {};
    if (typeof f !== "object" || Array.isArray(f)) throw new SearchError("INVALID_ARGUMENT", "filters must be an object");
    const statuses = strArr(f.status, "filters.status") ?? DEFAULT_STATUS;
    if (statuses.includes("suspended")) throw new SearchError("INVALID_ARGUMENT", "suspended resources are not searchable");
    const protocols = strArr(f.protocols, "filters.protocols");
    const networks = strArr(f.networks, "filters.networks");
    const labels = strArr(f.labels, "filters.labels");
    const sourceKinds = strArr(f.sourceKinds, "filters.sourceKinds");
    const availability = strArr(f.availability, "filters.availability");
    const effects = strArr(f.effects, "filters.effects");
    const accepts = strArr(f.accepts, "filters.accepts")?.map((x) => x.toLowerCase());
    const returns = strArr(f.returns, "filters.returns")?.map((x) => x.toLowerCase());
    const capabilityKinds = strArr(f.capabilityKinds, "filters.capabilityKinds");
    if (f.requiresAuth !== undefined && typeof f.requiresAuth !== "boolean") throw new SearchError("INVALID_ARGUMENT", "filters.requiresAuth must be a boolean");
    const providers = strArr(f.providers, "filters.providers");
    const inputFields = strArr(f.inputFields, "filters.inputFields")?.map((x) => x.toLowerCase());
    const outputFields = strArr(f.outputFields, "filters.outputFields")?.map((x) => x.toLowerCase());
    if (f.observedSince !== undefined && (typeof f.observedSince !== "string" || Number.isNaN(Date.parse(f.observedSince)))) throw new SearchError("INVALID_ARGUMENT", "filters.observedSince must be an ISO-8601 timestamp");
    const origin = strArr(f.origin, "filters.origin");
    if (origin && origin.some((o) => o !== "local" && o !== "federated")) throw new SearchError("INVALID_ARGUMENT", 'filters.origin must contain "local" or "federated"');
    const peers = strArr(f.peers, "filters.peers");
    const fed = request.federation;
    const observedSince = f.observedSince !== undefined ? new Date(f.observedSince).toISOString() : undefined;
    const limit = request.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new SearchError("INVALID_ARGUMENT", `limit must be an integer from 1 to ${MAX_LIMIT}`);

    const terms = [...new Set(tokenize(q))];
    const fingerprint = createHash("sha256").update(JSON.stringify({ terms, types, f: { statuses, protocols, networks, labels, sourceKinds, availability, pc: f.publisherClaimed, ra: f.requiresAuth, effects, accepts, returns, capabilityKinds, providers, inputFields, outputFields, observedSince, origin, peers }, scopes: [...scopeKeys].sort() })).digest("hex").slice(0, 16);
    let offset = 0;
    if (request.cursor !== undefined) {
      let c: { g: number; f: string; o: number };
      try {
        c = JSON.parse(Buffer.from(String(request.cursor), "base64url").toString("utf8"));
      } catch {
        throw new SearchError("INVALID_ARGUMENT", "cursor is not valid");
      }
      if (c.f !== fingerprint || !Number.isInteger(c.o) || c.o < 0) throw new SearchError("INVALID_ARGUMENT", "cursor does not belong to this query");
      if (c.g !== this.#gen) throw new SearchError("CURSOR_STALE", "the index was rebuilt since this cursor was issued; repeat the query", { generation: this.#gen });
      offset = c.o;
    }

    const parts = [...new Set(scopeKeys)].map((k) => this.#partitions.get(k)).filter((p): p is Partition => !!p);
    const N = parts.reduce((n, p) => n + p.docs.size, 0);
    const avgdl = N ? parts.reduce((n, p) => n + p.totalLength, 0) / N : 1;
    const df = (t: string) => parts.reduce((n, p) => n + (p.postings.get(t)?.size ?? 0), 0);

    const candidates = new Map<string, StoredDoc>();
    if (terms.length) {
      for (const p of parts) for (const t of terms) for (const id of p.postings.get(t) ?? []) candidates.set(id, p.docs.get(id)!);
    } else {
      for (const p of parts) for (const [id, d] of p.docs) candidates.set(id, d);
    }
    const now = this.#now();
    const docOf = (id: string) => parts.find((p) => p.docs.has(id))?.docs.get(id);
    const fields = (have: readonly { name: string }[] | undefined, want: string[]) => want.every((w) => (have ?? []).some((f) => f.name.toLowerCase() === w));
    const media = (have: readonly string[] | undefined, want: string[]) => (have ?? []).some((m) => want.some((w) => m.toLowerCase() === w || m.toLowerCase().startsWith(`${w};`)));
    // Checked by this installation: the resource itself, or (a capability) the resource exposing it.
    const verifiedHere = (d: StoredDoc, eff: string[]) => eff.includes("protocol-verified") || d.providers.some((p) => { const x = docOf(p.id); return !!x && effectiveLabels(x, now).labels.includes("protocol-verified"); });
    const pass = (d: StoredDoc, eff: string[]) =>
      statuses.includes(d.status) &&
      (!types || types.includes(d.type)) &&
      (!protocols || d.protocols.some((x) => protocols.includes(x))) &&
      (!networks || networks.includes(d.network)) &&
      (!labels || labels.every((l) => eff.includes(l))) &&
      (f.requiresAuth === undefined || d.capability?.authRequired === f.requiresAuth) &&
      (!effects || (d.capability?.effect !== undefined && effects.includes(d.capability.effect))) &&
      (!accepts || media(d.capability?.accepts, accepts)) &&
      (!returns || media(d.capability?.returns, returns)) &&
      (!capabilityKinds || (d.capability?.kind !== undefined && capabilityKinds.includes(d.capability.kind))) &&
      (!providers || d.providers.some((p) => providers.includes(p.id))) &&
      (!inputFields || fields(d.capability?.inputs, inputFields)) &&
      (!outputFields || fields(d.capability?.outputs, outputFields)) &&
      (!observedSince || (d.lastObservedAt !== undefined && d.lastObservedAt >= observedSince)) &&
      (!sourceKinds || d.sourceKinds.some((s) => sourceKinds.includes(s))) &&
      (!availability || availability.includes(d.availability)) &&
      (f.publisherClaimed === undefined || d.publisherClaimed === f.publisherClaimed) &&
      (!origin || origin.includes(d.federation ? "federated" : "local")) &&
      (!peers || (!!d.federation && peers.includes(d.federation.peerId))) &&
      // The operator's peer policy: hidden peers never show; some need a local check first.
      (!d.federation || !fed || (!fed.hidden.has(d.federation.peerId) && (!fed.requireVerified.has(d.federation.peerId) || verifiedHere(d, eff)) && !(fed.signature && fed.signature(d.federation.peerId, signatureOf(d.federation)).hidden)));

    const k1 = 1.2;
    const b = 0.75;
    const idf = new Map(terms.map((t) => [t, Math.log(1 + (N - df(t) + 0.5) / (df(t) + 0.5))]));
    const hits: Hit[] = [];
    for (const d of candidates.values()) {
      const eff = effectiveLabels(d, now);
      if (!pass(d, eff.labels)) continue;
      let score = 0;
      const matched: string[] = [];
      for (const t of terms) {
        const tf = d.terms[t];
        if (!tf) continue;
        matched.push(t);
        score += idf.get(t)! * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.length) / avgdl)));
      }
      if (terms.length) score *= 0.5 + 0.5 * (matched.length / terms.length);
      const relevance = Math.round(score * 1e6) / 1e6;
      const providerEvidence = d.providers
        .map((p) => docOf(p.id))
        .filter((x): x is StoredDoc => !!x)
        .map((x) => ({ id: x.resourceId, labels: effectiveLabels(x, now).labels, availability: x.availability }));
      const ranking = evidenceRanking(d, eff.labels, providerEvidence, now, this.#staleMs);
      hits.push({ doc: d, score: Math.round(relevance * ranking.factor * 1e6) / 1e6, relevance, ranking, matchedTerms: matched, labels: eff.labels, expired: eff.expired });
    }
    hits.sort((x, y) => y.score - x.score || x.doc.title.localeCompare(y.doc.title) || x.doc.resourceId.localeCompare(y.doc.resourceId));
    const page = hits.slice(offset, offset + limit);
    const next = offset + limit < hits.length ? Buffer.from(JSON.stringify({ g: this.#gen, f: fingerprint, o: offset + limit })).toString("base64url") : undefined;
    return { hits: page, total: hits.length, ...(next ? { nextCursor: next } : {}), terms };
  }
}

export type { IndexState };

/** The signature fields of a federated document, as the classifier takes them. */
export function signatureOf(f: { signingKid?: string; signedReceivedAt?: string; receivedAt?: string }): { kid: string; receivedAt: string } | undefined {
  return f.signingKid ? { kid: f.signingKid, receivedAt: f.signedReceivedAt ?? f.receivedAt ?? "" } : undefined;
}
