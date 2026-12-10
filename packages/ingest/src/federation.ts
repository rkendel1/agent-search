import { createHash, randomBytes } from "node:crypto";
import { RESOURCE_TYPES, type ResourceLedger, type ResourceType, type StatementInput, type Viewer } from "@appport/search-core";
import { bodyText, type Retriever } from "@appport/search-retrieval";
import { DueWatermark, NEVER } from "./due.js";
import type { PublicationRecord } from "./publications.js";
import type { VerificationService } from "./verification.js";

/**
 * Federation: independently operated Search installations exchange discovery, not authority.
 *
 * Export side (`FederationFeed`): a read-only, paginated, versioned feed of this installation's
 * public publications, one record per publication, re-sequenced when the publication changes.
 * It describes what was published here and what this installation's own checks found, labelled
 * as such. It carries no credentials, grants or evidence a receiver could treat as its own.
 *
 * Import side (`FederationService`): explicitly configured peers, pulled on the existing worker
 * pass with a durable cursor. Each remote publication becomes a separate resource identified by
 * `federation-ref <networkId>/<remoteResourceId>`; the ledger's authority rule keeps it from ever
 * resolving to, attaching to or claiming a local resource. Remote statements are recorded with
 * source kind `federation` and basis `declared`; remote verification is a labelled claim, never a
 * verification record. This installation verifies the canonical URL itself with the existing
 * VerificationService.
 *
 * Not here, by design: push, gossip, a peer directory, auto-discovery, re-export of what a peer
 * sent (no transitive federation), execution, delegation or any grant.
 */

export const FEDERATION_PROTOCOL = "appport-search-federation";
export const FEDERATION_VERSION = 1;
export const FEDERATION_SOURCE = { adapter: "appport-search-federation", adapterVersion: "1" } as const;

const NETWORK = "federation_network";
const FEED = "federation_feed";
const PEERS = "federation_peers";
const IMPORTS = "federation_imports";
const SYNCS = "federation_syncs";
const SELF = "self";
const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };

/** Predicates never exported: retrieval facts are this installation's observations, federation.* would be re-export. */
const NOT_EXPORTED = /^(retrieval|http\.|federation\.)/;
const EXPORTED_STATES = new Set(["published", "retired", "suspended"]);

export type FederationErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "CONFLICT" | "FORBIDDEN" | "federation.CURSOR_EXPIRED" | "federation.INVALID_CURSOR";

export class FederationError extends Error {
  constructor(
    readonly code: FederationErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "FederationError";
  }
}

export interface FederationLimits {
  /** Records per page served and requested. */
  pageSize: number;
  maxPageSize: number;
  /** Bytes of one exported record (claims are trimmed to fit) and of one page read from a peer. */
  maxRecordBytes: number;
  maxPageBytes: number;
  maxCapabilities: number;
  maxClaims: number;
  maxClaimBytes: number;
  /** Pages read from one peer in one pass, and peers synced in one pass. */
  maxPagesPerSync: number;
  maxPeersPerPass: number;
  /** Interval between successful syncs, and failure backoff bounds. */
  syncIntervalMs: number;
  minBackoffMs: number;
  maxBackoffMs: number;
  leaseMs: number;
  /** A feed reader sees changes sequenced at least this long ago (concurrent writers settle first). */
  settleMs: number;
  timeoutMs: number;
  maxPeers: number;
}

export const DEFAULT_FEDERATION_LIMITS: FederationLimits = {
  pageSize: 50,
  maxPageSize: 100,
  maxRecordBytes: 256 * 1024,
  maxPageBytes: 8 * 1024 * 1024,
  maxCapabilities: 200,
  maxClaims: 100,
  maxClaimBytes: 16 * 1024,
  maxPagesPerSync: 5,
  maxPeersPerPass: 10,
  syncIntervalMs: 15 * 60_000,
  minBackoffMs: 60_000,
  maxBackoffMs: 6 * 3600_000,
  leaseMs: 5 * 60_000,
  settleMs: 2000,
  timeoutMs: 15_000,
  maxPeers: 100,
};

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const strip = <T>(r: unknown): T => {
  const { __version: _v, __versionToken: _t, ...rest } = r as Record<string, unknown>;
  return rest as T;
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (v: unknown) => JSON.stringify(v);
function isPrecondition(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code;
  return code === "PRECONDITION_FAILED" || code === "CONFLICT" || /precondition|version|exists/i.test((e as Error)?.message ?? "");
}
async function all<T>(db: ResourceLedger["db"], collection: string, where: unknown[] = [], max = 5000): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = (await db.query({ collection, where, limit: 500, ...(cursor ? { cursor } : {}) } as never)) as unknown as { records: T[]; nextCursor?: string; exhausted?: boolean };
    out.push(...page.records);
    if (page.exhausted || !page.nextCursor || out.length >= max) return out;
    cursor = page.nextCursor;
  }
}
function ensureIndexes(db: ResourceLedger["db"], pairs: readonly (readonly [string, string])[]) {
  const d = db as unknown as { collection(n: string): { createIndex?(c: { name: string; type: "hash"; field: string }): void; listIndexes?(): { name: string }[] } };
  for (const [c, f] of pairs) {
    const col = d.collection(c);
    const name = `${c}_${f}`;
    try {
      if (!col.listIndexes?.().some((i) => i.name === name)) col.createIndex?.({ name, type: "hash", field: f });
    } catch {
      /* an index another process created concurrently */
    }
  }
}

// ==================================================================== wire format

export type RemoteLifecycle = "active" | "retired" | "suspended" | "withdrawn";

/** One publication as a network exports it. Everything in it is that network's statement. */
export interface FederationRecord {
  kind: "publication";
  /** The publication id at the originating network. */
  id: string;
  sequence: string;
  /** Digest of the content below (not of sequence or revision): equal revisions are the same record. */
  revision: string;
  lifecycle: RemoteLifecycle;
  network: { id: string; name: string };
  publisher?: { id: string; name: string; kind: string; ownership: { status: string; method?: string; checkedAt?: string; expiresAt?: string } };
  resource?: { id: string; type: string; protocol: string; canonicalUrl: string; origin: string; status: string; claims: Record<string, unknown> };
  capabilities?: { id: string; type: string; status: string; claims: Record<string, unknown> }[];
  /** The originating network's own checks. A receiver records these as claims, never as its evidence. */
  verification?: { protocol?: { outcome: string; checkedAt: string; fingerprint?: string; failure?: string }; availability: string; labels: string[] };
  updatedAt: string;
  publishedAt?: string;
  withdrawnAt?: string;
}

export interface FeedPage {
  protocol: string;
  version: number;
  network: { id: string; name: string };
  epoch: string;
  records: FederationRecord[];
  cursor: string;
  hasMore: boolean;
  servedAt: string;
}

export interface NetworkInfo {
  protocol: string;
  version: number;
  versions: number[];
  network: { id: string; name: string; createdAt: string };
  epoch: string;
  scope: "public";
  operations: string[];
  limits: { maxPageSize: number };
  publications: number;
  note: string;
}

interface NetworkRecord {
  id: typeof SELF;
  networkId: string;
  name: string;
  epoch: string;
  createdAt: string;
  backfilledAt?: string;
  /** A feed write failed: the next read re-sequences every exported publication. */
  dirty?: boolean;
}

interface FeedEntry {
  id: string;
  seq: string;
  /** Once true, a publication that stops being eligible is served as a withdrawn tombstone. */
  exported: boolean;
  key: string;
}

