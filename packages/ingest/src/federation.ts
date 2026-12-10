import { createHash, randomBytes } from "node:crypto";
import { RESOURCE_TYPES, type ResourceLedger, type ResourceType, type StatementInput, type Viewer } from "@appport/search-core";
import { bodyText, type Retriever } from "@appport/search-retrieval";
import { DueWatermark, NEVER } from "./due.js";
import type { PublicationRecord } from "./publications.js";
import type { VerificationService } from "./verification.js";
import {
  KeyCustodyError,
  MemoryKeyCustody,
  SIGNATURE_ALGORITHMS,
  SignatureError,
  checkIdentityDocument,
  fingerprintOf,
  generateSigningKey,
  linkKey,
  publicKeyOf,
  recordProof,
  signIdentity,
  signRecord,
  signedDigest,
  verifyLink,
  verifyRecord,
  type IdentityDocument,
  type IdentityKey,
  type KeyCustody,
  type RecordProof,
} from "./identity.js";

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
/** The newest version this installation speaks: 2 = signed records and a signed identity document. */
export const FEDERATION_VERSION = 2;
/** Versions served and read, newest first. Version 1 (unsigned) is read only under an explicit legacy policy. */
export const FEDERATION_VERSIONS = [2, 1] as const;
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

export type FederationErrorCode = "INVALID_INPUT" | "NOT_FOUND" | "CONFLICT" | "FORBIDDEN" | "federation.CURSOR_EXPIRED" | "federation.INVALID_CURSOR" | "federation.SIGNING_KEY_MISSING" | "federation.KEY_MISMATCH" | "federation.KEY_CUSTODY_FOREIGN" | "federation.KEY_CUSTODY_UNAVAILABLE";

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
  /** Largest page response read from a peer. Retrieval's own ceiling (2 MiB) caps it. */
  maxPageBytes: number;
  /**
   * Serving side: a page stops before its signed records exceed this many bytes (at least one
   * record is always served). With records of at most maxRecordBytes, every page stays well under
   * a receiver's maxPageBytes, so large records can never wedge a peer's sync on one page.
   */
  servePageBytes: number;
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
  maxPageBytes: 2 * 1024 * 1024,
  servePageBytes: 1024 * 1024,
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
  /** Version 2: the originating network's signature over the record (see identity.ts). */
  proof?: RecordProof;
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
  /** Version 2: this network's signed identity document (public keys only). */
  identity?: IdentityDocument;
  signing?: { algorithms: string[]; state: "available" | "unavailable"; detail?: string };
}

interface NetworkRecord {
  id: typeof SELF;
  networkId: string;
  name: string;
  epoch: string;
  createdAt: string;
  /** The signed identity document: public keys and their history. The private keys are in key custody, never here. */
  identity?: IdentityDocument;
  /** Operator key operations, append-only (bounded). */
  keyEvents?: { at: string; by: string; action: string; kid?: string; detail?: string }[];
  backfilledAt?: string;
  /** A feed write failed: the next read re-sequences every exported publication. */
  dirty?: boolean;
  /** When the feed was last marked dirty, so a backfill that started earlier keeps the mark. */
  dirtyAt?: string;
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
  readonly #custody: KeyCustody;
  #ready: Promise<NetworkRecord> | null = null;
  #identityReady: Promise<IdentityDocument> | null = null;
  #claimed: Promise<void> | null = null;