function encodeCursor(epoch: string, seq: string): string {
  return Buffer.from(json({ v: 1, e: epoch, s: seq })).toString("base64url");
}
function decodeCursor(cursor: string): { e: string; s: string } {
  try {
    if (cursor.length > 500) throw new Error("long");
    const c = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { v?: unknown; e?: unknown; s?: unknown };
    if (c.v !== 1 || typeof c.e !== "string" || typeof c.s !== "string" || c.s.length > 200) throw new Error("shape");
    return { e: c.e, s: c.s };
  } catch {
    throw new FederationError("federation.INVALID_CURSOR", "the cursor is not one this network issued; start again without a cursor");
  }
}

/** Fields of a publication that change what its export says. */
function exportKey(p: PublicationRecord): string {
  return json([p.state, p.scope, p.resourceId ?? null, p.publisherId, p.ownership?.status ?? null, p.ownership?.expiresAt ?? null, p.refresh?.lastContentHash ?? null, p.refresh?.lastRunAt ?? null, p.refresh?.lastOutcome ?? null, p.source.type === "document" ? p.source.hash : null, p.tools?.hash ?? null, p.withdrawnAt ?? null]);
}
const eligible = (p: PublicationRecord) => p.scope === "public" && EXPORTED_STATES.has(p.state) && !!p.resourceId;

// ==================================================================== export side

export class FederationFeed {
  readonly #ledger: ResourceLedger;
  readonly #now: () => Date;
  readonly limits: FederationLimits;
  readonly #name: string | undefined;
  #ready: Promise<NetworkRecord> | null = null;

  constructor(options: { ledger: ResourceLedger; now?: () => Date; limits?: Partial<FederationLimits>; networkName?: string }) {
    this.#ledger = options.ledger;
    this.#now = options.now ?? (() => new Date());
    this.limits = { ...DEFAULT_FEDERATION_LIMITS, ...options.limits };
    this.#name = options.networkName?.slice(0, 100);
    ensureIndexes(this.#ledger.db, [[FEED, "exported"]]);
  }

  get #db() {
    return this.#ledger.db;
  }

  /** This installation's network identity: created once, then stable. */
  async network(): Promise<NetworkRecord> {
    const existing = (await this.#db.collection(NETWORK).get(SELF)) as NetworkRecord | null;
    if (existing) {
      // The id is the identity and never changes; the display name follows the configuration.
      if (this.#name && existing.name !== this.#name) {
        const renamed = { ...strip<NetworkRecord>(existing), name: this.#name };
        await this.#db.collection(NETWORK).insert(renamed as never, SELF).catch(() => undefined);
        return renamed;
      }
      return strip(existing);
    }
    const at = this.#now().toISOString();
    const rec: NetworkRecord = { id: SELF, networkId: `net_${randomBytes(12).toString("hex")}`, name: this.#name ?? "AppPort Search", epoch: `ep_${randomBytes(6).toString("hex")}`, createdAt: at };
    try {
      await this.#db.collection(NETWORK).insert(rec as never, SELF, { requireAbsent: true } as never);
      return rec;
    } catch {
      return strip((await this.#db.collection(NETWORK).get(SELF)) as NetworkRecord);
    }
  }

  /** Start a new feed epoch: every reader's cursor expires and it re-reads the feed (idempotently). */
  async resetEpoch(): Promise<string> {
    const n = (await this.#db.collection(NETWORK).get(SELF)) as (NetworkRecord & { __version: number }) | null;
    const rec = n ? strip<NetworkRecord>(n) : await this.network();
    const epoch = `ep_${randomBytes(6).toString("hex")}`;
    await this.#db.collection(NETWORK).insert({ ...rec, epoch } as never, SELF);
    this.#ready = null;
    return epoch;
  }

  /** Publications from before the feed existed, or after a failed feed write, are sequenced once. */
  async #ensure(): Promise<NetworkRecord> {
    const n = await this.network();
    if (n.backfilledAt && !n.dirty) return n;
    this.#ready ??= (async () => {
      for (const p of await all<PublicationRecord>(this.#db, "publications")) await this.touch(p, { force: true });
      const fresh = await this.network();
      const next = { ...fresh, backfilledAt: this.#now().toISOString() } as NetworkRecord;
      delete next.dirty;
      await this.#db.collection(NETWORK).insert(next as never, SELF);
      return next;
    })().finally(() => {
      this.#ready = null;
    });
    return this.#ready;
  }

  /**
   * A publication was written. Re-sequence its feed entry when what it exports changed. Never
   * creates an entry for a publication that was never public: its id must not appear.
   */
  async touch(p: PublicationRecord, options: { force?: boolean } = {}): Promise<void> {
    try {
      const prior = (await this.#db.collection(FEED).get(p.id)) as FeedEntry | null;
      const ok = eligible(p);
      if (!ok && !prior?.exported) return;
      const key = exportKey(p);
      // Unchanged export: no new sequence (a backfill pass is then a no-op too).
      if (prior && prior.key === key) return;
      void options;
      const at = this.#now().toISOString();
      const entry: FeedEntry = { id: p.id, seq: `${at}~${p.id}`, exported: !!prior?.exported || ok, key };
      await this.#db.collection(FEED).insert(entry as never, p.id);
    } catch (e) {
      // Never lose a change silently: mark the feed for a full re-sequence on the next read.
      const n = await this.network().catch(() => null);
      if (n) await this.#db.collection(NETWORK).insert({ ...n, dirty: true } as never, SELF).catch(() => undefined);
      void e;
    }
  }

  async info(): Promise<NetworkInfo> {
    const n = await this.#ensure();
    const exported = await all<FeedEntry>(this.#db, FEED, [{ field: "exported", eq: true }]);
    return {
      protocol: FEDERATION_PROTOCOL,
      version: FEDERATION_VERSION,
      versions: [FEDERATION_VERSION],
      network: { id: n.networkId, name: n.name, createdAt: n.createdAt },
      epoch: n.epoch,
      scope: "public",
      operations: ["info", "changes", "publication"],
      limits: { maxPageSize: this.limits.maxPageSize },
      publications: exported.length,
      note: "Read-only discovery. Records describe this network's public publications and its own checks; a receiver must verify independently. Nothing here grants access to any capability.",
    };
  }

  /** One page of changes after `cursor` (from the start without one), oldest first. */
  async changes(input: { cursor?: string; limit?: number } = {}): Promise<FeedPage> {
    const n = await this.#ensure();
    const limit = Math.max(1, Math.min(Number.isInteger(input.limit) ? input.limit! : this.limits.pageSize, this.limits.maxPageSize));
    let after = "";
    if (input.cursor) {
      const c = decodeCursor(input.cursor);
      if (c.e !== n.epoch) throw new FederationError("federation.CURSOR_EXPIRED", "the feed was reset since this cursor was issued; read it again from the start");
      after = c.s;
    }
    const horizon = new Date(this.#now().getTime() - this.limits.settleMs).toISOString() + "~￿";
    const page = (await this.#db.query({
      collection: FEED,
      where: [
        { field: "seq", gt: after },
        { field: "seq", lte: horizon },
      ],
      orderBy: [{ field: "seq", direction: "asc" }],
      limit: limit + 1,
    } as never)) as unknown as { records: FeedEntry[] };
    const entries = page.records.filter((e) => e.exported).slice(0, limit + 1);
    const hasMore = entries.length > limit;
    const records: FederationRecord[] = [];
    let last = after;
    for (const e of entries.slice(0, limit)) {
      const r = await this.#record(e.id, e.seq, n);
      if (r) records.push(r);
      last = e.seq;
    }
    return { protocol: FEDERATION_PROTOCOL, version: FEDERATION_VERSION, network: { id: n.networkId, name: n.name }, epoch: n.epoch, records, cursor: encodeCursor(n.epoch, last), hasMore, servedAt: this.#now().toISOString() };
  }

  /** One exported publication. Anything never exported is not found, exactly like an unknown id. */
  async publication(id: string): Promise<FederationRecord> {
    const n = await this.#ensure();
    if (typeof id !== "string" || !/^pbl_[a-f0-9]{24}$/.test(id)) throw new FederationError("NOT_FOUND", "publication not found");
    const e = (await this.#db.collection(FEED).get(id)) as FeedEntry | null;
    const r = e?.exported ? await this.#record(id, e.seq, n) : null;
    if (!r) throw new FederationError("NOT_FOUND", "publication not found");
    return r;
  }

  async #record(id: string, sequence: string, n: NetworkRecord): Promise<FederationRecord | null> {
    const p = strip<PublicationRecord>((await this.#db.collection("publications").get(id)) ?? null);
    const network = { id: n.networkId, name: n.name };
    const tombstone = (): FederationRecord => {
      const body = { kind: "publication" as const, id, lifecycle: "withdrawn" as const, network, updatedAt: p?.updatedAt ?? sequence.split("~")[0]! };
      return { ...body, sequence, revision: `sha256:${sha(json(body))}` };
    };
    if (!p || !eligible(p)) return tombstone();
    let view;
    try {
      view = await this.#ledger.describe(p.resourceId!, PUBLIC);
    } catch {
      return tombstone();
    }
    const claims = (display: Record<string, unknown>) => {
      const out: Record<string, unknown> = {};
      let total = 0;
      for (const [k, v] of Object.entries(display).sort(([a], [b]) => a.localeCompare(b))) {
        if (NOT_EXPORTED.test(k) || Object.keys(out).length >= this.limits.maxClaims) continue;
        const size = json(v ?? null).length;
        if (size > this.limits.maxClaimBytes || total + size > this.limits.maxRecordBytes / 2) continue;
        out[k] = v;
        total += size;
      }
      return out;
    };
    const capabilities: NonNullable<FederationRecord["capabilities"]> = [];
    const capIds = [...new Set(view.relationships.outgoing.filter((r) => r.kind === "exposes" || r.kind === "implements").map((r) => r.to))].slice(0, this.limits.maxCapabilities);
    let capBytes = 0;
    for (const cid of capIds) {
      const c = await this.#ledger.describe(cid, PUBLIC).catch(() => null);
      if (!c || c.resource.id !== cid) continue;
      const entry = { id: c.resource.id, type: c.resource.type, status: c.resource.status, claims: claims(c.display) };
      capBytes += json(entry).length;
      if (capBytes > this.limits.maxRecordBytes / 2) break;
      capabilities.push(entry);
    }
    const publisher = await this.#ledger.getPublisher(p.publisherId, PUBLIC).catch(() => null);
    const o = p.ownership;
    const ownership = o && o.publisherId === p.publisherId ? { status: o.status === "verified" && (!o.expiresAt || o.expiresAt > this.#now().toISOString()) ? "verified" : o.status === "verified" ? "expired" : o.status, method: o.method, checkedAt: o.checkedAt, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}) } : { status: "none" };
    const checks = await this.#ledger.verifications(view.resource.id, PUBLIC, { dimension: "protocol" }).catch(() => []);
    const latest = checks.filter((v) => !v.target?.endsWith("declared-consistency")).at(-1);
    const lifecycle: RemoteLifecycle = p.state === "published" ? "active" : p.state === "retired" ? "retired" : "suspended";
    const body = {
      kind: "publication" as const,
      id,
      lifecycle,
      network,
      publisher: { id: p.publisherId, name: String(publisher?.name ?? p.publisherId).slice(0, 200), kind: String((publisher as { kind?: string } | null)?.kind ?? "individual"), ownership },
      resource: { id: view.resource.id, type: view.resource.type, protocol: p.protocol, canonicalUrl: p.canonicalUrl, origin: p.origin, status: view.resource.status, claims: claims(view.display) },
      capabilities,
      verification: {
        ...(latest ? { protocol: { outcome: latest.outcome, checkedAt: latest.checkedAt, ...(latest.contract?.fingerprint ? { fingerprint: latest.contract.fingerprint } : {}), ...(latest.failure ? { failure: latest.failure.category } : {}) } } : {}),
        availability: view.evidence.availability,
        labels: view.evidence.labels,
      },
      updatedAt: p.updatedAt,
      ...(p.publishedAt ? { publishedAt: p.publishedAt } : {}),
      ...(p.withdrawnAt ? { withdrawnAt: p.withdrawnAt } : {}),
    };
    return { ...body, sequence, revision: `sha256:${sha(json({ ...body, updatedAt: undefined }))}` };
  }
}

// ==================================================================== import side

export interface PeerPolicy {
  /** New remote publications: not imported, held for operator review, or imported at once. */
  newPublications: "ignore" | "review" | "automatic";
  /** Changes to imported publications: held for review or applied at once. Lifecycle (retire/withdraw) always applies. */
  updates: "review" | "automatic";
  /** Imports appear in local search results. */
  visible: boolean;
  /** Imports appear in search results only after this installation verified them itself. */
  requireLocalVerification: boolean;
}

/** Least permissive: nothing is imported or shown until an operator says so. */
export const DEFAULT_PEER_POLICY: PeerPolicy = { newPublications: "review", updates: "review", visible: false, requireLocalVerification: true };

export type PeerState = "new" | "ok" | "unavailable" | "unauthorized" | "incompatible" | "identity-mismatch" | "no-credential" | "invalid-response" | "disabled" | "removed";

export interface PeerRecord {
  id: string;
  name: string;
  /** Pinned at registration; a peer answering with another identity is refused. */
  networkId: string;
  networkName?: string;
  baseUrl: string;
  /** Name of the environment variable holding this installation's key for the peer. The secret is never stored here. */
  credentialEnv?: string;
  enabled: boolean;
  policy: PeerPolicy;
  intervalMs: number;
  status: { state: PeerState; detail?: string; lastAttemptAt?: string; lastSuccessAt?: string; consecutiveFailures: number; protocolVersion?: number; epoch?: string };
  cursor?: string;
  dueAt?: string;
  lease?: { owner: string; until: string };
  addedAt: string;
  addedBy: string;
  updatedAt: string;
  removedAt?: string;
  removedBy?: string;
  history: { at: string; by: string; action: string; detail?: Record<string, unknown> }[];
}

export type ImportStatus = "applied" | "pending-review" | "ignored" | "rejected";

export interface ImportRecord {
  id: string;
  peerId: string;
  networkId: string;
  remotePublicationId: string;
  remoteResourceId?: string;
  status: ImportStatus;
  /** The record currently in the ledger, and one waiting for review. */
  applied?: FederationRecord;
  pending?: FederationRecord;
  resourceId?: string;
  capabilityResources?: Record<string, string>;
  lifecycle?: RemoteLifecycle;
  /** Withheld here by an operator (peer removed, or rejected): a peer cannot bring it back. */
  localHold?: { at: string; by: string; reason: string };
  rejection?: { at: string; reason: string };
  firstSeenAt: string;
  lastSeenAt: string;
  appliedAt?: string;
  history: { at: string; revision?: string; action: string; detail?: string }[];
}

export interface SyncRecord {
  id: string;
  peerId: string;
  trigger: "schedule" | "operator";
  startedAt: string;
  finishedAt?: string;
  outcome: "ok" | "partial" | "failed" | "skipped";
  pages: number;
  counts: { received: number; applied: number; unchanged: number; held: number; ignored: number; rejected: number; lifecycle: number };
  cursorReset?: string;
  /** Stopped at the page bound with more pages to read; the peer is due again at once. */
  more?: boolean;
  error?: { state: PeerState; detail: string };
}

export interface FederationServiceOptions {
  ledger: ResourceLedger;
  retriever: Retriever;
  verifier?: VerificationService;
  now?: () => Date;
  limits?: Partial<FederationLimits>;
  /** Reads a credential by environment variable name. Default: process.env. */
  env?: (name: string) => string | undefined;
  /** This installation's own network id, so it can refuse to register itself as a peer. */
  selfNetworkId?: () => Promise<string>;
}

const PEER_ID = /^per_[a-f0-9]{16}$/;
const NETWORK_ID = /^net_[A-Za-z0-9_-]{1,64}$/;
const REMOTE_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,99}$/;

function backoff(limits: FederationLimits, failures: number): number {
  return Math.min(limits.maxBackoffMs, limits.minBackoffMs * 2 ** Math.min(Math.max(failures - 1, 0), 12));
}

/** Validate one record received from a peer. Returns a reason when it must be rejected. */
export function checkRecord(r: unknown, networkId: string, limits: FederationLimits = DEFAULT_FEDERATION_LIMITS): string | null {
  if (!isObj(r)) return "not an object";
  if (r["kind"] !== "publication") return "unknown record kind";
  if (typeof r["id"] !== "string" || !REMOTE_ID.test(r["id"])) return "invalid publication id";
  if (typeof r["revision"] !== "string" || !/^sha256:[a-f0-9]{64}$/.test(r["revision"])) return "invalid revision";
  if (typeof r["sequence"] !== "string" || r["sequence"].length > 200) return "invalid sequence";
  if (!["active", "retired", "suspended", "withdrawn"].includes(r["lifecycle"] as string)) return "invalid lifecycle";
  const net = r["network"];
  if (!isObj(net) || net["id"] !== networkId) return "the record names another network than the peer's pinned identity";
  if (json(r).length > limits.maxRecordBytes) return "record too large";
  if (r["lifecycle"] === "withdrawn") return null;
  const res = r["resource"];
  if (!isObj(res)) return "missing resource";
  if (typeof res["id"] !== "string" || !REMOTE_ID.test(res["id"])) return "invalid resource id";
  if (!RESOURCE_TYPES.includes(res["type"] as ResourceType) || res["type"] === "capability") return "invalid resource type";
  if (typeof res["protocol"] !== "string" || !/^[a-z0-9-]{1,30}$/.test(res["protocol"])) return "invalid protocol";
  try {
    const u = new URL(String(res["canonicalUrl"]));
    if (u.protocol !== "https:" && u.protocol !== "http:") return "canonical URL is not http(s)";
    if (u.username || u.password) return "canonical URL carries credentials";
    if (typeof res["origin"] !== "string" || res["origin"] !== u.origin) return "origin does not match the canonical URL";
  } catch {
    return "invalid canonical URL";
  }
  if (!isObj(res["claims"])) return "invalid claims";
  if (Object.keys(res["claims"]).length > limits.maxClaims) return "too many claims";
  const caps = r["capabilities"];
  if (caps !== undefined) {
    if (!Array.isArray(caps) || caps.length > limits.maxCapabilities) return "invalid capabilities";
    for (const c of caps) {
      if (!isObj(c) || typeof c["id"] !== "string" || !REMOTE_ID.test(c["id"]) || !RESOURCE_TYPES.includes(c["type"] as ResourceType) || !isObj(c["claims"])) return "invalid capability";
      if (Object.keys(c["claims"]).length > limits.maxClaims) return "too many capability claims";
    }
  }
  const pub = r["publisher"];
  if (pub !== undefined && (!isObj(pub) || typeof pub["id"] !== "string" || pub["id"].length > 200)) return "invalid publisher";
  return null;
}

export class FederationService {
  readonly #ledger: ResourceLedger;
  readonly #retriever: Retriever;
  readonly #verifier: VerificationService | undefined;
  readonly #now: () => Date;
  readonly #env: (name: string) => string | undefined;
  readonly #self: (() => Promise<string>) | undefined;
  readonly #owner = `fed-${process.pid}-${randomBytes(4).toString("hex")}`;
  readonly #watermark: DueWatermark;
  readonly limits: FederationLimits;

  constructor(options: FederationServiceOptions) {
    this.#ledger = options.ledger;
    this.#retriever = options.retriever;
    this.#verifier = options.verifier;
    this.#now = options.now ?? (() => new Date());
    this.#env = options.env ?? ((n) => process.env[n]);
    this.#self = options.selfNetworkId;
    this.limits = { ...DEFAULT_FEDERATION_LIMITS, ...options.limits };
    this.#watermark = new DueWatermark(this.#ledger, "federation-sync", this.#now);
    ensureIndexes(this.#ledger.db, [
      [PEERS, "enabled"],
      [IMPORTS, "peerId"],
      [IMPORTS, "resourceId"],
      [SYNCS, "peerId"],
    ]);
  }

  get #db() {
    return this.#ledger.db;
  }

  // ------------------------------------------------------------------ peer configuration (operator)

  async addPeer(input: { name: string; baseUrl: string; networkId: string; credentialEnv?: string; policy?: Partial<PeerPolicy>; intervalMinutes?: number }, by: string): Promise<PeerRecord> {
    const name = String(input.name ?? "").trim().slice(0, 100);
    if (!name) throw new FederationError("INVALID_INPUT", "a peer needs a name");
    if (typeof input.networkId !== "string" || !NETWORK_ID.test(input.networkId)) throw new FederationError("INVALID_INPUT", "networkId must be the peer's network id (net_…), obtained from its operator; a URL is not an identity");
    let base: URL;
    try {
      base = new URL(String(input.baseUrl));
    } catch {
      throw new FederationError("INVALID_INPUT", "baseUrl must be an absolute URL");
    }
    if ((base.protocol !== "https:" && base.protocol !== "http:") || base.username || base.password || base.search || base.hash) throw new FederationError("INVALID_INPUT", "baseUrl must be an http(s) URL without credentials, query or fragment");
    if (input.credentialEnv !== undefined && !ENV_NAME.test(input.credentialEnv)) throw new FederationError("INVALID_INPUT", "credentialEnv must name an environment variable (A-Z, 0-9, _); the key itself is never stored");
    if (this.#self && input.networkId === (await this.#self())) throw new FederationError("INVALID_INPUT", "that is this installation's own network id");
    const peers = await all<PeerRecord>(this.#db, PEERS);
    if (peers.length >= this.limits.maxPeers) throw new FederationError("INVALID_INPUT", `at most ${this.limits.maxPeers} peers`);
    const clash = peers.find((p) => p.networkId === input.networkId);
    if (clash) throw new FederationError("CONFLICT", `network ${input.networkId} is already registered as peer ${clash.id}${clash.removedAt ? " (removed; its provenance is kept)" : ""}`, { peerId: clash.id });
    const at = this.#now().toISOString();
    const id = `per_${sha(`${input.networkId}`).slice(0, 16)}`;
    const policy = this.#policy({ ...DEFAULT_PEER_POLICY, ...(input.policy ?? {}) });
    const peer: PeerRecord = {
      id,
      name,
      networkId: input.networkId,
      baseUrl: base.toString().replace(/\/+$/, ""),
      ...(input.credentialEnv ? { credentialEnv: input.credentialEnv } : {}),
      enabled: false,
      policy,
      intervalMs: Math.max(1, Math.min(Number(input.intervalMinutes ?? this.limits.syncIntervalMs / 60_000), 7 * 24 * 60)) * 60_000,
      status: { state: "new", consecutiveFailures: 0 },
      addedAt: at,
      addedBy: by,
      updatedAt: at,
      history: [{ at, by, action: "added", detail: { baseUrl: base.toString(), networkId: input.networkId, policy } }],
    };
    await this.#db.collection(PEERS).insert(peer as never, id, { requireAbsent: true } as never);
    return peer;
  }

  #policy(p: PeerPolicy): PeerPolicy {
    if (!["ignore", "review", "automatic"].includes(p.newPublications)) throw new FederationError("INVALID_INPUT", "newPublications must be ignore, review or automatic");
    if (!["review", "automatic"].includes(p.updates)) throw new FederationError("INVALID_INPUT", "updates must be review or automatic");
    return { newPublications: p.newPublications, updates: p.updates, visible: p.visible === true, requireLocalVerification: p.requireLocalVerification !== false };
  }

  async listPeers(): Promise<PeerRecord[]> {
    return (await all<PeerRecord>(this.#db, PEERS)).map((p) => strip<PeerRecord>(p)).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  }

  async getPeer(id: string): Promise<PeerRecord> {
    return strip(await this.#load(id));
  }

  async #load(id: string): Promise<PeerRecord & { __version: number }> {
    const p = typeof id === "string" && PEER_ID.test(id) ? ((await this.#db.collection(PEERS).get(id)) as (PeerRecord & { __version: number }) | null) : null;
    if (!p) throw new FederationError("NOT_FOUND", "peer not found");
    return p;
  }

  /** Write a peer if unchanged since read. */
  async #save(prior: PeerRecord & { __version?: number }, changes: Partial<PeerRecord>, event?: { by: string; action: string; detail?: Record<string, unknown> }): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    const next = JSON.parse(json({ ...strip<PeerRecord>(prior), ...changes, updatedAt: at })) as PeerRecord;
    if (event) next.history = [...(next.history ?? []), { at, ...event }].slice(-100);
    next.dueAt = next.enabled && !next.removedAt ? (next.dueAt ?? at) : (undefined as never);
    if (!next.dueAt) delete next.dueAt;
    try {
      await this.#db.transaction(async (tx) => {
        tx.collection(PEERS).set(prior.id, next as never, { ifVersion: prior.__version } as never);
      });
    } catch (e) {
      if (isPrecondition(e)) throw new FederationError("CONFLICT", "the peer changed while this request ran; retry");
      throw e;
    }
    if (next.dueAt) await this.#watermark.lower(next.dueAt);
    return next;
  }

  async setEnabled(id: string, enabled: boolean, by: string): Promise<PeerRecord> {
    const p = await this.#load(id);
    if (p.removedAt) throw new FederationError("INVALID_INPUT", "the peer was removed");
    if (p.enabled === enabled) return strip(p);
    return this.#save(p, { enabled, status: { ...p.status, state: enabled ? (p.status.state === "disabled" ? "new" : p.status.state) : "disabled" }, ...(enabled ? { dueAt: this.#now().toISOString() } : {}) }, { by, action: enabled ? "enabled" : "disabled" });
  }

  async updatePeer(id: string, input: { policy?: Partial<PeerPolicy>; baseUrl?: string; credentialEnv?: string | null; intervalMinutes?: number; name?: string }, by: string): Promise<PeerRecord> {
    const p = await this.#load(id);
    if (p.removedAt) throw new FederationError("INVALID_INPUT", "the peer was removed");
    const changes: Partial<PeerRecord> = {};
    if (input.policy) changes.policy = this.#policy({ ...p.policy, ...input.policy });
    if (input.name !== undefined) changes.name = String(input.name).trim().slice(0, 100) || p.name;
    if (input.intervalMinutes !== undefined) changes.intervalMs = Math.max(1, Math.min(Number(input.intervalMinutes), 7 * 24 * 60)) * 60_000;
    if (input.credentialEnv !== undefined) {
      if (input.credentialEnv !== null && !ENV_NAME.test(input.credentialEnv)) throw new FederationError("INVALID_INPUT", "credentialEnv must name an environment variable");
      changes.credentialEnv = input.credentialEnv ?? (undefined as never);
    }
    if (input.baseUrl !== undefined) {
      // The URL may move; the identity may not. The next sync checks the network id it answers with.
      const u = new URL(String(input.baseUrl));
      if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search || u.hash) throw new FederationError("INVALID_INPUT", "baseUrl must be an http(s) URL without credentials, query or fragment");
      changes.baseUrl = u.toString().replace(/\/+$/, "");
    }
    const detail = { ...(changes.policy ? { policy: changes.policy } : {}), ...(changes.baseUrl ? { baseUrl: changes.baseUrl } : {}), ...(input.credentialEnv !== undefined ? { credentialEnv: input.credentialEnv } : {}), ...(changes.intervalMs ? { intervalMs: changes.intervalMs } : {}) };
    return this.#save(p, changes, { by, action: "updated", detail });
  }

  /**
   * Stop federating with a peer. Its configuration, history, sync records and import provenance
   * are kept; its imports are withheld (suspended) here so they stop appearing in search.
   */
  async removePeer(id: string, by: string, reason = "peer removed by the operator"): Promise<{ peer: PeerRecord; withheld: number }> {
    const p = await this.#load(id);
    if (p.removedAt) return { peer: strip(p), withheld: 0 };
    const at = this.#now().toISOString();
    const peer = await this.#save(p, { enabled: false, removedAt: at, removedBy: by, status: { ...p.status, state: "removed" }, lease: undefined as never, dueAt: undefined as never }, { by, action: "removed", detail: { reason } });
    let withheld = 0;
    for (const imp of await all<ImportRecord & { __version: number }>(this.#db, IMPORTS, [{ field: "peerId", eq: id }])) {
      for (const rid of [imp.resourceId, ...Object.values(imp.capabilityResources ?? {})].filter((x): x is string => !!x)) {
        if (await this.#ledger.suspend(rid, PUBLIC, by, reason).then(() => true, () => false)) withheld++;
      }
      await this.#saveImport(imp, { localHold: { at, by, reason } }, { action: "withheld", detail: reason });
    }
    return { peer, withheld };
  }

  // ------------------------------------------------------------------ imports (operator review)

  async imports(filter: { peerId?: string; status?: ImportStatus; limit?: number } = {}): Promise<ImportRecord[]> {
    const where = filter.peerId ? [{ field: "peerId", eq: filter.peerId }] : [];
    const rows = (await all<ImportRecord>(this.#db, IMPORTS, where)).map((r) => strip<ImportRecord>(r));
    return rows.filter((r) => !filter.status || r.status === filter.status).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, Math.min(filter.limit ?? 200, 1000));
  }

  async getImport(id: string): Promise<ImportRecord> {
    const r = typeof id === "string" && /^imp_[a-f0-9]{24}$/.test(id) ? await this.#db.collection(IMPORTS).get(id) : null;
    if (!r) throw new FederationError("NOT_FOUND", "import not found");
    return strip(r);
  }

  /** The import a local resource came from, if it came from a peer. */
  async importOf(resourceId: string): Promise<ImportRecord | null> {
    const rows = await all<ImportRecord>(this.#db, IMPORTS, [{ field: "resourceId", eq: resourceId }], 10);
    return rows[0] ? strip(rows[0]) : null;
  }

  /** Operator decision on a held record: apply it, or reject it (it stays recorded, not imported). */
  async review(id: string, decision: "approve" | "reject", by: string, reason?: string): Promise<ImportRecord> {
    const imp = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
    if (!imp) throw new FederationError("NOT_FOUND", "import not found");
    const peer = await this.#load(imp.peerId);
    if (peer.removedAt) throw new FederationError("INVALID_INPUT", "the peer was removed");
    if (decision === "reject") {
      return this.#saveImport(imp, { status: imp.applied ? "applied" : "rejected", pending: undefined as never, rejection: { at: this.#now().toISOString(), reason: (reason ?? "rejected by the operator").slice(0, 300) } }, { action: "review.rejected", ...(imp.pending ? { revision: imp.pending.revision } : {}), detail: `${by}: ${reason ?? ""}`.slice(0, 300) });
    }
    if (!imp.pending) throw new FederationError("INVALID_INPUT", "nothing is waiting for review");
    return this.#apply(peer, imp, imp.pending, `review by ${by}`);
  }

  async syncs(peerId: string, limit = 50): Promise<SyncRecord[]> {
    return (await all<SyncRecord>(this.#db, SYNCS, [{ field: "peerId", eq: peerId }], 2000)).map((s) => strip<SyncRecord>(s)).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, Math.min(limit, 500));
  }

  /** Per-peer policy as the index reader needs it: which peers' imports are hidden, and which need local verification. */
  async readerPolicy(): Promise<{ hidden: Set<string>; requireVerified: Set<string> }> {
    const hidden = new Set<string>();
    const requireVerified = new Set<string>();
    for (const p of await all<PeerRecord>(this.#db, PEERS)) {
      if (p.removedAt || !p.policy.visible) hidden.add(p.id);
      if (p.policy.requireLocalVerification) requireVerified.add(p.id);
    }
    return { hidden, requireVerified };
  }

  // ------------------------------------------------------------------ sync

  /** One bounded scheduler pass, on the existing worker. Reads nothing when no peer is due. */
  async tick(): Promise<{ scanned: boolean; synced: number }> {
    const now = this.#now().toISOString();
    const before = await this.#watermark.read();
    if (before && before.earliestDueAt > now) return { scanned: false, synced: 0 };
    const peers = await all<PeerRecord>(this.#db, PEERS, [{ field: "enabled", eq: true }]);
    const due = peers.filter((p) => !p.removedAt && p.dueAt && p.dueAt <= now && !(p.lease && p.lease.until > now)).sort((a, b) => a.dueAt!.localeCompare(b.dueAt!));
    let synced = 0;
    for (const p of due.slice(0, this.limits.maxPeersPerPass)) {
      const r = await this.sync(p.id, "schedule").catch(() => null);
      if (r && r.outcome !== "skipped") synced++;
    }
    const after = await all<PeerRecord>(this.#db, PEERS, [{ field: "enabled", eq: true }]);
    await this.#watermark.settle(before, after.filter((p) => !p.removedAt && p.dueAt).map((p) => (p.lease && p.lease.until > p.dueAt! ? p.lease.until : p.dueAt!)).sort()[0] ?? NEVER);
    return { scanned: true, synced };
  }

  /** Sync one peer now (bounded pages). Concurrent syncs of one peer are prevented by a lease. */
  async sync(peerId: string, trigger: SyncRecord["trigger"] = "operator"): Promise<SyncRecord> {
    const startedAt = this.#now().toISOString();
    const sync: SyncRecord = { id: `syn_${startedAt.replace(/\D/g, "")}${randomBytes(4).toString("hex")}`, peerId, trigger, startedAt, outcome: "skipped", pages: 0, counts: { received: 0, applied: 0, unchanged: 0, held: 0, ignored: 0, rejected: 0, lifecycle: 0 } };
    let peer = await this.#load(peerId);
    if (peer.removedAt || !peer.enabled) {
      sync.error = { state: peer.removedAt ? "removed" : "disabled", detail: "the peer is not enabled" };
      sync.finishedAt = startedAt;
      await this.#db.collection(SYNCS).insert(sync as never, sync.id);
      return sync;
    }
    if (peer.lease && peer.lease.until > startedAt) {
      sync.error = { state: peer.status.state, detail: "another sync of this peer is running" };
      sync.finishedAt = startedAt;
      return sync;
    }
    try {
      peer = (await this.#save(peer, { lease: { owner: this.#owner, until: new Date(Date.parse(startedAt) + this.limits.leaseMs).toISOString() } })) as PeerRecord & { __version: number };
      peer = await this.#load(peerId);
    } catch {
      sync.error = { state: peer.status.state, detail: "another sync of this peer started" };
      sync.finishedAt = this.#now().toISOString();
      return sync;
    }

    let state: PeerState = "ok";
    let detail: string | undefined;
    let cursor = peer.cursor;
    let epoch = peer.status.epoch;
    let protocolVersion = peer.status.protocolVersion;
    try {
      const authorization = await this.#authorization(peer);
      const info = await this.#get(peer, "/v1/federation", authorization);
      if (!info.ok) ({ state, detail } = info);
      else {
        const i = info.body;
        const versions = Array.isArray(i["versions"]) ? i["versions"] : [];
        const net = isObj(i["network"]) ? i["network"] : {};
        if (i["protocol"] !== FEDERATION_PROTOCOL || !versions.includes(FEDERATION_VERSION)) {
          state = "incompatible";
          detail = `the peer speaks ${String(i["protocol"]).slice(0, 60)} versions ${json(versions).slice(0, 60)}; this installation needs ${FEDERATION_PROTOCOL} ${FEDERATION_VERSION}`;
        } else if (net["id"] !== peer.networkId) {
          state = "identity-mismatch";
          detail = `the peer answered as network ${String(net["id"]).slice(0, 80)}, not the pinned ${peer.networkId}`;
        } else {
          protocolVersion = FEDERATION_VERSION;
          if (typeof i["epoch"] === "string" && epoch && i["epoch"] !== epoch && cursor) {
            sync.cursorReset = "the peer's feed epoch changed";
            cursor = undefined;
          }
          epoch = typeof i["epoch"] === "string" ? i["epoch"].slice(0, 100) : epoch;
          if (typeof net["name"] === "string") peer.networkName = net["name"].slice(0, 100);
          // Pages: the cursor advances only after every record of a page is recorded.
          for (let page = 0; page < this.limits.maxPagesPerSync; page++) {
            const q = `/v1/federation/changes?limit=${this.limits.pageSize}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
            const r = await this.#get(peer, q, authorization);
            if (!r.ok) {
              if (r.status === 410 || r.status === 400) {
                if (sync.cursorReset) {
                  state = "invalid-response";
                  detail = "the peer refused a fresh cursor";
                  break;
                }
                sync.cursorReset = r.status === 410 ? "the peer expired the cursor" : "the peer refused the cursor";
                cursor = undefined;
                await this.#saveCursor(peerId, undefined);
                continue;
              }
              ({ state, detail } = r);
              break;
            }
            const body = r.body;
            const records = body["records"];
            if (!Array.isArray(records) || records.length > this.limits.maxPageSize || typeof body["cursor"] !== "string" || body["cursor"].length > 2000 || typeof body["hasMore"] !== "boolean" || !isObj(body["network"]) || body["network"]["id"] !== peer.networkId) {
              state = "invalid-response";
              detail = "the page is malformed, oversized or names another network";
              break;
            }
            sync.pages++;
            for (const rec of records) await this.#receive(peer, rec, sync);
            const advanced = body["cursor"] !== cursor;
            cursor = body["cursor"];
            await this.#saveCursor(peerId, cursor);
            if (!body["hasMore"] || !advanced) break;
            if (page === this.limits.maxPagesPerSync - 1) sync.more = true;
          }
        }
      }
    } catch (e) {
      state = e instanceof FederationError && e.code === "INVALID_INPUT" ? "no-credential" : "unavailable";
      detail = (e as Error).message.slice(0, 300);
    }

    const finished = this.#now().toISOString();
    const failed = state !== "ok";
    sync.outcome = failed ? (sync.pages ? "partial" : "failed") : "ok";
    if (failed) sync.error = { state, detail: detail ?? state };
    sync.finishedAt = finished;
    await this.#db.collection(SYNCS).insert(sync as never, sync.id);
    // Status and schedule. An unavailable peer is not retirement: imports are left as they are.
    for (let attempt = 0; attempt < 5; attempt++) {
      const fresh = await this.#load(peerId);
      const failures = failed ? fresh.status.consecutiveFailures + 1 : 0;
      // A sync that stopped at its page bound with more to read is due again at once: the next
      // worker pass continues (each pass stays bounded) instead of waiting a full interval.
      const delay = failed ? backoff(this.limits, failures) : sync.more ? 0 : fresh.intervalMs;
      try {
        await this.#save(fresh, {
          ...(peer.networkName ? { networkName: peer.networkName } : {}),
          lease: undefined as never,
          dueAt: fresh.enabled && !fresh.removedAt ? new Date(Date.parse(finished) + delay).toISOString() : (undefined as never),
          status: {
            state,
            ...(detail ? { detail } : {}),
            lastAttemptAt: finished,
            ...(failed ? (fresh.status.lastSuccessAt ? { lastSuccessAt: fresh.status.lastSuccessAt } : {}) : { lastSuccessAt: finished }),
            consecutiveFailures: failures,
            ...(protocolVersion ? { protocolVersion } : {}),
            ...(epoch ? { epoch } : {}),
          },
        });
        break;
      } catch (e) {
        if (!(e instanceof FederationError && e.code === "CONFLICT")) throw e;
      }
    }
    return sync;
  }

  async #saveCursor(peerId: string, cursor: string | undefined): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const fresh = await this.#load(peerId);
      if (fresh.lease?.owner !== this.#owner) throw new FederationError("CONFLICT", "lost the sync lease");
      try {
        await this.#save(fresh, { cursor: cursor ?? (undefined as never) });
        return;
      } catch (e) {
        if (!(e instanceof FederationError && e.code === "CONFLICT")) throw e;
      }
    }
    throw new FederationError("CONFLICT", "could not record the cursor");
  }

  async #authorization(peer: PeerRecord): Promise<string | undefined> {
    if (!peer.credentialEnv) return undefined;
    const v = this.#env(peer.credentialEnv);
    if (!v) throw new FederationError("INVALID_INPUT", `no credential in ${peer.credentialEnv}`);
    return `Bearer ${v}`;
  }

  /** One bounded GET to the peer: same-origin redirects only, the credential never leaves the peer's origin. */
  async #get(peer: PeerRecord, path: string, authorization: string | undefined): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; state: PeerState; detail: string; status?: number }> {
    const r = await this.#retriever.retrieve({
      url: `${peer.baseUrl}${path}`,
      network: "web",
      accept: ["application/json"],
      ...(authorization ? { authorization } : {}),
      limits: { sameOriginRedirects: true, maxBytes: this.limits.maxPageBytes, totalTimeoutMs: this.limits.timeoutMs, maxRedirects: 3 },
    });
    if (!r.ok) {
      const state: PeerState = r.status === 401 || r.status === 403 ? "unauthorized" : r.category === "redirect-blocked" ? "invalid-response" : r.status && r.status < 500 && r.status !== 429 ? "invalid-response" : "unavailable";
      return { ok: false, state, detail: `${r.category}${r.status ? ` ${r.status}` : ""}: ${r.message.slice(0, 200)}`, ...(r.status ? { status: r.status } : {}) };
    }
    try {
      const body = JSON.parse(bodyText(r.body, r.charset)) as unknown;
      if (!isObj(body)) throw new Error("not an object");
      return { ok: true, body };
    } catch {
      return { ok: false, state: "invalid-response", detail: "the peer's response is not a JSON object" };
    }
  }

  #importId(peerId: string, remoteId: string): string {
    return `imp_${sha(`${peerId}\u0000${remoteId}`).slice(0, 24)}`;
  }

  async #saveImport(prior: (ImportRecord & { __version?: number }) | null, changes: Partial<ImportRecord> & { id?: string }, event?: { action: string; revision?: string; detail?: string }): Promise<ImportRecord> {
    const at = this.#now().toISOString();
    const base = prior ? strip<ImportRecord>(prior) : ({} as ImportRecord);
    const next = JSON.parse(json({ ...base, ...changes, lastSeenAt: at })) as ImportRecord;
    if (event) next.history = [...(next.history ?? []), { at, ...event }].slice(-50);
    await this.#db.transaction(async (tx) => {
      tx.collection(IMPORTS).set(next.id, next as never, (prior?.__version !== undefined ? { ifVersion: prior.__version } : { requireAbsent: true }) as never);
    });
    return next;
  }

  /** Record one received record. Idempotent by revision; never throws for bad input (it is recorded as rejected). */
  async #receive(peer: PeerRecord, raw: unknown, sync: SyncRecord): Promise<void> {
    sync.counts.received++;
    const reason = checkRecord(raw, peer.networkId, this.limits);
    const at = this.#now().toISOString();
    if (reason) {
      sync.counts.rejected++;
      const rid = isObj(raw) && typeof raw["id"] === "string" && REMOTE_ID.test(raw["id"]) ? raw["id"] : `invalid:${sha(json(raw ?? null).slice(0, 100_000)).slice(0, 16)}`;
      const id = this.#importId(peer.id, rid);
      const prior = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
      // A rejected update leaves what was applied in place.
      await this.#saveImport(prior, prior ? { rejection: { at, reason } } : { id, peerId: peer.id, networkId: peer.networkId, remotePublicationId: rid, status: "rejected", rejection: { at, reason }, firstSeenAt: at, history: [] }, { action: "rejected", detail: reason }).catch(() => undefined);
      return;
    }
    const rec = raw as FederationRecord;
    const id = this.#importId(peer.id, rec.id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const prior = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
      try {
        if (prior?.applied?.revision === rec.revision || prior?.pending?.revision === rec.revision || (prior?.status === "ignored" && prior.lifecycle === rec.lifecycle)) {
          sync.counts.unchanged++;
          return;
        }
        if (prior?.localHold) {
          await this.#saveImport(prior, { pending: rec }, { action: "held-locally", revision: rec.revision });
          sync.counts.held++;
          return;
        }
        if (prior?.remoteResourceId && rec.resource && prior.remoteResourceId !== rec.resource.id) {
          await this.#saveImport(prior, { rejection: { at, reason: "the publication now names a different resource" } }, { action: "rejected", revision: rec.revision, detail: "resource id changed" });
          sync.counts.rejected++;
          return;
        }
        const isNew = !prior?.applied;
        // Lifecycle changes to something already imported always apply: they only withdraw.
        const lifecycleOnly = !isNew && rec.lifecycle !== "active";
        const decision = lifecycleOnly ? "apply" : isNew ? (rec.lifecycle !== "active" ? "ignore" : peer.policy.newPublications === "automatic" ? "apply" : peer.policy.newPublications === "review" ? "hold" : "ignore") : peer.policy.updates === "automatic" ? "apply" : "hold";
        const fresh = prior ?? ({ id, peerId: peer.id, networkId: peer.networkId, remotePublicationId: rec.id, status: "pending-review", firstSeenAt: at, history: [] } as unknown as ImportRecord);
        if (decision === "ignore") {
          await this.#saveImport(prior, { ...(prior ? {} : fresh), status: "ignored", lifecycle: rec.lifecycle, ...(rec.resource ? { remoteResourceId: rec.resource.id } : {}) }, { action: "ignored", revision: rec.revision, detail: rec.lifecycle !== "active" ? `not imported: ${rec.lifecycle}` : "policy: newPublications=ignore" });
          sync.counts.ignored++;
        } else if (decision === "hold") {
          await this.#saveImport(prior, { ...(prior ? {} : fresh), status: prior?.applied ? "applied" : "pending-review", pending: rec, ...(rec.resource ? { remoteResourceId: rec.resource.id } : {}) }, { action: "held-for-review", revision: rec.revision });
          sync.counts.held++;
        } else {
          const before = prior?.lifecycle;
          await this.#apply(peer, prior ?? null, rec, "sync", fresh);
          if (before && before !== rec.lifecycle) sync.counts.lifecycle++;
          sync.counts.applied++;
        }
        return;
      } catch (e) {
        if (isPrecondition(e)) continue;
        sync.counts.rejected++;
        const latest = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
        if (latest) await this.#saveImport(latest, { rejection: { at, reason: `could not record: ${(e as Error).message.slice(0, 200)}` } }, { action: "error", revision: rec.revision }).catch(() => undefined);
        return;
      }
    }
  }

  /**
   * Record a remote publication in the ledger as this installation's import of it. A separate
   * resource under the peer network's authority: it cannot resolve to or attach to anything local.
   */
  async #apply(peer: PeerRecord, prior: (ImportRecord & { __version?: number }) | null, rec: FederationRecord, how: string, fresh?: ImportRecord): Promise<ImportRecord> {
    const at = this.#now().toISOString();
    const net = peer.networkId;
    const ref = (rid: string) => ({ scheme: "federation-ref" as const, value: `${net}/${rid}` });
    const authority = { networkId: net };
    const base = prior ? strip<ImportRecord>(prior) : fresh!;
    let resourceId = base.resourceId;
    const capabilityResources = { ...(base.capabilityResources ?? {}) };
    const source = { kind: "federation" as const, id: peer.id, ...FEDERATION_SOURCE, originalId: `${peer.baseUrl}/v1/federation/publications/${rec.id}` };
    const provenance = {
      networkId: net,
      networkName: rec.network.name.slice(0, 100),
      peerId: peer.id,
      peerName: peer.name,
      peerBaseUrl: peer.baseUrl,
      remotePublicationId: rec.id,
      revision: rec.revision,
      sequence: rec.sequence,
      lifecycle: rec.lifecycle,
      receivedAt: at,
    };

    if (rec.lifecycle !== "withdrawn" && rec.resource) {
      const r = rec.resource;
      const priorClaims = Object.keys(base.applied?.resource?.claims ?? {});
      const claims = Object.entries(r.claims).filter(([k]) => !NOT_EXPORTED.test(k));
      const statements: StatementInput[] = [
        ...claims.map(([predicate, value]) => ({ predicate, value })),
        { predicate: "federation.provenance", value: { ...provenance, remoteResourceId: r.id, canonicalUrl: r.canonicalUrl, origin: r.origin, protocol: r.protocol } },
        ...(rec.publisher ? [{ predicate: "federation.publisher", value: { ...rec.publisher, assertedBy: net, note: "the originating network's statement of who published this; not this installation's verification" } }] : []),
        { predicate: "federation.remoteVerification", value: { ...(rec.verification ?? { availability: "unknown", labels: [] }), assertedBy: net, note: "checks the originating network reports; never recorded here as verification" } },
      ];
      const current = (rec.capabilities ?? []).filter((c) => c.status !== "retired" && c.status !== "suspended" && c.status !== "merged");
      const obs = await this.#ledger.observe(
        {
          source,
          network: "web",
          visibility: { scope: "public" },
          resourceType: r.type as ResourceType,
          identifiers: [ref(r.id)],
          basis: "declared",
          observedAt: rec.updatedAt && !Number.isNaN(Date.parse(rec.updatedAt)) && rec.updatedAt <= at ? rec.updatedAt : at,
          retrievedAt: at,
          statements,
          retracts: priorClaims.filter((k) => !(k in r.claims)),
          relationships: current.map((c) => ({ kind: "exposes" as const, target: { type: c.type as ResourceType, identifiers: [ref(c.id)] } })),
          idempotencyKey: `federation:${peer.id}:${rec.id}:${rec.revision}`,
          protocol: { name: r.protocol },
        },
        { authority },
      );
      resourceId = obs.resourceId ?? resourceId;
      for (const c of rec.capabilities ?? []) {
        const priorCapClaims = Object.keys(base.applied?.capabilities?.find((x) => x.id === c.id)?.claims ?? {});
        const o = await this.#ledger.observe(
          {
            source,
            network: "web",
            visibility: { scope: "public" },
            resourceType: c.type as ResourceType,
            identifiers: [ref(c.id)],
            basis: "declared",
            observedAt: at,
            statements: [...Object.entries(c.claims).filter(([k]) => !NOT_EXPORTED.test(k)).map(([predicate, value]) => ({ predicate, value })), { predicate: "federation.provenance", value: { ...provenance, remoteResourceId: c.id, remoteProvider: r.id } }, ...(rec.publisher ? [{ predicate: "federation.publisher", value: { ...rec.publisher, assertedBy: net, note: "the originating network's statement of who published this; not this installation's verification" } }] : [])],
            retracts: priorCapClaims.filter((k) => !(k in c.claims)),
            idempotencyKey: `federation:${peer.id}:${rec.id}:${rec.revision}:${c.id}`,
          },
          { authority },
        );
        if (o.resourceId) capabilityResources[c.id] = o.resourceId;
      }
      // Capability lifecycle follows the remote record: dropped or retired there, retired here.
      const listed = new Set(current.map((c) => c.id));
      for (const [remoteId, localId] of Object.entries(capabilityResources)) {
        if (base.localHold) break;
        if (listed.has(remoteId)) await this.#ledger.reactivate(localId, PUBLIC, `federation:${peer.id}`, "listed again by the originating network").catch(() => undefined);
        else await this.#ledger.retire(localId, PUBLIC, `federation:${peer.id}`, "no longer listed by the originating network").catch(() => undefined);
      }
    }

    // Resource lifecycle. A peer can only change what it imported, and never what an operator here withheld.
    const actor = `federation:${peer.id}`;
    if (resourceId && !base.localHold) {
      const why = { retired: "retired by its publisher at the originating network", suspended: "suspended at the originating network", withdrawn: "withdrawn from the originating network's public feed" } as const;
      if (rec.lifecycle === "active") await this.#ledger.reactivate(resourceId, PUBLIC, actor, "active at the originating network").catch(() => undefined);
      else if (rec.lifecycle === "suspended") await this.#ledger.suspend(resourceId, PUBLIC, actor, why.suspended).catch(() => undefined);
      else await this.#ledger.retire(resourceId, PUBLIC, actor, why[rec.lifecycle]).catch(() => undefined);
      if (rec.lifecycle !== "active") for (const localId of Object.values(capabilityResources)) await this.#ledger.retire(localId, PUBLIC, actor, why[rec.lifecycle]).catch(() => undefined);
    }

    const keep: FederationRecord | undefined = rec.lifecycle === "withdrawn" ? (base.applied ? { ...base.applied, lifecycle: "withdrawn", revision: rec.revision, sequence: rec.sequence } : undefined) : rec;
    const saved = await this.#saveImport(
      prior,
      {
        ...(prior ? {} : base),
        status: "applied",
        ...(keep ? { applied: keep } : {}),
        pending: undefined as never,
        rejection: undefined as never,
        lifecycle: rec.lifecycle,
        ...(rec.resource ? { remoteResourceId: rec.resource.id } : {}),
        ...(resourceId ? { resourceId } : {}),
        capabilityResources,
        appliedAt: at,
      },
      { action: base.applied ? (base.applied.lifecycle !== rec.lifecycle ? `lifecycle:${rec.lifecycle}` : "updated") : "imported", revision: rec.revision, detail: how },
    );

    // This installation checks the canonical URL itself. A new revision asks for a fresh check.
    if (this.#verifier && resourceId && rec.lifecycle === "active") {
      const changed = !!base.applied && base.applied.revision !== rec.revision;
      try {
        if (changed) await this.#verifier.request(resourceId, PUBLIC, { requestedBy: actor, reason: "the originating network published a new revision" });
        else await this.#verifier.enroll(resourceId, PUBLIC, { by: actor });
      } catch {
        /* rate-limited or not checkable: the schedule decides */
      }
    }
    return saved;
  }
}