  constructor(options: { ledger: ResourceLedger; now?: () => Date; limits?: Partial<FederationLimits>; networkName?: string; custody?: KeyCustody }) {
    this.#ledger = options.ledger;
    this.#custody = options.custody ?? new MemoryKeyCustody();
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
        const name = this.#name;
        const renamed = await this.#updateNetwork((n) => (n.name === name ? null : { ...n, name })).catch(() => null);
        return renamed ?? { ...strip<NetworkRecord>(existing), name };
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

  // ------------------------------------------------------------------ signing identity (Slice 10)

  /**
   * This network's signed identity document, created with its first key on first use. Order of
   * writes: the private key reaches custody first, then the document that names it, so a crash
   * never leaves a document naming a key nobody holds (an unreferenced key is ignored).
   */
  async identity(): Promise<IdentityDocument> {
    const n = await this.network();
    if (n.identity) return n.identity;
    this.#identityReady ??= (async () => {
      const custody = await this.#custodyReady();
      const k = generateSigningKey();
      await this.#custodyCall(() => custody.put(k.kid, k.privateKey));
      const at = this.#now().toISOString();
      const key: IdentityKey = { kid: k.kid, alg: "Ed25519", publicKey: k.publicKey, fingerprint: k.fingerprint, status: "active", activatedAt: at };
      const doc = signIdentity({ type: "appport-search-network-identity", v: 1, networkId: n.networkId, name: n.name, seq: 1, issuedAt: at, algorithms: [...SIGNATURE_ALGORITHMS], currentKid: k.kid, keys: [key] }, { kid: k.kid, privateKey: k.privateKey });
      const won = await this.#writeIdentity(null, doc, { at, by: "system", action: "key.created", kid: k.kid, detail: `first signing key ${k.fingerprint}` });
      if (won) return won;
      // Another process created the identity first: the database's document is authoritative.
      // This key was never published; it must not linger in custody.
      await custody.remove(k.kid).catch(() => undefined);
      return (await this.network()).identity!;
    })().finally(() => {
      this.#identityReady = null;
    });
    return this.#identityReady;
  }

  /** Write a new identity document if the stored one is still `prior` (null: none yet). Returns null when another writer won. */
  async #writeIdentity(prior: IdentityDocument | null, doc: IdentityDocument, event: NonNullable<NetworkRecord["keyEvents"]>[number]): Promise<IdentityDocument | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = (await this.#db.collection(NETWORK).get(SELF)) as (NetworkRecord & { __version: number }) | null;
      if (!raw) await this.network();
      const cur = raw ?? ((await this.#db.collection(NETWORK).get(SELF)) as NetworkRecord & { __version: number });
      if ((cur.identity?.seq ?? 0) !== (prior?.seq ?? 0)) return null;
      const next = { ...strip<NetworkRecord>(cur), identity: doc, keyEvents: [...(cur.keyEvents ?? []), event].slice(-200) };
      try {
        await this.#db.transaction(async (tx) => {
          tx.collection(NETWORK).set(SELF, next as never, { ifVersion: cur.__version } as never);
        });
        return doc;
      } catch (e) {
        if (!isPrecondition(e)) throw e;
      }
    }
    throw new FederationError("CONFLICT", "the identity changed while this operation ran; retry");
  }

  /**
   * Key custody, bound to this database's network. The network id lives in the database (one
   * insert-if-absent record), so every process sharing the database agrees on it; custody that
   * belongs to another network is refused, never used or overwritten.
   */
  async #custodyReady(): Promise<KeyCustody> {
    const n = await this.network();
    this.#claimed ??= this.#custodyCall(() => this.#custody.claim(n.networkId)).catch((e) => {
      this.#claimed = null;
      throw e;
    });
    await this.#claimed;
    return this.#custody;
  }

  async #custodyCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof KeyCustodyError) throw new FederationError(e.problem === "foreign" ? "federation.KEY_CUSTODY_FOREIGN" : "federation.KEY_CUSTODY_UNAVAILABLE", `${e.message}. Signed federation is unavailable until this is fixed.`);
      throw e;
    }
  }

  /** The current signing key from custody, checked against the document. Never generates one. */
  async #signer(): Promise<{ kid: string; privateKey: import("node:crypto").KeyObject; doc: IdentityDocument }> {
    const doc = await this.identity();
    const custody = await this.#custodyReady();
    const privateKey = await this.#custodyCall(() => custody.get(doc.currentKid));
    const current = doc.keys.find((k) => k.kid === doc.currentKid)!;
    if (!privateKey) {
      throw new FederationError("federation.SIGNING_KEY_MISSING", `this installation's signing key ${doc.currentKid} is not in key custody (${custody.kind}: ${custody.location}); signed federation is unavailable. If another process or host signs for this network, point APPPORT_SEARCH_FEDERATION_KEY_FILE at the same key file. Otherwise restore the key file from backup. Only if the key is truly lost, run \`federation key recover\` (every peer must then approve the new key).`);
    }
    if (publicKeyOf(privateKey) !== current.publicKey) {
      throw new FederationError("federation.KEY_MISMATCH", `key custody (${custody.location}) holds a different key under ${doc.currentKid} than this network's identity document names; it is refused. Restore the matching key file from backup. Nothing was signed.`);
    }
    return { kid: doc.currentKid, privateKey, doc };
  }

  /**
   * Whether this process can sign for its network, without creating anything. "not-created": no
   * identity yet (created on first federation use). Anything but available/not-created means
   * signed federation is stopped here; readiness reports it and \`start\` refuses to run with a
   * foreign, mismatched or unusable key file.
   */
  async signingState(): Promise<{ state: "available" | "not-created" | "missing" | "mismatch" | "foreign" | "unavailable"; detail?: string; custody: { kind: string; location: string } }> {
    const custody = { kind: this.#custody.kind, location: this.#custody.location };
    const n = await this.network();
    if (!n.identity) {
      try {
        await this.#custodyReady();
        return { state: "not-created", custody };
      } catch (e) {
        return { state: (e as FederationError).code === "federation.KEY_CUSTODY_FOREIGN" ? "foreign" : "unavailable", detail: (e as Error).message, custody };
      }
    }
    try {
      await this.#signer();
      return { state: "available", custody };
    } catch (e) {
      const code = (e as FederationError).code;
      const state = code === "federation.SIGNING_KEY_MISSING" ? "missing" : code === "federation.KEY_MISMATCH" ? "mismatch" : code === "federation.KEY_CUSTODY_FOREIGN" ? "foreign" : "unavailable";
      return { state, detail: (e as Error).message, custody };
    }
  }

  /** Operator view of the keys: the public document, custody state and history. No private material. */
  async keyStatus(): Promise<{ identity: IdentityDocument; custody: { kind: string; location: string; state: string; detail?: string; holdsCurrent: boolean; held: string[] }; events: NonNullable<NetworkRecord["keyEvents"]> }> {
    const identity = await this.identity();
    const st = await this.signingState();
    const held = await this.#custodyReady().then((c) => c.list()).catch(() => [] as string[]);
    return { identity, custody: { kind: this.#custody.kind, location: this.#custody.location, state: st.state, ...(st.detail ? { detail: st.detail } : {}), holdsCurrent: st.state === "available", held: held.filter((k) => identity.keys.some((x) => x.kid === k)) }, events: (await this.network()).keyEvents ?? [] };
  }

  async #reissue(prior: IdentityDocument, keys: IdentityKey[], currentKid: string, signer: { kid: string; privateKey: import("node:crypto").KeyObject }, event: { by: string; action: string; kid?: string; detail?: string }): Promise<IdentityDocument> {
    const at = this.#now().toISOString();
    const n = await this.network();
    const doc = signIdentity({ type: "appport-search-network-identity", v: 1, networkId: prior.networkId, name: n.name, seq: prior.seq + 1, issuedAt: at, algorithms: [...SIGNATURE_ALGORITHMS], currentKid, keys }, signer);
    const won = await this.#writeIdentity(prior, doc, { at, ...event });
    if (!won) throw new FederationError("CONFLICT", "the identity changed while this operation ran; retry");
    return doc;
  }

  /**
   * Planned rotation: a new key, introduced by the current key's signature over the rotation
   * statement (a verifiable predecessor→successor link). The old key is retired at once; its
   * historical signatures stay valid.
   */
  async rotateKey(by: string): Promise<IdentityDocument> {
    const { kid, privateKey, doc } = await this.#signer();
    const k = generateSigningKey();
    await this.#custodyCall(() => this.#custody.put(k.kid, k.privateKey));
    const at = this.#now().toISOString();
    const next: IdentityKey = { kid: k.kid, alg: "Ed25519", publicKey: k.publicKey, fingerprint: k.fingerprint, status: "active", activatedAt: at, link: linkKey(doc.networkId, { kid, privateKey }, k, at) };
    const keys = [...doc.keys.map((x) => (x.kid === kid ? { ...x, status: "retired" as const, retiredAt: at } : x)), next];
    return this.#reissue(doc, keys, k.kid, { kid: k.kid, privateKey: k.privateKey }, { by, action: "key.rotated", kid: k.kid, detail: `${kid} → ${k.kid} (${k.fingerprint})` });
  }

  /** Mark a previous (non-current) key retired. Its historical signatures stay valid. */
  async retireKey(kid: string, by: string): Promise<IdentityDocument> {
    const { kid: current, privateKey, doc } = await this.#signer();
    const key = doc.keys.find((x) => x.kid === kid);
    if (!key) throw new FederationError("NOT_FOUND", "no such key");
    if (kid === current) throw new FederationError("INVALID_INPUT", "the current key cannot be retired: rotate first");
    if (key.status !== "active") throw new FederationError("INVALID_INPUT", `the key is already ${key.status}`);
    const at = this.#now().toISOString();
    return this.#reissue(doc, doc.keys.map((x) => (x.kid === kid ? { ...x, status: "retired" as const, retiredAt: at } : x)), current, { kid: current, privateKey }, { by, action: "key.retired", kid });
  }

  /**
   * Emergency: a key is disclosed. A replacement key is created WITHOUT a link from the
   * compromised key (it cannot authorize its successor); peers must approve the new key by its
   * fingerprint out of band. The compromised key is marked with the time of the declaration.
   */
  async declareCompromise(kid: string, by: string, reason = "declared compromised by the operator"): Promise<IdentityDocument> {
    const doc = await this.identity();
    const key = doc.keys.find((x) => x.kid === kid);
    if (!key) throw new FederationError("NOT_FOUND", "no such key");
    if (key.status === "compromised") throw new FederationError("INVALID_INPUT", "the key is already declared compromised");
    const at = this.#now().toISOString();
    let current = doc.currentKid;
    let signer: { kid: string; privateKey: import("node:crypto").KeyObject } | null = null;
    const keys = doc.keys.map((x) => (x.kid === kid ? { ...x, status: "compromised" as const, compromisedAt: at } : x));
    if (kid === doc.currentKid) {
      const custody = await this.#custodyReady();
      const k = generateSigningKey();
      await this.#custodyCall(() => custody.put(k.kid, k.privateKey));
      keys.push({ kid: k.kid, alg: "Ed25519", publicKey: k.publicKey, fingerprint: k.fingerprint, status: "active", activatedAt: at });
      current = k.kid;
      signer = { kid: k.kid, privateKey: k.privateKey };
    } else {
      const s = await this.#signer();
      signer = { kid: s.kid, privateKey: s.privateKey };
    }
    return this.#reissue(doc, keys, current, signer, { by, action: "key.compromised", kid, detail: reason.slice(0, 300) });
  }

  /**
   * The current private key is gone (custody lost, not known to be disclosed). Never automatic:
   * creates an unlinked replacement and marks the old key lost; peers must approve the new key by
   * fingerprint out of band. Refused while the current key is still held.
   */
  async recoverLostKey(by: string, reason = "the private key was lost"): Promise<IdentityDocument> {
    const doc = await this.identity();
    const st = await this.signingState();
    if (st.state === "available") throw new FederationError("INVALID_INPUT", "the current signing key is held; nothing to recover (rotate instead)");
    // Recovery is only for a key that is absent. A key file that is foreign, unreadable, corrupt
    // or holds a different key is a configuration or restore problem; minting an unlinked key
    // over it would cut off whichever process still holds the real key.
    if (st.state !== "missing") throw new FederationError("INVALID_INPUT", `recovery refused: key custody is ${st.state}, not missing. Fix it first: ${st.detail ?? ""}`.slice(0, 600));
    const custody = await this.#custodyReady();
    const at = this.#now().toISOString();
    const k = generateSigningKey();
    await this.#custodyCall(() => custody.put(k.kid, k.privateKey));
    const keys: IdentityKey[] = [...doc.keys.map((x) => (x.kid === doc.currentKid ? { ...x, status: "lost" as const, lostAt: at } : x)), { kid: k.kid, alg: "Ed25519", publicKey: k.publicKey, fingerprint: k.fingerprint, status: "active", activatedAt: at }];
    return this.#reissue(doc, keys, k.kid, { kid: k.kid, privateKey: k.privateKey }, { by, action: "key.recovered", kid: k.kid, detail: `${doc.currentKid} lost: ${reason.slice(0, 200)}; new key ${k.fingerprint} must be approved by each peer` });
  }

  /**
   * Change the network record against its current version (retried on a concurrent write). Every
   * write to it goes through here or #writeIdentity: a write built from a stale read would revert
   * the identity document or key events another process just wrote. `change` returns null to skip.
   */
  async #updateNetwork(change: (cur: NetworkRecord) => NetworkRecord | null): Promise<NetworkRecord | null> {
    for (let attempt = 0; attempt < 8; attempt++) {
      let raw = (await this.#db.collection(NETWORK).get(SELF)) as (NetworkRecord & { __version: number }) | null;
      if (!raw) {
        await this.network();
        raw = (await this.#db.collection(NETWORK).get(SELF)) as NetworkRecord & { __version: number };
      }
      const next = change(strip<NetworkRecord>(raw));
      if (!next) return null;
      try {
        await this.#db.transaction(async (tx) => {
          tx.collection(NETWORK).set(SELF, next as never, { ifVersion: raw!.__version } as never);
        });
        return next;
      } catch (e) {
        if (!isPrecondition(e)) throw e;
      }
    }
    throw new FederationError("CONFLICT", "the network record kept changing while this operation ran; retry");
  }

  /** Start a new feed epoch: every reader's cursor expires and it re-reads the feed (idempotently). */
  async resetEpoch(): Promise<string> {
    const epoch = `ep_${randomBytes(6).toString("hex")}`;
    await this.#updateNetwork((n) => ({ ...n, epoch }));
    this.#ready = null;
    return epoch;
  }

  /** Publications from before the feed existed, or after a failed feed write, are sequenced once. */
  async #ensure(): Promise<NetworkRecord> {
    const n = await this.network();
    if (n.backfilledAt && !n.dirty) return n;
    this.#ready ??= (async () => {
      const startedAt = this.#now().toISOString();
      for (const p of await all<PublicationRecord>(this.#db, "publications")) await this.touch(p, { force: true });
      const done = await this.#updateNetwork((cur) => {
        const next = { ...cur, backfilledAt: startedAt } as NetworkRecord;
        // A failure marked after this pass began is kept, so the next read sequences again.
        if (!cur.dirtyAt || cur.dirtyAt < startedAt) delete next.dirty, delete next.dirtyAt;
        return next;
      });
      return done ?? (await this.network());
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
      if (n) await this.#updateNetwork((cur) => ({ ...cur, dirty: true, dirtyAt: this.#now().toISOString() })).catch(() => undefined);
      void e;
    }
  }

  async info(): Promise<NetworkInfo> {
    const n = await this.#ensure();
    const identity = await this.identity();
    const signing = await this.#signer().then(
      () => ({ algorithms: [...SIGNATURE_ALGORITHMS], state: "available" as const }),
      // Peers see only the reason code: the full diagnostic (key file location) is for this operator.
      (e: Error) => ({ algorithms: [...SIGNATURE_ALGORITHMS], state: "unavailable" as const, detail: `this installation cannot sign right now (${(e as FederationError).code ?? "error"}); its operator has been told why` }),
    );
    const exported = await all<FeedEntry>(this.#db, FEED, [{ field: "exported", eq: true }]);
    return {
      protocol: FEDERATION_PROTOCOL,
      version: FEDERATION_VERSION,
      versions: [...FEDERATION_VERSIONS],
      identity,
      signing,
      network: { id: n.networkId, name: n.name, createdAt: n.createdAt },
      epoch: n.epoch,
      scope: "public",
      operations: ["info", "identity", "changes", "publication"],
      limits: { maxPageSize: this.limits.maxPageSize },
      publications: exported.length,
      note: "Read-only discovery. Records describe this network's public publications and its own checks; a receiver must verify independently. Nothing here grants access to any capability.",
    };
  }

  /** One page of changes after `cursor` (from the start without one), oldest first. */
  async changes(input: { cursor?: string; limit?: number } = {}): Promise<FeedPage> {
    const n = await this.#ensure();
    const signer = await this.#signer();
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
    let hasMore = entries.length > limit;
    const records: FederationRecord[] = [];
    let last = after;
    let bytes = 0;
    for (const e of entries.slice(0, limit)) {
      const r = await this.#record(e.id, e.seq, n);
      if (r) {
        const signed = signRecord(r as unknown as Record<string, unknown>, signer.kid, signer.privateKey) as unknown as FederationRecord;
        const size = Buffer.byteLength(JSON.stringify(signed));
        if (records.length > 0 && bytes + size > this.limits.servePageBytes) {
          hasMore = true; // the rest follows on the next page; the cursor stops before this record
          break;
        }
        bytes += size;
        records.push(signed);
      }
      last = e.seq;
    }
    return { protocol: FEDERATION_PROTOCOL, version: FEDERATION_VERSION, network: { id: n.networkId, name: n.name }, epoch: n.epoch, records, cursor: encodeCursor(n.epoch, last), hasMore, servedAt: this.#now().toISOString() };
  }

  /** One exported publication. Anything never exported is not found, exactly like an unknown id. */
  async publication(id: string): Promise<FederationRecord> {
    const n = await this.#ensure();
    const signer = await this.#signer();
    if (typeof id !== "string" || !/^pbl_[a-f0-9]{24}$/.test(id)) throw new FederationError("NOT_FOUND", "publication not found");
    const e = (await this.#db.collection(FEED).get(id)) as FeedEntry | null;
    const r = e?.exported ? await this.#record(id, e.seq, n) : null;
    if (!r) throw new FederationError("NOT_FOUND", "publication not found");
    return signRecord(r as unknown as Record<string, unknown>, signer.kid, signer.privateKey) as unknown as FederationRecord;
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
  /**
   * Unsigned (protocol version 1) records: refused (default), each held for operator review
   * whatever the other policies say (quarantine), or handled like signed records under the other
   * policies (permit). An explicit, audited operator choice; never a fallback.
   */
  legacyUnsigned: "refuse" | "quarantine" | "permit";
  /** Accept a new key the trusted key introduced with a valid rotation link, without operator approval. Default false. */
  acceptLinkedRotations: boolean;
}

/** Least permissive: nothing is imported or shown until an operator says so. */
export const DEFAULT_PEER_POLICY: PeerPolicy = { newPublications: "review", updates: "review", visible: false, requireLocalVerification: true, legacyUnsigned: "refuse", acceptLinkedRotations: false };

export type PeerState =
  | "new"
  | "ok"
  | "unavailable"
  | "unauthorized"
  | "incompatible"
  | "identity-mismatch"
  | "no-credential"
  | "invalid-response"
  | "disabled"
  | "removed"
  // Slice 10: trust
  | "trust-pending"
  | "key-change-pending"
  | "trust-suspended"
  | "trust-revoked"
  | "identity-stale"
  | "unsigned-peer"
  | "downgrade-refused"
  | "signing-unavailable";

/**
 * This installation's decision about one of a peer's keys.
 *  trusted: verifies new records. retired / lost: the peer retired it (or lost it); historical
 *  signatures stay valid, new ones are refused. compromised: nothing received after
 *  `compromisedAt` is accepted; what was received before is flagged. revoked: this operator
 *  withdrew trust; everything it signed is hidden.
 */
export type TrustedKeyStatus = "trusted" | "retired" | "lost" | "compromised" | "revoked";

export interface TrustedKey {
  kid: string;
  alg: string;
  publicKey: string;
  fingerprint: string;
  status: TrustedKeyStatus;
  /** How it came to be trusted: pinned at registration, approved by the operator, or a linked rotation the policy accepts. */
  source: "operator-pinned" | "operator-approved" | "linked-rotation";
  trustedAt: string;
  trustedBy: string;
  linkedFrom?: string;
  retiredAt?: string;
  lostAt?: string;
  compromisedAt?: string;
  revokedAt?: string;
  /** Who changed the status last: the peer's signed identity document, or this operator. */
  statusFrom?: "peer-identity" | "operator";
}

export interface TrustCandidate {
  seenAt: string;
  seq: number;
  kid: string;
  fingerprint: string;
  publicKey: string;
  /** A currently trusted key signed the rotation to this key. */
  linked: boolean;
  linkedFrom?: string;
  reason: string;
  /** Status changes the document would apply to keys this installation knows (shown before approval). */
  declares: { kid: string; status: string; at?: string }[];
  document: IdentityDocument;
}

export interface PeerTrust {
  state: "pending" | "trusted" | "key-change-pending" | "suspended" | "revoked";
  /** Fingerprint the operator obtained out of band at registration; the first key must match it. */
  pinnedFingerprint?: string;
  keys: TrustedKey[];
  identitySeq?: number;
  candidate?: TrustCandidate;
  firstTrustedAt?: string;
  /** First accepted signed record: from then on unsigned records are a downgrade. */
  signedSince?: string;
  downgradeAt?: string;
  legacyPermittedAt?: string;
  history: { at: string; by: string; action: string; detail?: string }[];
}

export const NEW_TRUST: PeerTrust = { state: "pending", keys: [], history: [] };

/**
 * Decide what a peer's identity document means for this installation's trust in it. Pure: the
 * caller saves the returned trust. Nothing is trusted because it was fetched: a first key needs
 * the operator's fingerprint; a new key needs the operator or (if the policy allows) a valid link
 * from a key trusted here; status changes are applied only from a document signed by a trusted key.
 */
export function evaluateIdentity(prior: PeerTrust, doc: IdentityDocument, policy: Pick<PeerPolicy, "acceptLinkedRotations">, at: string): { trust: PeerTrust; proceed: boolean; state: PeerState; detail?: string; firstTrust?: boolean } {
  const t: PeerTrust = JSON.parse(JSON.stringify(prior));
  t.history ??= [];
  t.keys ??= [];
  const note = (action: string, detail?: string) => t.history.push({ at, by: "sync", action, ...(detail ? { detail: detail.slice(0, 300) } : {}) });
  if (t.state === "suspended") return { trust: t, proceed: false, state: "trust-suspended", detail: "trust in this peer is suspended by the operator" };
  if (t.state === "revoked") return { trust: t, proceed: false, state: "trust-revoked", detail: "trust in this peer was revoked by the operator; approve a key to restore it" };
  const current = doc.keys.find((k) => k.kid === doc.currentKid)!;
  const known = new Map(t.keys.map((k) => [k.kid, k]));
  const declares = doc.keys.filter((k) => known.has(k.kid) && k.status !== "active" && known.get(k.kid)!.status === "trusted").map((k) => ({ kid: k.kid, status: k.status, ...(k.compromisedAt ? { at: k.compromisedAt } : k.retiredAt ? { at: k.retiredAt } : k.lostAt ? { at: k.lostAt } : {}) }));
  const candidate = (reason: string, linkedFrom?: string): TrustCandidate => ({ seenAt: at, seq: doc.seq, kid: current.kid, fingerprint: current.fingerprint, publicKey: current.publicKey, linked: !!linkedFrom, ...(linkedFrom ? { linkedFrom } : {}), reason, declares, document: doc });
  const same = (c?: TrustCandidate) => c && c.kid === current.kid && c.seq === doc.seq;

  // First trust: only the fingerprint the operator supplied.
  if (!t.keys.length) {
    if (t.pinnedFingerprint && current.fingerprint === t.pinnedFingerprint) {
      t.keys.push({ kid: current.kid, alg: current.alg, publicKey: current.publicKey, fingerprint: current.fingerprint, status: "trusted", source: "operator-pinned", trustedAt: at, trustedBy: "operator (fingerprint given at registration)" });
      t.state = "trusted";
      t.identitySeq = doc.seq;
      t.firstTrustedAt = at;
      delete t.candidate;
      delete t.pinnedFingerprint;
      note("key.trusted", `${current.kid} matched the pinned fingerprint`);
      return { trust: t, proceed: true, state: "ok", firstTrust: true };
    }
    const reason = t.pinnedFingerprint ? `the peer's key ${current.fingerprint} does not match the fingerprint given at registration` : "no key is trusted yet: compare the fingerprint with the peer's operator out of band, then approve it";
    if (!same(t.candidate)) note("key.candidate", `${current.kid} ${current.fingerprint}`);
    t.candidate = candidate(reason);
    t.state = "pending";
    return { trust: t, proceed: false, state: "trust-pending", detail: reason };
  }

  if (t.identitySeq !== undefined && doc.seq < t.identitySeq) {
    return { trust: t, proceed: false, state: "identity-stale", detail: `the peer served identity document ${doc.seq}, older than ${t.identitySeq} already accepted (a replay or a restored backup); nothing is read until it serves a current one` };
  }

  let signer = known.get(doc.proof.kid);
  if (!signer || signer.status !== "trusted") {
    // A key this installation does not trust signed the document: typically a rotation.
    const from = current.link ? known.get(current.link.from) : undefined;
    const linkedFrom = from && from.status === "trusted" && verifyLink(doc.networkId, current, from) ? from.kid : undefined;
    if (linkedFrom && policy.acceptLinkedRotations && !signer) {
      t.keys.push({ kid: current.kid, alg: current.alg, publicKey: current.publicKey, fingerprint: current.fingerprint, status: "trusted", source: "linked-rotation", linkedFrom, trustedAt: at, trustedBy: "policy: acceptLinkedRotations" });
      note("key.trusted", `${current.kid} introduced by ${linkedFrom} (linked rotation, accepted by policy)`);
      signer = t.keys.at(-1)!;
    } else {
      const reason = signer
        ? `the identity document is signed by ${signer.kid}, which is ${signer.status} here`
        : linkedFrom
          ? `new key ${current.kid}, linked from trusted key ${linkedFrom}: a planned rotation; approve it after confirming the fingerprint`
          : `new key ${current.kid} with no valid link from a key trusted here (a recovery, a replacement after compromise, or an impostor): confirm the fingerprint out of band before approving`;
      if (!same(t.candidate)) note("key.change-detected", `${current.kid} ${current.fingerprint}${linkedFrom ? ` linked from ${linkedFrom}` : " unlinked"}`);
      t.candidate = candidate(reason, linkedFrom);
      t.state = "key-change-pending";
      return { trust: t, proceed: false, state: "key-change-pending", detail: reason };
    }
  }

  // Signed by a trusted key: apply what it declares about keys known here (only toward less trust).
  applyDeclarations(t, doc, at, "peer-identity");
  t.identitySeq = doc.seq;
  const cur = t.keys.find((k) => k.kid === current.kid);
  if (!cur || cur.status !== "trusted") {
    const reason = `the current key ${current.kid} is not trusted here`;
    t.candidate = candidate(reason);
    t.state = "key-change-pending";
    return { trust: t, proceed: false, state: "key-change-pending", detail: reason };
  }
  if (t.candidate && t.candidate.kid === current.kid) delete t.candidate;
  if (t.state !== "trusted" && !t.candidate) t.state = "trusted";
  return { trust: t, proceed: true, state: "ok" };
}

/** Apply a document's retire/lost/compromise statements to keys known here. Never raises trust. */
function applyDeclarations(t: PeerTrust, doc: IdentityDocument, at: string, from: "peer-identity" | "operator"): void {
  for (const k of doc.keys) {
    const kn = t.keys.find((x) => x.kid === k.kid);
    if (!kn) continue;
    if (k.status === "compromised" && kn.status !== "compromised" && kn.status !== "revoked") {
      // The declared time, but never later than when it reached this installation.
      kn.status = "compromised";
      kn.compromisedAt = k.compromisedAt && k.compromisedAt < at ? k.compromisedAt : at;
      kn.statusFrom = from;
      t.history.push({ at, by: from === "operator" ? "operator" : "sync", action: "key.compromised", detail: `${k.kid} compromised at ${kn.compromisedAt}` });
    } else if (k.status === "retired" && kn.status === "trusted") {
      kn.status = "retired";
      kn.retiredAt = k.retiredAt && k.retiredAt < at ? k.retiredAt : at;
      kn.statusFrom = from;
      t.history.push({ at, by: from === "operator" ? "operator" : "sync", action: "key.retired", detail: k.kid });
    } else if (k.status === "lost" && kn.status === "trusted") {
      kn.status = "lost";
      kn.lostAt = k.lostAt && k.lostAt < at ? k.lostAt : at;
      kn.statusFrom = from;
      t.history.push({ at, by: from === "operator" ? "operator" : "sync", action: "key.lost", detail: k.kid });
    }
  }
}

/**
 * How a record received from a peer reads now, from the signature evidence and the current trust
 * in the key that signed it. Separate from local verification and from who published it.
 */
export type SignatureClass = "valid-current" | "valid-historical" | "key-compromised" | "signed-after-compromise" | "revoked" | "key-unknown" | "legacy-unsigned";

export function classifySignature(signature: { kid: string; receivedAt: string } | undefined, keys: readonly Pick<TrustedKey, "kid" | "status" | "compromisedAt">[]): SignatureClass {
  if (!signature) return "legacy-unsigned";
  const k = keys.find((x) => x.kid === signature.kid);
  if (!k) return "key-unknown";
  switch (k.status) {
    case "trusted":
      return "valid-current";
    case "retired":
    case "lost":
      return "valid-historical";
    case "revoked":
      return "revoked";
    case "compromised":
      return k.compromisedAt && signature.receivedAt >= k.compromisedAt ? "signed-after-compromise" : "key-compromised";
  }
}

/** Classes whose imports are withheld from search results. Signing is never a ranking advantage. */
export const HIDDEN_SIGNATURE_CLASSES: ReadonlySet<SignatureClass> = new Set(["key-compromised", "signed-after-compromise", "revoked", "key-unknown"]);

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
  /** Slice 10: this installation's trust in the peer's signing keys. Absent on Slice 9 records (read as pending). */
  trust?: PeerTrust;
}

/** The signature this installation verified on the record it holds for an import. */
export interface ImportSignature {
  kid: string;
  alg: string;
  fingerprint: string;
  sig: string;
  /** sha256 of exactly the signed bytes. */
  digest: string;
  revision: string;
  receivedAt: string;
  protocolVersion: 2;
  identitySeq?: number;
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
  rejection?: { at: string; reason: string; code?: string; revision?: string; kid?: string; record?: unknown };
  /** Slice 10: the verified signature of `applied` (absent: received unsigned, under version 1). */
  signature?: ImportSignature;
  pendingSignature?: ImportSignature;
  /** Received unsigned under the peer's explicit legacy policy. */
  legacy?: { protocolVersion: 1; receivedAt: string; policy: string };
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
  /** Slice 10: a record named an unknown key mid-sync, so the peer's identity was read again. */
  identityRechecked?: boolean;
  error?: { state: PeerState; detail: string };
}

/** What the index reader needs to classify a federated document's signature at read time. */
export interface PeerReadState {
  trust: PeerTrust["state"];
  legacy: PeerPolicy["legacyUnsigned"];
  keys: { kid: string; status: TrustedKeyStatus; fingerprint: string; compromisedAt?: string; retiredAt?: string; revokedAt?: string }[];
}
export interface ReaderPolicy {
  hidden: Set<string>;
  requireVerified: Set<string>;
  peers: Map<string, PeerReadState>;
}

/** The outcome of the trust gate for one sync. */
type Gate = { proceed: false; state: PeerState; detail: string } | { proceed: true; version: 1 | 2; keys: TrustedKey[]; identitySeq?: number; legacy?: "quarantine" | "permit" };

/** How one import's signature reads now, for search results. Mirrors index's SignatureReading. */
export interface SignatureReadingOf {
  state: SignatureClass;
  hidden: boolean;
  explanation: string;
  key?: PeerReadState["keys"][number];
  peerTrust?: PeerTrust["state"];
}

const READING_TEXT: Record<SignatureClass, string> = {
  "valid-current": "Signed by a key this installation trusts for the peer, and the signature checked out when it was received. This says the peer's network published it, not that it is true or safe.",
  "valid-historical": "Signed by a key this installation trusted when the record was received; the key has since been retired or lost, which does not undo signatures made before.",
  "key-compromised": "Signed by a key now declared compromised; withheld until the peer re-sends it under a trusted key.",
  "signed-after-compromise": "Received after the signing key was declared compromised; withheld.",
  revoked: "The operator revoked trust in the key that signed it; withheld.",
  "key-unknown": "The signing key is not among the keys this installation trusts for the peer; withheld.",
  "legacy-unsigned": "Received unsigned from a peer on federation protocol version 1, under an explicit legacy policy. Nothing proves which network published it.",
};

/**
 * Classify one import's signature from the receiver's current trust. Hidden: the hidden classes,
 * and unsigned imports whose peer policy is now `refuse`. Applies to the read only: no import or
 * ledger entry is changed.
 */
export function readSignature(peer: PeerReadState | undefined, signature: { kid: string; receivedAt: string } | undefined): SignatureReadingOf {
  const state = classifySignature(signature, peer?.keys ?? []);
  const key = signature ? peer?.keys.find((k) => k.kid === signature.kid) : undefined;
  let hidden = HIDDEN_SIGNATURE_CLASSES.has(state);
  let explanation = READING_TEXT[state];
  if (peer && (peer.trust === "revoked" || peer.trust === "suspended") && !hidden) explanation += ` Trust in this peer is now ${peer.trust}.`;
  if (state === "legacy-unsigned" && (!peer || peer.legacy === "refuse")) {
    hidden = true;
    explanation = "Received unsigned, and the peer's policy now refuses unsigned records; withheld.";
  }
  return { state, hidden, explanation, ...(key ? { key } : {}), ...(peer ? { peerTrust: peer.trust } : {}) };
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
const REMOVAL_HOLD = "peer removed";

/** Slice 9 peer records predate trust and the new policy fields: read them as pending and refusing. */
function migrate<T extends PeerRecord>(p: T): T {
  if (!p.trust) p.trust = { ...NEW_TRUST, history: [] };
  p.policy = { ...DEFAULT_PEER_POLICY, ...p.policy };
  return p;
}
const NETWORK_ID = /^net_[A-Za-z0-9_-]{1,64}$/;
const REMOTE_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,99}$/;
const FINGERPRINT = /^sha256:[a-f0-9]{64}$/;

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

/** The revision is the digest of the content (without feed position, revision and signature; tombstones include their time). */
export function revisionMatches(rec: FederationRecord): boolean {
  const { sequence: _s, revision, proof: _p, ...body } = rec;
  const without = `sha256:${sha(json({ ...body, updatedAt: undefined }))}`;
  return revision === without || (rec.lifecycle === "withdrawn" && revision === `sha256:${sha(json(body))}`);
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

  async addPeer(input: { name: string; baseUrl: string; networkId: string; credentialEnv?: string; policy?: Partial<PeerPolicy>; intervalMinutes?: number; fingerprint?: string }, by: string): Promise<PeerRecord> {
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
    if (input.fingerprint !== undefined && !FINGERPRINT.test(input.fingerprint)) throw new FederationError("INVALID_INPUT", "fingerprint must be sha256:<64 hex>, obtained from the peer's operator out of band");
    if (this.#self && input.networkId === (await this.#self())) throw new FederationError("INVALID_INPUT", "that is this installation's own network id");
    const peers = await all<PeerRecord>(this.#db, PEERS);
    if (peers.length >= this.limits.maxPeers) throw new FederationError("INVALID_INPUT", `at most ${this.limits.maxPeers} peers`);
    const clash = peers.find((p) => p.networkId === input.networkId);
    if (clash?.removedAt) return this.#readd(clash.id, { ...input, baseUrl: base.toString() }, by);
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
      history: [{ at, by, action: "added", detail: { baseUrl: base.toString(), networkId: input.networkId, policy, ...(input.fingerprint ? { fingerprint: input.fingerprint } : {}) } }],
      trust: { ...NEW_TRUST, ...(input.fingerprint ? { pinnedFingerprint: input.fingerprint } : {}), history: [{ at, by, action: input.fingerprint ? "fingerprint.pinned" : "trust.pending", ...(input.fingerprint ? { detail: input.fingerprint } : {}) }] },
    };
    await this.#db.collection(PEERS).insert(peer as never, id, { requireAbsent: true } as never);
    return peer;
  }

  #policy(p: PeerPolicy): PeerPolicy {
    if (!["ignore", "review", "automatic"].includes(p.newPublications)) throw new FederationError("INVALID_INPUT", "newPublications must be ignore, review or automatic");
    if (!["review", "automatic"].includes(p.updates)) throw new FederationError("INVALID_INPUT", "updates must be review or automatic");
    const legacy = p.legacyUnsigned ?? "refuse";
    if (!["refuse", "quarantine", "permit"].includes(legacy)) throw new FederationError("INVALID_INPUT", "legacyUnsigned must be refuse, quarantine or permit");
    return { newPublications: p.newPublications, updates: p.updates, visible: p.visible === true, requireLocalVerification: p.requireLocalVerification !== false, legacyUnsigned: legacy, acceptLinkedRotations: p.acceptLinkedRotations === true };
  }

  async listPeers(): Promise<PeerRecord[]> {
    return (await all<PeerRecord>(this.#db, PEERS)).map((p) => migrate(strip<PeerRecord>(p))).sort((a, b) => a.addedAt.localeCompare(b.addedAt));
  }

  async getPeer(id: string): Promise<PeerRecord> {
    return strip(await this.#load(id));
  }

  async #load(id: string): Promise<PeerRecord & { __version: number }> {
    const p = typeof id === "string" && PEER_ID.test(id) ? ((await this.#db.collection(PEERS).get(id)) as (PeerRecord & { __version: number }) | null) : null;
    if (!p) throw new FederationError("NOT_FOUND", "peer not found");
    return migrate(p);
  }

  /**
   * Re-add a removed peer: the same record, id, history, imports and provenance (nothing is
   * duplicated). Trust is kept only if the operator names a fingerprint of a key it trusted
   * before; otherwise it starts again from pending. Withheld imports come back once trust holds.
   */
  async #readd(id: string, input: { name: string; baseUrl: string; credentialEnv?: string; policy?: Partial<PeerPolicy>; intervalMinutes?: number; fingerprint?: string }, by: string): Promise<PeerRecord> {
    const p = await this.#load(id);
    const at = this.#now().toISOString();
    const prior = p.trust ?? NEW_TRUST;
    const kept = input.fingerprint ? prior.keys.find((k) => k.fingerprint === input.fingerprint && k.status === "trusted") : undefined;
    // A key this installation no longer trusts (retired, revoked, lost or declared compromised)
    // is never made trusted again by re-adding the peer; the peer's current key is approved instead.
    const known = input.fingerprint && !kept ? prior.keys.find((k) => k.fingerprint === input.fingerprint) : undefined;
    if (known) throw new FederationError("INVALID_INPUT", `that fingerprint belongs to key ${known.kid}, which is ${known.status} here${known.compromisedAt ? ` (compromised from ${known.compromisedAt})` : ""}; re-adding cannot trust it again. Re-add without a fingerprint, then approve the key the peer presents after confirming it with its operator.`);
    const trust: PeerTrust = kept
      ? { ...prior, state: "trusted", history: [...prior.history, { at, by, action: "trust.re-established", detail: `${kept.kid} (fingerprint confirmed at re-add)` }].slice(-200) }
      : { ...prior, state: prior.keys.some((k) => k.status === "trusted") ? "key-change-pending" : "pending", ...(input.fingerprint ? { pinnedFingerprint: input.fingerprint } : {}), history: [...prior.history, { at, by, action: "trust.pending", detail: "re-added without a confirmed fingerprint" }].slice(-200) };
    if (!kept) {
      // Previously trusted keys stay as history (verifying what was received); a key must be approved again.
      trust.keys = prior.keys.map((k) => (k.status === "trusted" ? { ...k, status: "revoked" as const, revokedAt: at, statusFrom: "operator" as const } : k));
    }
    const policy = this.#policy({ ...p.policy, ...(input.policy ?? {}) });
    const peer = await this.#save(
      p,
      {
        name: String(input.name).trim().slice(0, 100) || p.name,
        baseUrl: input.baseUrl.replace(/\/+$/, ""),
        ...(input.credentialEnv ? { credentialEnv: input.credentialEnv } : {}),
        policy,
        enabled: false,
        removedAt: undefined as never,
        removedBy: undefined as never,
        // Re-read from the start: idempotent by revision, so nothing is duplicated.
        cursor: undefined as never,
        status: { state: "new", consecutiveFailures: 0 },
        trust,
      },
      { by, action: "re-added", detail: { baseUrl: input.baseUrl, trust: trust.state } },
    );
    if (trust.state === "trusted") await this.#liftRemovalHolds(peer, by);
    return peer;
  }

  /** Imports withheld because the peer was removed come back (only those: an operator's own holds stay). */
  async #liftRemovalHolds(peer: PeerRecord, by: string): Promise<number> {
    let n = 0;
    for (const imp of await all<ImportRecord & { __version: number }>(this.#db, IMPORTS, [{ field: "peerId", eq: peer.id }])) {
      if (!imp.localHold || !imp.localHold.reason.startsWith(REMOVAL_HOLD)) continue;
      if (imp.lifecycle === "active") {
        for (const rid of [imp.resourceId, ...Object.values(imp.capabilityResources ?? {})].filter((x): x is string => !!x)) {
          await this.#ledger.reactivate(rid, PUBLIC, `federation:${peer.id}`, "peer re-added and trusted again").catch(() => undefined);
        }
      }
      await this.#saveImport(imp, { localHold: undefined as never }, { action: "hold-lifted", detail: `peer re-added by ${by}` });
      n++;
    }
    return n;
  }

  // ------------------------------------------------------------------ trust decisions (operator)

  async #updateTrust(id: string, fn: (p: PeerRecord, t: PeerTrust) => { trust: PeerTrust; changes?: Partial<PeerRecord>; action: string; detail?: Record<string, unknown> }, by: string): Promise<PeerRecord> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const p = await this.#load(id);
      if (p.removedAt) throw new FederationError("INVALID_INPUT", "the peer was removed; add it again first");
      const r = fn(p, JSON.parse(JSON.stringify(p.trust ?? NEW_TRUST)) as PeerTrust);
      r.trust.history = r.trust.history.slice(-200);
      try {
        return await this.#save(p, { ...(r.changes ?? {}), trust: r.trust }, { by, action: r.action, ...(r.detail ? { detail: r.detail } : {}) });
      } catch (e) {
        if (!(e instanceof FederationError && e.code === "CONFLICT")) throw e;
      }
    }
    throw new FederationError("CONFLICT", "the peer changed while this request ran; retry");
  }

  /**
   * Approve the key a peer presents (first trust, rotation, recovery or replacement), by the
   * fingerprint the operator confirmed out of band. Applies what that identity document declares
   * about older keys (compromise, retirement). The only way an unlinked key becomes trusted.
   */
  async approveKey(id: string, fingerprint: string, by: string): Promise<PeerRecord> {
    if (typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) throw new FederationError("INVALID_INPUT", "fingerprint must be sha256:<64 hex>, confirmed with the peer's operator");
    const at = this.#now().toISOString();
    let first = false;
    const peer = await this.#updateTrust(
      id,
      (p, t) => {
        const c = t.candidate;
        if (!c) throw new FederationError("INVALID_INPUT", "no key is waiting for approval: sync the peer first");
        if (c.fingerprint !== fingerprint) throw new FederationError("FORBIDDEN", `the fingerprint does not match the key the peer presents (${c.fingerprint}); nothing was trusted`);
        const chk = checkIdentityDocument(c.document, p.networkId);
        if (!chk.ok) throw new FederationError("INVALID_INPUT", `the stored identity document no longer checks: ${chk.reason}`);
        first = !t.keys.some((k) => k.status === "trusted");
        const existing = t.keys.find((k) => k.kid === c.kid);
        if (existing) Object.assign(existing, { status: "trusted", source: "operator-approved", trustedAt: at, trustedBy: by, statusFrom: "operator" });
        else t.keys.push({ kid: c.kid, alg: "Ed25519", publicKey: c.publicKey, fingerprint: c.fingerprint, status: "trusted", source: "operator-approved", ...(c.linkedFrom ? { linkedFrom: c.linkedFrom } : {}), trustedAt: at, trustedBy: by });
        applyDeclarations(t, c.document, at, "operator");
        t.identitySeq = Math.max(t.identitySeq ?? 0, c.seq);
        t.state = "trusted";
        t.firstTrustedAt ??= at;
        delete t.candidate;
        delete t.pinnedFingerprint;
        t.history.push({ at, by, action: "key.approved", detail: `${c.kid} ${c.fingerprint}${c.linked ? ` (linked from ${c.linkedFrom})` : " (unlinked)"}` });
        // First trust after legacy (unsigned) imports: read everything again, signed.
        // An unlinked key (after loss or compromise) also re-reads: records signed by a key that is
        // no longer trusted are withheld until they arrive under a trusted key.
        return { trust: t, changes: { ...(first || !c.linked ? { cursor: undefined as never } : {}), dueAt: at, status: { ...p.status, state: "new", detail: "key approved" } }, action: "trust.key-approved", detail: { kid: c.kid, fingerprint: c.fingerprint, linked: c.linked } };
      },
      by,
    );
    await this.#liftRemovalHolds(peer, by);
    return peer;
  }

  /** Refuse the presented key: trust is suspended until the operator decides otherwise. */
  async rejectKey(id: string, by: string, reason = "the presented key was rejected by the operator"): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    return this.#updateTrust(id, (_p, t) => {
      if (!t.candidate) throw new FederationError("INVALID_INPUT", "no key is waiting for approval");
      const c = t.candidate;
      delete t.candidate;
      t.state = "suspended";
      t.history.push({ at, by, action: "key.rejected", detail: `${c.kid} ${c.fingerprint}: ${reason}` });
      return { trust: t, action: "trust.key-rejected", detail: { kid: c.kid, reason: reason.slice(0, 300) } };
    }, by);
  }

  /** Stop accepting anything from the peer; what was imported stays as it is. */
  async suspendTrust(id: string, by: string, reason = "suspended by the operator"): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    return this.#updateTrust(id, (_p, t) => {
      t.state = "suspended";
      t.history.push({ at, by, action: "trust.suspended", detail: reason });
      return { trust: t, action: "trust.suspended", detail: { reason: reason.slice(0, 300) } };
    }, by);
  }

  async resumeTrust(id: string, by: string): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    return this.#updateTrust(id, (p, t) => {
      if (t.state !== "suspended") throw new FederationError("INVALID_INPUT", `trust is ${t.state}, not suspended`);
      t.state = t.keys.some((k) => k.status === "trusted") ? "trusted" : "pending";
      t.history.push({ at, by, action: "trust.resumed" });
      return { trust: t, changes: { dueAt: at, status: { ...p.status, state: "new", detail: "trust resumed" } }, action: "trust.resumed" };
    }, by);
  }

  /** Withdraw trust in every key of the peer: everything they signed is hidden; history is kept. */
  async revokeTrust(id: string, by: string, reason = "revoked by the operator"): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    return this.#updateTrust(id, (_p, t) => {
      for (const k of t.keys) if (k.status !== "revoked") Object.assign(k, { status: "revoked", revokedAt: at, statusFrom: "operator" });
      t.state = "revoked";
      delete t.candidate;
      t.history.push({ at, by, action: "trust.revoked", detail: reason });
      return { trust: t, action: "trust.revoked", detail: { reason: reason.slice(0, 300) } };
    }, by);
  }

  /** This operator learned (out of band) that a peer key is compromised, from `since` (default now). */
  async declarePeerKeyCompromised(id: string, kid: string, by: string, since?: string): Promise<PeerRecord> {
    const at = this.#now().toISOString();
    const when = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : at;
    return this.#updateTrust(id, (_p, t) => {
      const k = t.keys.find((x) => x.kid === kid);
      if (!k) throw new FederationError("NOT_FOUND", "no such key for this peer");
      Object.assign(k, { status: "compromised", compromisedAt: when < at ? when : at, statusFrom: "operator" });
      if (!t.keys.some((x) => x.status === "trusted")) t.state = "key-change-pending";
      t.history.push({ at, by, action: "key.compromised", detail: `${kid} from ${k.compromisedAt}` });
      return { trust: t, action: "trust.key-compromised", detail: { kid, since: k.compromisedAt } };
    }, by);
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
    if (input.policy) {
      changes.policy = this.#policy({ ...p.policy, ...input.policy });
      // Permitting unsigned records is an explicit, audited decision; its time matters for downgrades.
      if (changes.policy.legacyUnsigned !== p.policy.legacyUnsigned) {
        const at = this.#now().toISOString();
        const t = { ...(p.trust ?? NEW_TRUST) };
        t.history = [...t.history, { at, by, action: "legacy.policy", detail: `${p.policy.legacyUnsigned} → ${changes.policy.legacyUnsigned}` }].slice(-200);
        if (changes.policy.legacyUnsigned === "permit") t.legacyPermittedAt = at;
        changes.trust = t;
      }
    }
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
    reason = reason.startsWith(REMOVAL_HOLD) ? reason : `${REMOVAL_HOLD}: ${reason}`;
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
    return this.#apply(peer, imp, imp.pending, `review by ${by}`, undefined, imp.pendingSignature, imp.pendingSignature ? undefined : peer.policy.legacyUnsigned);
  }

  async syncs(peerId: string, limit = 50): Promise<SyncRecord[]> {
    // Newest first from the database itself: reading a bounded number and sorting afterwards
    // showed the oldest history once a peer had more syncs than the bound.
    const page = (await this.#db.query({ collection: SYNCS, where: [{ field: "peerId", eq: peerId }], orderBy: [{ field: "startedAt", direction: "desc" }], limit: Math.max(1, Math.min(limit, 500)) } as never)) as unknown as { records: SyncRecord[] };
    return page.records.map((s) => strip<SyncRecord>(s));
  }

  /**
   * Retention: delete sync records that started before `before`, at most `max` per call. Sync
   * records are operational history, not evidence: provenance, signatures and imports are kept
   * in their own records and are never pruned. Returns how many were deleted.
   */
  async pruneSyncs(before: Date, max = 1000): Promise<number> {
    const page = (await this.#db.query({ collection: SYNCS, where: [{ field: "startedAt", lt: before.toISOString() }], limit: Math.max(1, Math.min(max, 5000)) } as never)) as unknown as { records: (SyncRecord & { id: string })[] };
    for (const r of page.records) await this.#db.collection(SYNCS).delete(r.id);
    return page.records.length;
  }

  /** Per-peer policy as the index reader needs it: which peers' imports are hidden, and which need local verification. */
  async readerPolicy(): Promise<ReaderPolicy> {
    const hidden = new Set<string>();
    const requireVerified = new Set<string>();
    const peers = new Map<string, PeerReadState>();
    for (const raw of await all<PeerRecord>(this.#db, PEERS)) {
      const p = migrate(raw);
      if (p.removedAt || !p.policy.visible) hidden.add(p.id);
      if (p.policy.requireLocalVerification) requireVerified.add(p.id);
      peers.set(p.id, { trust: p.trust!.state, legacy: p.policy.legacyUnsigned, keys: p.trust!.keys.map((k) => ({ kid: k.kid, status: k.status, fingerprint: k.fingerprint, ...(k.compromisedAt ? { compromisedAt: k.compromisedAt } : {}), ...(k.retiredAt ? { retiredAt: k.retiredAt } : {}), ...(k.revokedAt ? { revokedAt: k.revokedAt } : {}) })) });
    }
    return { hidden, requireVerified, peers };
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
        const negotiated = versions.includes(2) ? 2 : versions.includes(1) ? 1 : 0;
        let gate: Gate | null = null;
        if (i["protocol"] !== FEDERATION_PROTOCOL || !negotiated) {
          state = "incompatible";
          detail = `the peer speaks ${String(i["protocol"]).slice(0, 60)} versions ${json(versions).slice(0, 60)}; this installation reads ${FEDERATION_PROTOCOL} ${FEDERATION_VERSIONS.join(" or ")}`;
        } else if (net["id"] !== peer.networkId) {
          state = "identity-mismatch";
          detail = `the peer answered as network ${String(net["id"]).slice(0, 80)}, not the pinned ${peer.networkId}`;
        } else {
          gate = await this.#trustGate(peer, negotiated, i);
          if (!gate.proceed) ({ state, detail } = gate as { state: PeerState; detail: string });
          else {
            peer = await this.#load(peerId);
            cursor = peer.cursor;
          }
        }
        if (gate?.proceed) {
          protocolVersion = negotiated;
          if (typeof i["epoch"] === "string" && epoch && i["epoch"] !== epoch && cursor) {
            sync.cursorReset = "the peer's feed epoch changed";
            cursor = undefined;
          }
          epoch = typeof i["epoch"] === "string" ? i["epoch"].slice(0, 100) : epoch;
          if (typeof net["name"] === "string") peer.networkName = net["name"].slice(0, 100);
          // Pages: the cursor advances only after every record of a page is recorded.
          let rechecked = false;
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
            // The peer may rotate while this sync reads it. A record signed by a key this sync does
            // not know triggers one fresh identity check: a key accepted by it (operator-approved or
            // a linked rotation under policy) is used for this page; otherwise the sync stops here
            // without recording the page or advancing the cursor, so nothing is skipped.
            if (gate.proceed && gate.version === 2 && !rechecked && records.some((x) => isObj(x) && isObj(x["proof"]) && typeof x["proof"]["kid"] === "string" && !(gate as Extract<Gate, { proceed: true }>).keys.some((k) => k.kid === (x["proof"] as Record<string, unknown>)["kid"]))) {
              rechecked = true;
              const again = await this.#get(peer, "/v1/federation", authorization);
              if (!again.ok) {
                ({ state, detail } = again);
                break;
              }
              const g = await this.#trustGate(peer, 2, again.body);
              if (!g.proceed) {
                ({ state, detail } = g as { state: PeerState; detail: string });
                break;
              }
              gate = g;
              peer = await this.#load(peerId);
              sync.identityRechecked = true;
            }
            sync.pages++;
            for (const rec of records) await this.#receive(peer, rec, sync, gate);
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

  /**
   * Before any record is read: who is this network, and which of its keys does this installation
   * trust? Version 2 checks the signed identity document against the trust record; version 1 is
   * read only under the operator's explicit legacy policy, and never after the peer has signed.
   */
  async #trustGate(peer: PeerRecord, version: 1 | 2, info: Record<string, unknown>): Promise<Gate> {
    const at = this.#now().toISOString();
    const trust = peer.trust ?? NEW_TRUST;
    if (trust.state === "suspended") return { proceed: false, state: "trust-suspended", detail: "trust in this peer is suspended by the operator" };
    if (trust.state === "revoked") return { proceed: false, state: "trust-revoked", detail: "trust in this peer was revoked; approve a key to restore it" };
    if (version === 1) {
      const policy = peer.policy.legacyUnsigned;
      // A peer that has signed a record or presented a key this installation trusts has shown it
      // speaks version 2: offering only version 1 now is a downgrade, whatever was applied.
      if (trust.signedSince || trust.keys.length > 0) {
        const permitted = policy === "permit" && trust.legacyPermittedAt && trust.downgradeAt && trust.legacyPermittedAt >= trust.downgradeAt;
        if (!permitted) {
          if (!trust.downgradeAt) await this.#updateTrust(peer.id, (_p, t) => ((t.downgradeAt = at), t.history.push({ at, by: "sync", action: "downgrade.detected", detail: "the peer signed before and now offers only unsigned version 1" }), { trust: t, action: "trust.downgrade-detected" }), "sync").catch(() => undefined);
          return { proceed: false, state: "downgrade-refused", detail: "this peer signed its records before and now offers only unsigned version 1: refused. If its operator confirms a deliberate downgrade, permit unsigned records explicitly." };
        }
      }
      if (policy === "refuse") return { proceed: false, state: "unsigned-peer", detail: "the peer offers only unsigned version 1 and this installation requires signatures (legacyUnsigned: refuse)" };
      return { proceed: true, version: 1, keys: [], legacy: policy };
    }
    const chk = checkIdentityDocument(info["identity"], peer.networkId);
    if (!chk.ok) return { proceed: false, state: "invalid-response", detail: `identity document: ${chk.reason}` };
    if (isObj(info["signing"]) && info["signing"]["state"] === "unavailable") return { proceed: false, state: "signing-unavailable", detail: `the peer cannot sign: ${String(info["signing"]["detail"] ?? "").slice(0, 200)}` };
    const r = evaluateIdentity(trust, chk.doc, peer.policy, at);
    if (json(r.trust) !== json(trust)) {
      await this.#updateTrust(peer.id, () => ({ trust: r.trust, action: r.proceed ? "trust.identity-accepted" : `trust.${r.state}`, ...(r.detail ? { detail: { detail: r.detail.slice(0, 300) } } : {}) }), "sync");
    }
    if (!r.proceed) return { proceed: false, state: r.state, detail: r.detail ?? r.state };
    if (r.firstTrust) await this.#saveCursor(peer.id, undefined);
    return { proceed: true, version: 2, keys: r.trust.keys, identitySeq: chk.doc.seq };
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

  /** Keep a refused record for review; the accepted state of the import is never changed by it. */
  async #reject(peer: PeerRecord, raw: unknown, sync: SyncRecord, code: string, reason: string, kid?: string): Promise<void> {
    sync.counts.rejected++;
    const at = this.#now().toISOString();
    const rid = isObj(raw) && typeof raw["id"] === "string" && REMOTE_ID.test(raw["id"]) ? raw["id"] : `invalid:${sha(json(raw ?? null).slice(0, 100_000)).slice(0, 16)}`;
    const id = this.#importId(peer.id, rid);
    const size = json(raw ?? null).length;
    const rejection = { at, code, reason: reason.slice(0, 300), ...(isObj(raw) && typeof raw["revision"] === "string" ? { revision: String(raw["revision"]).slice(0, 100) } : {}), ...(kid ? { kid: kid.slice(0, 100) } : {}), ...(size <= 64 * 1024 ? { record: raw } : {}) };
    for (let attempt = 0; attempt < 3; attempt++) {
      const prior = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
      try {
        // A rejected update leaves what was applied in place.
        await this.#saveImport(prior, prior ? { rejection } : { id, peerId: peer.id, networkId: peer.networkId, remotePublicationId: rid, status: "rejected", rejection, firstSeenAt: at, history: [] }, { action: "rejected", ...(rejection.revision ? { revision: rejection.revision } : {}), detail: `${code}: ${reason}`.slice(0, 300) });
        return;
      } catch (e) {
        if (!isPrecondition(e)) return;
      }
    }
  }

  /** Receiving steps 3-4: the trusted key named by the proof, and the signature over the canonical record. */
  #verifySignature(raw: unknown, gate: Extract<Gate, { proceed: true }>, at: string): { ok: true; signature: ImportSignature } | { ok: false; code: string; reason: string; kid?: string } {
    let proof: RecordProof;
    try {
      proof = recordProof(raw);
    } catch (e) {
      if (e instanceof SignatureError) return e.code === "unsigned" ? { ok: false, code: "unsigned-record", reason: "an unsigned record in a signed (version 2) exchange: refused, never accepted as unsigned" } : { ok: false, code: e.code, reason: e.message };
      throw e;
    }
    const key = gate.keys.find((k) => k.kid === proof.kid);
    if (!key) return { ok: false, code: "key-unknown", reason: `signed by ${proof.kid}, a key this installation does not know for the peer`, kid: proof.kid };
    if (key.status !== "trusted") return { ok: false, code: `key-${key.status}`, reason: `signed by ${key.kid}, which is ${key.status} here${key.compromisedAt ? ` since ${key.compromisedAt}` : ""}: new records signed by it are refused`, kid: key.kid };
    let valid = false;
    try {
      valid = verifyRecord(raw as Record<string, unknown>, key.publicKey);
    } catch (e) {
      return { ok: false, code: e instanceof SignatureError ? e.code : "invalid-signature", reason: (e as Error).message.slice(0, 200), kid: key.kid };
    }
    if (!valid) return { ok: false, code: "invalid-signature", reason: `the signature by ${key.kid} does not match the record's content (altered in transit or by an intermediary, or signed by another key)`, kid: key.kid };
    const r = raw as Record<string, unknown>;
    return { ok: true, signature: { kid: key.kid, alg: proof.alg, fingerprint: key.fingerprint, sig: proof.sig, digest: signedDigest(r), revision: String(r["revision"]), receivedAt: at, protocolVersion: 2, ...(gate.identitySeq ? { identitySeq: gate.identitySeq } : {}) } };
  }

  /**
   * Record one received record: verify (signature, schema, revision, order), then apply the
   * operator's policy. Idempotent by revision; never throws for bad input (it is recorded as
   * rejected and kept for review).
   */
  async #receive(peer: PeerRecord, raw: unknown, sync: SyncRecord, gate: Gate | null): Promise<void> {
    sync.counts.received++;
    const at = this.#now().toISOString();
    if (!gate?.proceed) return;
    let signature: ImportSignature | undefined;
    if (gate.version === 2) {
      const v = this.#verifySignature(raw, gate, at);
      if (!v.ok) return this.#reject(peer, raw, sync, v.code, v.reason, v.kid);
      signature = v.signature;
    }
    const reason = checkRecord(raw, peer.networkId, this.limits);
    if (reason) return this.#reject(peer, raw, sync, "schema", reason, signature?.kid);
    if (!revisionMatches(raw as FederationRecord)) return this.#reject(peer, raw, sync, "revision-mismatch", "the revision is not the digest of the record's content", signature?.kid);
    const rec = raw as FederationRecord;
    const id = this.#importId(peer.id, rec.id);
    for (let attempt = 0; attempt < 3; attempt++) {
      const prior = (await this.#db.collection(IMPORTS).get(id)) as (ImportRecord & { __version: number }) | null;
      try {
        if (prior?.applied?.revision === rec.revision) {
          // The same content, now signed: record the signature evidence; nothing else changes.
          if (signature && (!prior.signature || HIDDEN_SIGNATURE_CLASSES.has(classifySignature(prior.signature, peer.trust?.keys ?? [])))) await this.#upgradeSignature(peer, prior, signature);
          sync.counts.unchanged++;
          return;
        }
        if (prior?.pending?.revision === rec.revision || (prior?.status === "ignored" && prior.lifecycle === rec.lifecycle)) {
          if (signature && prior.pending?.revision === rec.revision && !prior.pendingSignature) await this.#saveImport(prior, { pendingSignature: signature }, { action: "signature-recorded", revision: rec.revision });
          sync.counts.unchanged++;
          return;
        }
        // Order: a revision older than the one recorded never replaces it (a replayed or reordered
        // record, validly signed or not). The same time with other content is the peer's own
        // later statement (its checks or claims changed): it is signed, so it is accepted.
        const known = prior?.pending ?? prior?.applied;
        if (known && rec.updatedAt < known.updatedAt) {
          return this.#reject(peer, raw, sync, "replayed-or-stale", `revision ${rec.revision.slice(0, 20)} (${rec.updatedAt}) is older than the revision already recorded (${known.updatedAt})`, signature?.kid);
        }
        // Undoing a withdrawal needs a strictly newer statement: same-time content is a replay.
        if (known?.lifecycle === "withdrawn" && rec.lifecycle !== "withdrawn" && rec.updatedAt <= known.updatedAt) {
          return this.#reject(peer, raw, sync, "replayed-or-stale", `revision ${rec.revision.slice(0, 20)} (${rec.updatedAt}) would undo a withdrawal recorded at ${known.updatedAt}; a republication must be newer`, signature?.kid);
        }
        if (prior?.localHold) {
          await this.#saveImport(prior, { pending: rec, ...(signature ? { pendingSignature: signature } : {}) }, { action: "held-locally", revision: rec.revision });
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
        const policyDecision = lifecycleOnly ? "apply" : isNew ? (rec.lifecycle !== "active" ? "ignore" : peer.policy.newPublications === "automatic" ? "apply" : peer.policy.newPublications === "review" ? "hold" : "ignore") : peer.policy.updates === "automatic" ? "apply" : "hold";
        // Quarantine: an unsigned record is never applied by policy alone; the operator reviews each
        // one. (A withdrawal still applies: it only removes.)
        const decision = gate.legacy === "quarantine" && !signature && policyDecision === "apply" && !lifecycleOnly ? "hold" : policyDecision;
        const fresh = prior ?? ({ id, peerId: peer.id, networkId: peer.networkId, remotePublicationId: rec.id, status: "pending-review", firstSeenAt: at, history: [] } as unknown as ImportRecord);
        if (decision === "ignore") {
          await this.#saveImport(prior, { ...(prior ? {} : fresh), status: "ignored", lifecycle: rec.lifecycle, ...(rec.resource ? { remoteResourceId: rec.resource.id } : {}) }, { action: "ignored", revision: rec.revision, detail: rec.lifecycle !== "active" ? `not imported: ${rec.lifecycle}` : "policy: newPublications=ignore" });
          sync.counts.ignored++;
        } else if (decision === "hold") {
          await this.#saveImport(prior, { ...(prior ? {} : fresh), status: prior?.applied ? "applied" : "pending-review", pending: rec, ...(signature ? { pendingSignature: signature } : { pendingSignature: undefined as never }), ...(rec.resource ? { remoteResourceId: rec.resource.id } : {}) }, { action: "held-for-review", revision: rec.revision });
          sync.counts.held++;
        } else {
          const before = prior?.lifecycle;
          await this.#apply(peer, prior ?? null, rec, "sync", fresh, signature, gate.legacy);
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
   * Receiving step 8: this installation's check of the signature, in the append-only verification
   * ledger (dimension "provenance"). It is B's evidence that A's key signed these bytes: no label,
   * no ranking signal, and nothing about whether the content is true.
   */
  async #signatureEvidence(peer: PeerRecord, imp: ImportRecord, sig: ImportSignature, resourceId: string): Promise<void> {
    await this.#ledger
      .recordVerification(
        {
          resourceId,
          dimension: "provenance",
          target: "federation:signature",
          outcome: "verified",
          method: "search.verify.federation-signature",
          verifier: { kind: "protocol-probe", id: "appport-search", adapter: "federation-signature", adapterVersion: "1", originalId: `${peer.baseUrl}/v1/federation/publications/${imp.remotePublicationId}` },
          checkedAt: sig.receivedAt,
          evidence: { kind: "federation-signature", digest: sig.digest, data: { networkId: peer.networkId, peerId: peer.id, remotePublicationId: imp.remotePublicationId, revision: sig.revision, kid: sig.kid, alg: sig.alg, fingerprint: sig.fingerprint, sig: sig.sig, receivedAt: sig.receivedAt, ...(sig.identitySeq ? { identitySeq: sig.identitySeq } : {}) } },
        },
        PUBLIC,
        { idempotencyKey: `fedsig:${peer.id}:${imp.remotePublicationId}:${sig.revision}:${sig.kid}` },
      )
      .catch(() => undefined);
  }

  /** A record received unsigned earlier arrives signed with the same revision. */
  /**
   * The same revision arrives signed by a trusted key, where the import was unsigned (legacy) or
   * signed by a key no longer trusted. The import's signature and the ledger's provenance
   * statement are restated; the earlier evidence stays in the ledger's history.
   */
  async #upgradeSignature(peer: PeerRecord, prior: ImportRecord & { __version?: number }, sig: ImportSignature): Promise<void> {
    const was = prior.signature ? `${prior.signature.kid}` : "unsigned";
    const saved = await this.#saveImport(prior, { signature: sig, legacy: undefined as never }, { action: "signature-upgrade", revision: sig.revision, detail: `${was} → signed by ${sig.kid}` });
    const rec = saved.applied;
    if (saved.resourceId && rec?.resource) {
      const r = rec.resource;
      await this.#ledger
        .observe(
          {
            source: { kind: "federation" as const, id: peer.id, ...FEDERATION_SOURCE, originalId: `${peer.baseUrl}/v1/federation/publications/${rec.id}` },
            network: "web",
            visibility: { scope: "public" },
            resourceType: r.type as ResourceType,
            identifiers: [{ scheme: "federation-ref" as const, value: `${peer.networkId}/${r.id}` }],
            basis: "declared",
            observedAt: sig.receivedAt,
            retrievedAt: sig.receivedAt,
            statements: [{ predicate: "federation.provenance", value: { ...this.#provenance(peer, rec, sig.receivedAt, sig), remoteResourceId: r.id, canonicalUrl: r.canonicalUrl, origin: r.origin, protocol: r.protocol } }],
            idempotencyKey: `federation:${peer.id}:${rec.id}:${rec.revision}:sig:${sig.kid}`,
          },
          { authority: { networkId: peer.networkId } },
        )
        .catch(() => undefined);
    }
    if (saved.resourceId) await this.#signatureEvidence(peer, saved, sig, saved.resourceId);
    await this.#markSigned(peer.id, sig.receivedAt);
  }

  /** From the first accepted signed record on, an unsigned offer from this peer is a downgrade. */
  async #markSigned(peerId: string, at: string): Promise<void> {
    const p = await this.#load(peerId).catch(() => null);
    if (!p || p.trust?.signedSince) return;
    await this.#updateTrust(peerId, (_p, t) => ((t.signedSince ??= at), { trust: t, action: "trust.signed-since" }), "sync").catch(() => undefined);
  }

  /**
   * Record a remote publication in the ledger as this installation's import of it. A separate
   * resource under the peer network's authority: it cannot resolve to or attach to anything local.
   */
  #provenance(peer: PeerRecord, rec: FederationRecord, at: string, signature: ImportSignature | undefined) {
    return {
      networkId: peer.networkId,
      networkName: rec.network.name.slice(0, 100),
      peerId: peer.id,
      peerName: peer.name,
      peerBaseUrl: peer.baseUrl,
      remotePublicationId: rec.id,
      revision: rec.revision,
      sequence: rec.sequence,
      lifecycle: rec.lifecycle,
      receivedAt: at,
      // What this installation checked about the signature; publisher and content claims stay the peer's.
      signature: signature ? { state: "verified-by-this-installation", kid: signature.kid, fingerprint: signature.fingerprint, alg: signature.alg, receivedAt: signature.receivedAt, protocolVersion: 2 } : { state: "unsigned", protocolVersion: 1 },
    };
  }

  async #apply(peer: PeerRecord, prior: (ImportRecord & { __version?: number }) | null, rec: FederationRecord, how: string, fresh?: ImportRecord, signature?: ImportSignature, legacy?: string): Promise<ImportRecord> {
    const at = this.#now().toISOString();
    const net = peer.networkId;
    const ref = (rid: string) => ({ scheme: "federation-ref" as const, value: `${net}/${rid}` });
    const authority = { networkId: net };
    const base = prior ? strip<ImportRecord>(prior) : fresh!;
    let resourceId = base.resourceId;
    const capabilityResources = { ...(base.capabilityResources ?? {}) };
    const source = { kind: "federation" as const, id: peer.id, ...FEDERATION_SOURCE, originalId: `${peer.baseUrl}/v1/federation/publications/${rec.id}` };
    const provenance = this.#provenance(peer, rec, at, signature);

    if (rec.lifecycle !== "withdrawn" && rec.resource) {
      const r = rec.resource;
      // Only predicates this import itself wrote from the peer's claims may be retracted. The
      // receiver's own federation.* statements (provenance, publisher, remote verification) are
      // never retractable by the peer: dropping a claim key must not strip provenance.
      const priorClaims = Object.keys(base.applied?.resource?.claims ?? {}).filter((k) => !NOT_EXPORTED.test(k));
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
        const priorCapClaims = Object.keys(base.applied?.capabilities?.find((x) => x.id === c.id)?.claims ?? {}).filter((k) => !NOT_EXPORTED.test(k));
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

    // A withdrawal keeps the last content for history but takes the tombstone's time, so a replay
    // of the earlier active record is older than what is known and is refused, not resurrected.
    const keep: FederationRecord | undefined = rec.lifecycle === "withdrawn" ? (base.applied ? { ...base.applied, lifecycle: "withdrawn", revision: rec.revision, sequence: rec.sequence, ...(rec.updatedAt ? { updatedAt: rec.updatedAt } : {}) } : undefined) : rec;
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
        ...(signature ? { signature, legacy: undefined as never } : { signature: undefined as never, legacy: { protocolVersion: 1, receivedAt: at, policy: legacy ?? "permit" } }),
        pendingSignature: undefined as never,
      },
      { action: base.applied ? (base.applied.lifecycle !== rec.lifecycle ? `lifecycle:${rec.lifecycle}` : "updated") : "imported", revision: rec.revision, detail: how },
    );

    if (signature && resourceId) await this.#signatureEvidence(peer, saved, signature, resourceId);
    if (signature) await this.#markSigned(peer.id, at);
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

