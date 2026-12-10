import { createFeltDB, type AtomicTransactionScope } from "@feltdb/core";
import {
  authorityKeys,
  digest,
  identifierKey,
  isStrong,
  newId,
  normalizeIdentifiers,
  scopeKeyOf,
  weakKey,
  withinAuthority,
  type Authority,
} from "./identifiers.js";
import {
  NETWORKS,
  RESOURCE_TYPES,
  VERIFICATION_DIMENSIONS,
  VERIFICATION_OUTCOMES,
  ASSOCIATION_KINDS,
  type AssociationRecord,
  type IdentifierInput,
  type IdentifierRecord,
  type LifecycleEvent,
  type ObservationInput,
  type ObservationRecord,
  type PublisherInput,
  type PublisherRecord,
  type RegistrationRecord,
  type RegistrationEvent,
  type RelationshipKind,
  type RelationshipRecord,
  type ResourceRecord,
  type ResourceStatus,
  type ResourceType,
  type SourceRef,
  type StatementRecord,
  type VerificationInput,
  type VerificationRecord,
  type Viewer,
  type ChangeRecord,
} from "./model.js";
import { summarizeEvidence, type EvidenceSummary } from "./evidence.js";
import { normalizeOrigin } from "./identifiers.js";

type FeltDB = ReturnType<typeof createFeltDB>;
type Tx = AtomicTransactionScope;
type Stored<T> = T & { __version?: number };
type Where = { field: string; eq?: unknown; in?: readonly unknown[]; lte?: unknown; gte?: unknown };

export type LedgerErrorCode = "NOT_FOUND" | "INVALID_INPUT" | "CONFLICT" | "TOO_LARGE" | "FORBIDDEN";

export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const C = {
  changes: "changes",
  resources: "resources",
  identifiers: "identifiers",
  weak: "weak_identifiers",
  observations: "observations",
  statements: "statements",
  relationships: "relationships",
  verifications: "verifications",
  events: "lifecycle_events",
  publishers: "publishers",
  candidates: "duplicate_candidates",
  registrations: "registrations",
  registrationEvents: "registration_events",
  associations: "associations",
  originProofs: "origin_proofs",
} as const;

/** Schemes whose authority is an origin (see identifierAuthority). */
function originOf(id: IdentifierInput): string | null {
  if (id.scheme === "publisher-ref" || id.scheme === "federation-ref" || id.scheme === "mcp-registry-name" || !isStrong(id.scheme)) return null;
  try {
    return new URL(id.value).origin;
  } catch {
    return null;
  }
}

/**
 * Proof, recorded by an ownership checker, that a publisher controlled an origin. One current
 * record per (publisher, origin); each change is kept in its bounded history. The registration
 * boundary reads it; nothing else grants it.
 */
export interface OriginProofRecord {
  id: string;
  publisherId: string;
  origin: string;
  status: "verified" | "failed" | "revoked";
  method: string;
  checkedAt: string;
  expiresAt?: string;
  /** Who recorded it: the checker (e.g. "publication-ownership"), never the publisher's claim. */
  recordedBy: string;
  evidence?: Record<string, unknown>;
  history: { status: string; method: string; checkedAt: string; expiresAt?: string; recordedBy: string; reason?: string }[];
}

/** Hard cap on records read for one resource view. Exceeding it is an error, never a silent truncation. */
const MAX_READ = 10_000;
const MAX_ATTEMPTS = 8;

export interface LedgerOptions {
  /** An open FeltDB instance. The ledger never closes an instance it was given. */
  db?: FeltDB;
  /** Otherwise: a directory for a durable local store, or "memory" for tests. */
  path?: string | "memory";
  namespace?: string;
  now?: () => Date;
}

export interface DuplicateCandidate {
  resourceId: string;
  otherResourceId: string;
  reason: { scheme: string; value: string };
}

export interface ObserveOptions {
  /** Record only if the identifiers resolve to an existing resource; otherwise throw NOT_FOUND and write nothing. */
  requireExisting?: boolean;
  /**
   * Publishing guard: the resource must be unregistered (and becomes registered to this
   * publisher) or already registered to it. Otherwise FORBIDDEN and nothing is written.
   */
  registrant?: string;
  /**
   * What the caller actually retrieved the content from (or who submitted it). When given,
   * only strong identifiers within it may resolve to or claim a resource; the rest are kept
   * as declared identifiers. Callers that record untrusted content must pass it.
   */
  authority?: Authority;
}

/**
 * Relationship kinds that assert something about the target's authority over, or ownership
 * of, the source. Under an authority they never reach a target outside it.
 */
const AUTHORITY_KINDS: ReadonlySet<RelationshipKind> = new Set(["published_by", "belongs_to", "implements", "exposes"] as RelationshipKind[]);

export interface ObserveResult {
  observationId: string;
  outcome: ObservationRecord["outcome"];
  resourceId?: string;
  conflictCandidates?: string[];
  /** True when an idempotency key matched an earlier observation and nothing was written. */
  replayed: boolean;
  /** True when this observation created the publisher registration. */
  registered?: boolean;
  duplicateCandidates: DuplicateCandidate[];
  relationships: { kind: RelationshipKind; to: string; targetCreated: boolean }[];
  unresolvedRelationships: { kind: RelationshipKind; candidates: string[]; reason?: string }[];
}

export interface Claim {
  value: unknown;
  basis: StatementRecord["basis"];
  source: SourceRef;
  sourceKey: string;
  observedAt: string;
  observationId: string;
  /** The source's ownership of the resource was verified and is current. */
  ownerVerified: boolean;
}

export interface ResourceView {
  resource: ResourceRecord;
  /** Present when the requested id was merged into this resource. */
  resolvedFrom?: string;
  identifiers: IdentifierInput[];
  /** Current claims per predicate: the latest non-retracted statement from each source. */
  claims: Record<string, Claim[]>;
  /** One deterministic display value per predicate, chosen from `claims`. All claims remain available. */
  display: Record<string, unknown>;
  relationships: {
    outgoing: Pick<RelationshipRecord, "kind" | "to" | "basis" | "sourceKey" | "observedAt" | "observationId">[];
    incoming: Pick<RelationshipRecord, "kind" | "from" | "basis" | "sourceKey" | "observedAt" | "observationId">[];
  };
  evidence: EvidenceSummary;
  /** Latest observedAt among observations of this resource, derived (not stored). Absent if only referenced. */
  lastObservedAt?: string;
  /** The point in time this view describes. */
  asOf: string;
}

function strip<T>(record: Stored<T> | null | undefined): T | null {
  if (!record) return null;
  const { __version: _v, __versionToken: _t, ...rest } = record as Record<string, unknown>;
  return rest as T;
}

function sourceKeyOf(source: SourceRef): string {
  return `${source.kind}:${source.id}`;
}

function isPrecondition(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "PRECONDITION_FAILED" || code === "CONFLICT";
}

function assertIso(value: string, field: string): void {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new LedgerError("INVALID_INPUT", `${field} must be an ISO-8601 timestamp`);
  }
}

/**
 * The authoritative resource ledger.
 *
 * Append-only for observations, statements, relationships, verifications and
 * lifecycle events. Resources and identifiers change only through guarded,
 * atomic transactions.
 */
export class ResourceLedger {
  readonly db: FeltDB;
  readonly #owned: boolean;
  readonly #now: () => Date;

  constructor(options: LedgerOptions = {}) {
    this.#now = options.now ?? (() => new Date());
    if (options.db) {
      this.db = options.db;
      this.#owned = false;
    } else {
      const namespace = options.namespace ?? "appport-search";
      this.db =
        options.path === "memory"
          ? createFeltDB({ namespace, memory: true })
          : createFeltDB({ namespace, path: options.path ?? "./.feltdb/appport-search" });
      this.#owned = true;
    }
    this.#declareIndexes();
  }

  /**
   * Hash indexes on the fields every resource read filters by. Without them each read scans
   * its whole collection, so projecting N resources costs O(N^2). An index is a projection
   * FeltDB maintains from the same records: results are identical, only the plan changes.
   * Declaring one that exists (another ledger on the same store) is a no-op.
   */
  #declareIndexes(): void {
    const declare: [string, string][] = [
      [C.identifiers, "resourceId"],
      [C.weak, "key"],
      [C.observations, "resourceId"],
      [C.statements, "resourceId"],
      [C.relationships, "from"],
      [C.relationships, "to"],
      [C.verifications, "resourceId"],
      [C.verifications, "fingerprint"],
      [C.events, "resourceId"],
      [C.associations, "a"],
      [C.candidates, "resourceId"],
      [C.candidates, "otherResourceId"],
      [C.associations, "b"],
      [C.registrationEvents, "resourceId"],
    ];
    for (const [collection, field] of declare) {
      const c = (this.db as unknown as { collection(name: string): { createIndex?(config: { name: string; type: "hash"; field: string }): void; listIndexes?(): { name: string }[] } }).collection(collection);
      const name = `${collection}_${field}`;
      try {
        if (c.listIndexes?.().some((i) => i.name === name)) continue;
        c.createIndex?.({ name, type: "hash", field });
      } catch (error) {
        if (!/exist/i.test((error as Error).message)) throw error;
      }
    }
  }

  async close(): Promise<void> {
    const db = this.db as unknown as { close?: () => Promise<void> };
    if (this.#owned) await db.close?.();
  }

  // ---------------------------------------------------------------- reads

  async #get<T>(collection: string, id: string): Promise<Stored<T> | null> {
    return (await this.db.collection(collection).get(id)) as Stored<T> | null;
  }

  async #queryAll<T>(collection: string, where: Where[], cap = MAX_READ): Promise<Stored<T>[]> {
    const out: Stored<T>[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.db.query({ collection, where, limit: 1000, ...(cursor ? { cursor } : {}) } as never);
      out.push(...(page.records as Stored<T>[]));
      if (out.length > cap) {
        throw new LedgerError("TOO_LARGE", `more than ${cap} ${collection} records matched; refine the read`);
      }
      if (page.exhausted || !page.nextCursor) return out;
      cursor = page.nextCursor;
    }
  }

  #scopeKeys(viewer: Viewer): string[] {
    const keys = viewer.scopes.map(scopeKeyOf);
    if (keys.length === 0) throw new LedgerError("INVALID_INPUT", "viewer has no scopes");
    return keys;
  }

  /** Read a resource the viewer may see, following merges. Invisible and absent are indistinguishable. */
  async #visibleResource(resourceId: string, viewer: Viewer): Promise<{ resource: Stored<ResourceRecord>; resolvedFrom?: string }> {
    const scopes = new Set(this.#scopeKeys(viewer));
    let current = await this.#get<ResourceRecord>(C.resources, resourceId);
    let hops = 0;
    while (current && current.status === "merged" && current.mergedInto) {
      if (++hops > 32) throw new LedgerError("CONFLICT", "merge chain too long");
      current = await this.#get<ResourceRecord>(C.resources, current.mergedInto);
    }
    if (!current || !scopes.has(current.scopeKey)) throw new LedgerError("NOT_FOUND", "resource not found");
    return current.id === resourceId ? { resource: current } : { resource: current, resolvedFrom: resourceId };
  }

  /** Follow merges without a viewer: internal use only, after scope has been established. */
  async #canonical(resourceId: string): Promise<string> {
    let id = resourceId;
    for (let hops = 0; hops < 32; hops++) {
      const r = await this.#get<ResourceRecord>(C.resources, id);
      if (!r || r.status !== "merged" || !r.mergedInto) return id;
      id = r.mergedInto;
    }
    throw new LedgerError("CONFLICT", "merge chain too long");
  }

  async findByIdentifier(viewer: Viewer, type: ResourceType, identifier: IdentifierInput): Promise<string | null> {
    const [normalized] = normalizeIdentifiers([identifier]);
    if (!normalized || !isStrong(normalized.scheme)) {
      throw new LedgerError("INVALID_INPUT", "lookup requires a strong identifier");
    }
    for (const scopeKey of this.#scopeKeys(viewer)) {
      const rec = await this.#get<IdentifierRecord>(C.identifiers, identifierKey(scopeKey, type, normalized));
      if (rec) return this.#canonical(rec.resourceId);
    }
    return null;
  }

  // ---------------------------------------------------------------- publishers

  async createPublisher(input: PublisherInput): Promise<PublisherRecord> {
    if (!input.name?.trim()) throw new LedgerError("INVALID_INPUT", "publisher name is required");
    if (input.kind !== undefined && input.kind !== "individual" && input.kind !== "organization") throw new LedgerError("INVALID_INPUT", "publisher kind is individual or organization");
    if (input.kind === "organization" && !input.organizationId) throw new LedgerError("INVALID_INPUT", "an organization publisher needs an organizationId");
    const record: PublisherRecord = {
      ...input,
      id: newId("pub", this.#now()),
      scopeKey: scopeKeyOf(input.visibility),
      status: "active",
      createdAt: this.#now().toISOString(),
    };
    await this.db.collection(C.publishers).insert(record, record.id, { requireAbsent: true });
    return record;
  }

  async getPublisher(id: string, viewer: Viewer): Promise<PublisherRecord> {
    const rec = strip(await this.#get<PublisherRecord>(C.publishers, id));
    if (!rec || !this.#scopeKeys(viewer).includes(rec.scopeKey)) throw new LedgerError("NOT_FOUND", "publisher not found");
    return rec;
  }

  // ---------------------------------------------------------------- observations

  #validate(input: ObservationInput): void {
    if (!RESOURCE_TYPES.includes(input.resourceType)) throw new LedgerError("INVALID_INPUT", "unknown resourceType");
    if (!NETWORKS.includes(input.network)) throw new LedgerError("INVALID_INPUT", "unknown network");
    if (!["declared", "extracted", "observed"].includes(input.basis)) throw new LedgerError("INVALID_INPUT", "unknown basis");
    if (!input.source?.kind || !input.source.id || !input.source.adapter || !input.source.adapterVersion) {
      throw new LedgerError("INVALID_INPUT", "source.kind, id, adapter and adapterVersion are required");
    }
    assertIso(input.observedAt, "observedAt");
    if (input.retrievedAt) assertIso(input.retrievedAt, "retrievedAt");
    for (const s of input.statements ?? []) {
      if (!s.predicate || typeof s.predicate !== "string") throw new LedgerError("INVALID_INPUT", "statement predicate is required");
    }
  }

  /**
   * Record an observation and resolve it to a resource.
   *
   * 0 strong identifier matches -> a new resource; 1 -> attach; more than 1 ->
   * identity conflict: the observation is kept, nothing is attached, the
   * candidates are reported. Weak identifiers only produce duplicate candidates.
   */
  async observe(input: ObservationInput, options: ObserveOptions = {}): Promise<ObserveResult> {
    this.#validate(input);
    let identifiers: IdentifierInput[];
    try {
      identifiers = normalizeIdentifiers(input.identifiers ?? []);
    } catch (error) {
      throw new LedgerError("INVALID_INPUT", (error as Error).message);
    }
    if (!identifiers.some((i) => isStrong(i.scheme))) {
      throw new LedgerError("INVALID_INPUT", "an observation needs at least one strong identifier");
    }
    let declared: IdentifierInput[] = [];
    // The registration identity boundary: one rule for every caller (REST, AppPort, CLI and
    // the library). A registrant speaks only for its own namespace and its proven origins.
    if (options.registrant) options = { ...options, authority: await this.#registrationAuthority(input, identifiers, options) };
    if (options.authority) {
      const keys = authorityKeys(options.authority);
      declared = identifiers.filter((i) => isStrong(i.scheme) && !withinAuthority(i, keys));
      identifiers = identifiers.filter((i) => !isStrong(i.scheme) || withinAuthority(i, keys));
      if (!identifiers.some((i) => isStrong(i.scheme))) {
        throw new LedgerError("INVALID_INPUT", `no identifier is within the content's authority (${[...keys].join(", ")}); declared identifiers never establish identity`);
      }
    }
    const sourceKey = sourceKeyOf(input.source);
    // An idempotency key is scoped: the same key in another visibility scope is a different
    // observation, never a replay of (and never a way to learn) one recorded elsewhere.
    // Public ids keep their original form.
    const obsScopeKey = scopeKeyOf(input.visibility);
    const observationId = input.idempotencyKey
      ? `obs_${digest(obsScopeKey === "public" ? [sourceKey, input.idempotencyKey] : [sourceKey, obsScopeKey, input.idempotencyKey])}`
      : newId("obs", this.#now());

    for (let attempt = 1; ; attempt++) {
      if (input.idempotencyKey) {
        const prior = strip(await this.#get<ObservationRecord>(C.observations, observationId));
        if (prior && prior.scopeKey !== obsScopeKey) throw new LedgerError("CONFLICT", "idempotency key already used in another scope");
        if (prior) return this.#replay(prior);
      }
      try {
        return await this.#observeOnce(input, identifiers, sourceKey, observationId, options, declared);
      } catch (error) {
        // A concurrent writer claimed an identifier or changed a record we read: resolve again.
        if (isPrecondition(error) && attempt < MAX_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, Math.random() * 5 * attempt));
          continue;
        }
        throw error;
      }
    }
  }

  #replay(prior: ObservationRecord): ObserveResult {
    return {
      observationId: prior.id,
      outcome: prior.outcome,
      ...(prior.resourceId ? { resourceId: prior.resourceId } : {}),
      ...(prior.conflictCandidates ? { conflictCandidates: prior.conflictCandidates } : {}),
      replayed: true,
      duplicateCandidates: [],
      relationships: [],
      unresolvedRelationships: [],
    };
  }

  /**
   * Resolve strong identifiers to existing resources. Returns the identifier records
   * read (to fence the transaction on) and the keys that are still unclaimed.
   */
  async #resolve(scopeKey: string, type: ResourceType, identifiers: IdentifierInput[]) {
    const read: Stored<IdentifierRecord>[] = [];
    const unclaimed: { key: string; identifier: IdentifierInput }[] = [];
    const resources = new Set<string>();
    for (const identifier of identifiers.filter((i) => isStrong(i.scheme))) {
      const key = identifierKey(scopeKey, type, identifier);
      const rec = await this.#get<IdentifierRecord>(C.identifiers, key);
      if (rec) {
        read.push(rec);
        resources.add(await this.#canonical(rec.resourceId));
      } else {
        unclaimed.push({ key, identifier });
      }
    }
    return { read, unclaimed, resources: [...resources].sort() };
  }

  async #observeOnce(
    input: ObservationInput,
    identifiers: IdentifierInput[],
    sourceKey: string,
    observationId: string,
    options: ObserveOptions,
    declared: IdentifierInput[] = [],
  ): Promise<ObserveResult> {
    const authorityKeySet = options.authority ? authorityKeys(options.authority) : null;
    const now = this.#now().toISOString();
    const scopeKey = scopeKeyOf(input.visibility);
    const type = input.resourceType;
    const main = await this.#resolve(scopeKey, type, identifiers);
    if (options.requireExisting && main.resources.length === 0) {
      throw new LedgerError("NOT_FOUND", "no existing resource matches these identifiers; nothing was recorded");
    }

    const writes: ((tx: Tx) => void)[] = [];
    const fence = (records: Stored<{ id: string }>[], collection: string) => {
      for (const r of records) {
        if (typeof r.__version === "number") {
          writes.push((tx) => tx.require({ collection, id: r.id, ifVersion: r.__version } as never));
        }
      }
    };
    fence(main.read, C.identifiers);

    const result: ObserveResult = {
      observationId,
      outcome: "created",
      replayed: false,
      duplicateCandidates: [],
      relationships: [],
      unresolvedRelationships: [],
    };

    const observation: ObservationRecord = {
      id: observationId,
      outcome: "created",
      source: input.source,
      sourceKey,
      network: input.network,
      visibility: input.visibility,
      scopeKey,
      resourceType: type,
      identifiers,
      ...(declared.length ? { declaredIdentifiers: declared } : {}),
      ...(options.authority
        ? { authority: { ...(options.authority.origins?.length ? { origins: [...options.authority.origins] } : {}), ...(options.authority.publisherId ? { publisherId: options.authority.publisherId } : {}), ...(options.authority.networkId ? { networkId: options.authority.networkId } : {}) } }
        : {}),
      basis: input.basis,
      observedAt: input.observedAt,
      retrievedAt: input.retrievedAt ?? input.observedAt,
      recordedAt: now,
      ...(input.content ? { content: input.content } : {}),
      ...(input.rights ? { rights: input.rights } : {}),
      statements: input.statements ?? [],
      retracts: input.retracts ?? [],
      relationships: input.relationships ?? [],
      ...(input.protocol ? { protocol: input.protocol } : {}),
      ...(input.discovery ? { discovery: input.discovery } : {}),
    };

    if (main.resources.length > 1) {
      observation.outcome = "conflict";
      observation.conflictCandidates = main.resources;
      await this.db.transaction(async (tx) => {
        for (const w of writes) w(tx);
        tx.collection(C.observations).set(observationId, observation, { requireAbsent: true });
      });
      return { ...result, outcome: "conflict", conflictCandidates: main.resources };
    }

    // Claims staged in this transaction, so relationship targets can reuse them.
    const staged = new Map<string, string>();
    const stageResource = (resourceType: ResourceType): string => {
      const id = newId("res", this.#now());
      const resource: ResourceRecord = {
        id,
        type: resourceType,
        status: "active",
        visibility: input.visibility,
        scopeKey,
        network: input.network,
        aliases: [],
        createdAt: now,
        updatedAt: now,
      };
      writes.push((tx) => tx.collection(C.resources).set(id, resource, { requireAbsent: true } as never));
      writes.push((tx) =>
        tx.collection(C.events).set(newId("evt", this.#now()), this.#event(id, "created", undefined, "active", sourceKey, now, scopeKey), {
          requireAbsent: true,
        } as never),
      );
      return id;
    };
    const stageClaims = (resourceId: string, resourceType: ResourceType, unclaimed: { key: string; identifier: IdentifierInput }[]) => {
      for (const { key, identifier } of unclaimed) {
        if (staged.has(key)) continue;
        staged.set(key, resourceId);
        const rec: IdentifierRecord = {
          id: key,
          resourceId,
          resourceType,
          scheme: identifier.scheme,
          value: identifier.value,
          strength: "strong",
          scopeKey,
          observationId,
          createdAt: now,
        };
        writes.push((tx) => tx.collection(C.identifiers).set(key, rec, { requireAbsent: true } as never));
      }
    };

    let resourceId: string;
    if (main.resources.length === 0) {
      resourceId = stageResource(type);
      observation.outcome = "created";
    } else {
      resourceId = main.resources[0]!;
      observation.outcome = "attached";
      // Attaching does not write the resource record: observations are the history, and
      // concurrent attaches must not contend on one row. The identifier fence above
      // still refuses the commit if a merge re-pointed an identifier meanwhile.
    }
    stageClaims(resourceId, type, main.unclaimed);
    observation.resourceId = resourceId;

    // Registration guard: only the registering publisher may publish into a registered
    // resource. Checked and claimed atomically with the observation itself.
    if (options.registrant) {
      const existing = main.resources.length === 0 ? null : await this.#get<RegistrationRecord>(C.registrations, resourceId);
      if (existing && existing.publisherId !== options.registrant) {
        throw new LedgerError("FORBIDDEN", "this resource is registered by another publisher; nothing was recorded");
      }
      if (existing) {
        writes.push((tx) => tx.require({ collection: C.registrations, id: resourceId, ifVersion: existing.__version } as never));
      } else {
        const reg: RegistrationRecord = { id: resourceId, resourceId, publisherId: options.registrant, scopeKey, registeredAt: now, observationId };
        const ev: RegistrationEvent = { id: `reg_${digest([resourceId, observationId])}`, resourceId, action: "registered", publisherId: options.registrant, actor: `publisher:${options.registrant}`, at: now, scopeKey };
        writes.push((tx) => tx.collection(C.registrations).set(resourceId, reg, { requireAbsent: true } as never));
        writes.push((tx) => tx.collection(C.registrationEvents).set(ev.id, ev, { requireAbsent: true } as never));
        result.registered = true;
      }
    }

    // Statements and retractions.
    (input.statements ?? []).forEach((s, i) => {
      const rec: StatementRecord = {
        id: `stm_${digest([observationId, "s", String(i)])}`,
        resourceId,
        observationId,
        predicate: s.predicate,
        value: s.value ?? null,
        retracted: false,
        basis: input.basis,
        source: input.source,
        sourceKey,
        observedAt: input.observedAt,
        scopeKey,
      };
      writes.push((tx) => tx.collection(C.statements).set(rec.id, rec, { requireAbsent: true } as never));
    });
    (input.retracts ?? []).forEach((predicate, i) => {
      const rec: StatementRecord = {
        id: `stm_${digest([observationId, "r", String(i)])}`,
        resourceId,
        observationId,
        predicate,
        value: null,
        retracted: true,
        basis: input.basis,
        source: input.source,
        sourceKey,
        observedAt: input.observedAt,
        scopeKey,
      };
      writes.push((tx) => tx.collection(C.statements).set(rec.id, rec, { requireAbsent: true } as never));
    });

    // Weak identifiers: recorded for duplicate detection; never establish identity.
    for (const identifier of identifiers.filter((i) => !isStrong(i.scheme))) {
      const wk = weakKey(scopeKey, type, identifier);
      const others = await this.#queryAll<{ resourceId: string }>(C.weak, [
        { field: "key", eq: wk },
        { field: "scopeKey", eq: scopeKey },
      ]);
      for (const other of others) {
        const otherId = await this.#canonical(other.resourceId);
        if (otherId === resourceId) continue;
        const pair = [resourceId, otherId].sort();
        const candidate: DuplicateCandidate & { id: string; scopeKey: string; observationId: string; at: string } = {
          id: `dup_${digest([pair[0]!, pair[1]!, identifier.scheme, identifier.value])}`,
          resourceId,
          otherResourceId: otherId,
          reason: identifier,
          scopeKey,
          observationId,
          at: now,
        };
        result.duplicateCandidates.push({ resourceId, otherResourceId: otherId, reason: identifier });
        writes.push((tx) => tx.collection(C.candidates).set(candidate.id, candidate));
      }
      const weakRec = { id: `wkr_${digest([wk, resourceId])}`, key: wk, resourceId, scheme: identifier.scheme, value: identifier.value, scopeKey };
      writes.push((tx) => tx.collection(C.weak).set(weakRec.id, weakRec));
    }

    // Relationships: targets are resolved by identity in the same scope, or created.
    for (const [i, rel] of (input.relationships ?? []).entries()) {
      let targetIds: IdentifierInput[];
      try {
        targetIds = normalizeIdentifiers(rel.target.identifiers);
      } catch (error) {
        throw new LedgerError("INVALID_INPUT", `relationship ${i}: ${(error as Error).message}`);
      }
      if (!RESOURCE_TYPES.includes(rel.target.type) || !targetIds.some((t) => isStrong(t.scheme))) {
        throw new LedgerError("INVALID_INPUT", `relationship ${i}: target needs a known type and a strong identifier`);
      }
      if (authorityKeySet && AUTHORITY_KINDS.has(rel.kind)) {
        // A claim of authority over (or ownership of) the source reaches only targets the
        // content's own authority can speak for.
        const inside = targetIds.filter((t) => isStrong(t.scheme) && withinAuthority(t, authorityKeySet));
        if (!inside.length) {
          result.unresolvedRelationships.push({ kind: rel.kind, candidates: [], reason: "target outside the content's authority" });
          continue;
        }
        targetIds = [...inside, ...targetIds.filter((t) => !isStrong(t.scheme))];
      }
      const target = await this.#resolve(scopeKey, rel.target.type, targetIds);
      fence(target.read, C.identifiers);
      const stagedTargets = new Set(target.unclaimed.map((u) => staged.get(u.key)).filter((x): x is string => !!x));
      const candidates = [...new Set([...target.resources, ...stagedTargets])].sort();
      let toId: string;
      let targetCreated = false;
      if (candidates.length > 1) {
        result.unresolvedRelationships.push({ kind: rel.kind, candidates });
        continue;
      } else if (candidates.length === 1) {
        toId = candidates[0]!;
      } else {
        toId = stageResource(rel.target.type);
        targetCreated = true;
      }
      stageClaims(toId, rel.target.type, target.unclaimed);
      const rec: RelationshipRecord = {
        id: `rel_${digest([observationId, String(i)])}`,
        from: resourceId,
        to: toId,
        kind: rel.kind,
        observationId,
        basis: input.basis,
        sourceKey,
        observedAt: input.observedAt,
        scopeKey,
      };
      writes.push((tx) => tx.collection(C.relationships).set(rec.id, rec, { requireAbsent: true } as never));
      result.relationships.push({ kind: rel.kind, to: toId, targetCreated });
    }

    writes.push((tx) => tx.collection(C.observations).set(observationId, observation, { requireAbsent: true } as never));
    if (resourceId) {
      // Targets this source pointed at before: an edge it no longer asserts changes them too.
      const earlier = (await this.#queryAll<RelationshipRecord>(C.relationships, [{ field: "from", in: [resourceId] }, { field: "scopeKey", eq: scopeKey }])).filter((r) => r.sourceKey === sourceKey).map((r) => r.to);
      const change = this.#change("observed", scopeKey, [resourceId, ...result.relationships.map((r) => r.to), ...earlier], observationId);
      writes.push((tx) => tx.collection(C.changes).set(change.id, change, { requireAbsent: true } as never));
    }

    await this.db.transaction(async (tx) => {
      for (const w of writes) w(tx);
    });

    return { ...result, outcome: observation.outcome, resourceId };
  }

  #event(
    resourceId: string,
    kind: LifecycleEvent["kind"],
    from: ResourceStatus | undefined,
    to: ResourceStatus,
    actor: string,
    at: string,
    scopeKey: string,
    extra: Partial<LifecycleEvent> = {},
  ): LifecycleEvent {
    return { id: newId("evt", this.#now()), resourceId, kind, ...(from ? { from } : {}), to, actor, at, scopeKey, ...extra };
  }

  // ---------------------------------------------------------------- verification

  /** Append a verification record. Never replaces earlier records. */
  async recordVerification(input: VerificationInput, viewer: Viewer, options: { idempotencyKey?: string } = {}): Promise<VerificationRecord> {
    if (!VERIFICATION_DIMENSIONS.includes(input.dimension)) throw new LedgerError("INVALID_INPUT", "unknown dimension");
    if (!VERIFICATION_OUTCOMES.includes(input.outcome)) throw new LedgerError("INVALID_INPUT", "unknown outcome");
    if (!input.method || !input.evidence?.kind) throw new LedgerError("INVALID_INPUT", "method and evidence.kind are required");
    assertIso(input.checkedAt, "checkedAt");
    if (input.expiresAt) assertIso(input.expiresAt, "expiresAt");
    if (input.startedAt) assertIso(input.startedAt, "startedAt");
    // Only a passing check may carry an expiry: a failure does not lapse into "unverified".
    if (input.expiresAt && input.outcome !== "verified") throw new LedgerError("INVALID_INPUT", "only a verified outcome may expire");
    if (input.contract && (typeof input.contract.fingerprint !== "string" || !input.contract.fingerprint)) throw new LedgerError("INVALID_INPUT", "contract.fingerprint is required");
    if (input.contract?.items && Object.keys(input.contract.items).length > 1000) throw new LedgerError("TOO_LARGE", "contract.items is limited to 1000 entries");
    if (input.failure?.detail && input.failure.detail.length > 2000) throw new LedgerError("TOO_LARGE", "failure.detail is limited to 2000 characters");
    const { resource } = await this.#visibleResource(input.resourceId, viewer);
    const id = options.idempotencyKey ? `ver_${digest([resource.id, options.idempotencyKey])}` : newId("ver", this.#now());
    if (options.idempotencyKey) {
      const prior = strip(await this.#get<VerificationRecord>(C.verifications, id));
      if (prior) return prior;
    }
    const record: VerificationRecord = {
      ...input,
      resourceId: resource.id,
      id,
      scopeKey: resource.scopeKey,
      recordedAt: this.#now().toISOString(),
      ...(input.contract ? { fingerprint: input.contract.fingerprint } : {}),
    };
    const change = this.#change("verified", resource.scopeKey, [resource.id], record.id);
    try {
      await this.db.transaction(async (tx) => {
        tx.collection(C.verifications).set(record.id, record, { requireAbsent: true } as never);
        tx.collection(C.changes).set(change.id, change, { requireAbsent: true } as never);
      });
    } catch (error) {
      if (options.idempotencyKey && isPrecondition(error)) return strip(await this.#get<VerificationRecord>(C.verifications, id))!;
      throw error;
    }
    return record;
  }

  /**
   * Every verification record of a resource (and resources merged into it), oldest first.
   * Newer records supersede older ones in the summary; none is ever removed.
   */
  async verifications(resourceId: string, viewer: Viewer, filter: { dimension?: string; target?: string } = {}): Promise<VerificationRecord[]> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const records = await this.#queryAll<VerificationRecord>(C.verifications, [{ field: "resourceId", in: [resource.id, ...resource.aliases] }, { field: "scopeKey", eq: resource.scopeKey }]);
    return records
      .map((r) => strip(r)!)
      .filter((r) => (!filter.dimension || r.dimension === filter.dimension) && (!filter.target || r.target === filter.target))
      .sort((a, b) => a.checkedAt.localeCompare(b.checkedAt) || a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id));
  }

  /** Verification records in one scope that observed this contract fingerprint (bounded). System read for relating resources. */
  async verificationsByFingerprint(fingerprint: string, scopeKey: string, limit = 200): Promise<VerificationRecord[]> {
    const page = await this.db.query({ collection: C.verifications, where: [{ field: "fingerprint", eq: fingerprint }, { field: "scopeKey", eq: scopeKey }], limit: Math.min(limit, 1000) } as never);
    return (page.records as unknown as Stored<VerificationRecord>[]).map((r) => strip(r)!);
  }

  /** Observations by id that the viewer may see (others are omitted, indistinguishable from absent). */
  async observations(ids: readonly string[], viewer: Viewer): Promise<ObservationRecord[]> {
    const scopes = new Set(this.#scopeKeys(viewer));
    const out: ObservationRecord[] = [];
    for (const id of [...new Set(ids)].slice(0, 2000)) {
      const o = strip(await this.#get<ObservationRecord>(C.observations, id));
      if (o && scopes.has(o.scopeKey)) out.push(o);
    }
    return out;
  }

  // ---------------------------------------------------------------- associations

  /**
   * Record that Search's own evidence relates two resources of one scope. Idempotent per
   * (kind, pair): a repeat refreshes lastObservedAt and evidence; a status change is kept in
   * history. Never merges, and never touches either resource's identity or registration.
   */
  async associate(input: { kind: AssociationRecord["kind"]; a: string; b: string; strength: AssociationRecord["strength"]; method: string; basis: string; status: AssociationRecord["status"]; reason: string; verifications: string[]; at: string }, viewer: Viewer): Promise<AssociationRecord> {
    if (!ASSOCIATION_KINDS.includes(input.kind)) throw new LedgerError("INVALID_INPUT", "unknown association kind");
    assertIso(input.at, "at");
    const [{ resource: ra }, { resource: rb }] = await Promise.all([this.#visibleResource(input.a, viewer), this.#visibleResource(input.b, viewer)]);
    if (ra.id === rb.id) throw new LedgerError("INVALID_INPUT", "an association needs two resources");
    if (ra.scopeKey !== rb.scopeKey) throw new LedgerError("CONFLICT", "associations never cross visibility scopes");
    const [a, b] = [ra.id, rb.id].sort() as [string, string];
    const id = `asc_${digest([ra.scopeKey, input.kind, a, b])}`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const prior = await this.#get<AssociationRecord>(C.associations, id);
      const history = prior ? [...prior.history] : [];
      if (!prior || prior.status !== input.status) history.push({ at: input.at, status: input.status, reason: input.reason.slice(0, 300) });
      const next: AssociationRecord = {
        id,
        kind: input.kind,
        a,
        b,
        scopeKey: ra.scopeKey,
        strength: input.strength,
        method: input.method,
        status: input.status,
        basis: input.basis,
        evidence: { verifications: [...new Set([...(prior?.evidence.verifications ?? []), ...input.verifications])].slice(-20) },
        firstObservedAt: prior?.firstObservedAt ?? input.at,
        lastObservedAt: prior && prior.lastObservedAt > input.at ? prior.lastObservedAt : input.at,
        history: history.slice(-50),
      };
      const change = this.#change("associated", ra.scopeKey, [a, b], id);
      try {
        await this.db.transaction(async (tx) => {
          tx.collection(C.associations).set(id, next, (prior ? { ifVersion: prior.__version } : { requireAbsent: true }) as never);
          tx.collection(C.changes).set(change.id, change, { requireAbsent: true } as never);
        });
        return next;
      } catch (error) {
        if (!isPrecondition(error)) throw error;
      }
    }
    throw new LedgerError("CONFLICT", "the association changed concurrently; retry");
  }

  /** Associations involving a resource, as the viewer may see them (both ends must be visible). */
  async associations(resourceId: string, viewer: Viewer): Promise<AssociationRecord[]> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const scope: Where = { field: "scopeKey", eq: resource.scopeKey };
    const [asA, asB] = await Promise.all([
      this.#queryAll<AssociationRecord>(C.associations, [{ field: "a", eq: resource.id }, scope]),
      this.#queryAll<AssociationRecord>(C.associations, [{ field: "b", eq: resource.id }, scope]),
    ]);
    return [...asA, ...asB].map((r) => strip(r)!).sort((x, y) => x.firstObservedAt.localeCompare(y.firstObservedAt) || x.id.localeCompare(y.id));
  }

  /** Weak-identifier duplicate candidates involving one resource (shared hostname or name). */
  async duplicateCandidatesOf(resourceId: string, viewer: Viewer): Promise<DuplicateCandidate[]> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const scope: Where = { field: "scopeKey", eq: resource.scopeKey };
    const [x, y] = await Promise.all([
      this.#queryAll<DuplicateCandidate & { scopeKey: string }>(C.candidates, [{ field: "resourceId", eq: resource.id }, scope]),
      this.#queryAll<DuplicateCandidate & { scopeKey: string }>(C.candidates, [{ field: "otherResourceId", eq: resource.id }, scope]),
    ]);
    return [...x, ...y].map(({ resourceId, otherResourceId, reason }) => ({ resourceId, otherResourceId, reason }));
  }

  // ---------------------------------------------------------------- lifecycle

  async #transition(
    resourceId: string,
    viewer: Viewer,
    to: ResourceStatus,
    kind: LifecycleEvent["kind"],
    allowedFrom: ResourceStatus[],
    actor: string,
    reason?: string,
    registrant?: string,
  ): Promise<ResourceRecord> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const registration = registrant ? await this.#get<RegistrationRecord>(C.registrations, resource.id) : null;
    if (registrant && registration?.publisherId !== registrant) {
      throw new LedgerError("FORBIDDEN", "only the registering publisher may change this resource");
    }
    if (!allowedFrom.includes(resource.status)) {
      throw new LedgerError("CONFLICT", `cannot move a ${resource.status} resource to ${to}`);
    }
    const now = this.#now().toISOString();
    const next: ResourceRecord = { ...strip(resource)!, status: to, updatedAt: now };
    const event = this.#event(resource.id, kind, resource.status, to, actor, now, resource.scopeKey, reason ? { reason } : {});
    await this.db.transaction(async (tx) => {
      if (registration) tx.require({ collection: C.registrations, id: resource.id, ifVersion: registration.__version } as never);
      tx.collection(C.resources).set(resource.id, next, { ifVersion: resource.__version } as never);
      tx.collection(C.events).set(event.id, event, { requireAbsent: true } as never);
      const change = this.#change(kind, resource.scopeKey, [resource.id], event.id);
      tx.collection(C.changes).set(change.id, change, { requireAbsent: true } as never);
    });
    return next;
  }

  /** Retire: no longer offered by its publisher. Identifiers stay claimed so it is not recreated by a crawl. */
  retire(resourceId: string, viewer: Viewer, actor: string, reason?: string, options: { registrant?: string } = {}) {
    return this.#transition(resourceId, viewer, "retired", "retired", ["active", "suspended"], actor, reason, options.registrant);
  }

  /** Suspend: withheld by an operator (e.g. reported as malicious). */
  suspend(resourceId: string, viewer: Viewer, actor: string, reason?: string) {
    return this.#transition(resourceId, viewer, "suspended", "suspended", ["active", "retired"], actor, reason);
  }

  /** A publisher (registrant) may reactivate only what it retired; suspended resources need an operator. */
  reactivate(resourceId: string, viewer: Viewer, actor: string, reason?: string, options: { registrant?: string } = {}) {
    const from: ResourceStatus[] = options.registrant ? ["retired"] : ["retired", "suspended"];
    return this.#transition(resourceId, viewer, "active", "reactivated", from, actor, reason, options.registrant);
  }

  /**
   * Explicitly merge `loserId` into `winnerId`. Same scope and type only. The loser's
   * identifiers are re-pointed; its statements stay under its own id and are read
   * through the winner. Nothing is deleted, and the loser id keeps resolving.
   */
  async merge(loserId: string, winnerId: string, viewer: Viewer, actor: string, reason?: string): Promise<void> {
    const { resource: loser } = await this.#visibleResource(loserId, viewer);
    const { resource: winner } = await this.#visibleResource(winnerId, viewer);
    if (loser.id === winner.id) throw new LedgerError("CONFLICT", "resources are already one");
    if (loser.scopeKey !== winner.scopeKey) throw new LedgerError("CONFLICT", "cannot merge across visibility scopes");
    if (loser.type !== winner.type) throw new LedgerError("CONFLICT", "cannot merge resources of different types");
    const identifiers = await this.#queryAll<IdentifierRecord>(C.identifiers, [
      { field: "resourceId", in: [loser.id, ...loser.aliases] },
      { field: "scopeKey", eq: loser.scopeKey },
    ]);
    const [loserReg, winnerReg] = await Promise.all([
      this.#get<RegistrationRecord>(C.registrations, loser.id),
      this.#get<RegistrationRecord>(C.registrations, winner.id),
    ]);
    if (loserReg && winnerReg && loserReg.publisherId !== winnerReg.publisherId) {
      throw new LedgerError("CONFLICT", "both resources are registered by different publishers; resolve ownership first");
    }
    const now = this.#now().toISOString();
    await this.db.transaction(async (tx) => {
      if (loserReg && !winnerReg) {
        // The registration follows the identity.
        tx.collection(C.registrations).set(winner.id, { ...strip(loserReg)!, id: winner.id, resourceId: winner.id }, { requireAbsent: true } as never);
      } else if (winnerReg) {
        tx.require({ collection: C.registrations, id: winner.id, ifVersion: winnerReg.__version } as never);
      }
      tx.collection(C.resources).set(
        loser.id,
        { ...strip(loser)!, status: "merged", mergedInto: winner.id, updatedAt: now },
        { ifVersion: loser.__version } as never,
      );
      tx.collection(C.resources).set(
        winner.id,
        { ...strip(winner)!, aliases: [...new Set([...winner.aliases, loser.id, ...loser.aliases])], updatedAt: now },
        { ifVersion: winner.__version } as never,
      );
      for (const rec of identifiers) {
        tx.collection(C.identifiers).set(rec.id, { ...strip(rec)!, resourceId: winner.id }, { ifVersion: rec.__version } as never);
      }
      const extra = reason ? { reason } : {};
      const e1 = this.#event(loser.id, "merged", loser.status, "merged", actor, now, loser.scopeKey, { ...extra, relatedResourceId: winner.id });
      const e2 = this.#event(winner.id, "absorbed", winner.status, winner.status, actor, now, winner.scopeKey, { ...extra, relatedResourceId: loser.id });
      tx.collection(C.events).set(e1.id, e1, { requireAbsent: true } as never);
      tx.collection(C.events).set(e2.id, e2, { requireAbsent: true } as never);
      const change = this.#change("merged", loser.scopeKey, [loser.id, winner.id], e1.id);
      tx.collection(C.changes).set(change.id, change, { requireAbsent: true } as never);
    });
  }

  // ---------------------------------------------------------------- change journal (for projections)

  #change(kind: string, scopeKey: string, resourceIds: string[], cause: string): ChangeRecord {
    return { id: newId("chg", this.#now()), kind, scopeKey, resourceIds: [...new Set(resourceIds)], cause, at: this.#now().toISOString() };
  }

  /**
   * Changes recorded at or after `since` (ISO time), oldest first, one bounded page.
   * Each change names the resources whose description may differ. A projection
   * re-reads those resources; it never treats the change itself as state.
   */
  async changesSince(since: string, options: { limit?: number; cursor?: string } = {}): Promise<{ changes: ChangeRecord[]; nextCursor?: string }> {
    assertIso(since, "since");
    const page = await this.db.query({
      collection: C.changes,
      where: [{ field: "at", gte: since }],
      orderBy: [{ field: "at", direction: "asc" }],
      limit: Math.min(options.limit ?? 500, 1000),
      ...(options.cursor ? { cursor: options.cursor } : {}),
    } as never);
    return { changes: (page.records as unknown as Stored<ChangeRecord>[]).map((r) => strip(r)!), ...(page.exhausted || !page.nextCursor ? {} : { nextCursor: page.nextCursor }) };
  }

  /**
   * System read for projections: one page of resource ids with their scope, across
   * every scope. Never expose this to a viewer; read each resource through
   * `describe` with `viewerForScope(scopeKey)`.
   */
  async listResources(options: { limit?: number; cursor?: string } = {}): Promise<{ resources: { id: string; scopeKey: string; status: ResourceStatus; type: ResourceType }[]; nextCursor?: string }> {
    const page = await this.db.query({ collection: C.resources, limit: Math.min(options.limit ?? 500, 1000), ...(options.cursor ? { cursor: options.cursor } : {}) } as never);
    return {
      resources: (page.records as unknown as Stored<ResourceRecord>[]).map((r) => ({ id: r.id, scopeKey: r.scopeKey, status: r.status, type: r.type })),
      ...(page.exhausted || !page.nextCursor ? {} : { nextCursor: page.nextCursor }),
    };
  }

  /** System read for projections: a resource's scope key, or null. */
  async scopeOf(resourceId: string): Promise<string | null> {
    return (await this.#get<ResourceRecord>(C.resources, resourceId))?.scopeKey ?? null;
  }

  // ---------------------------------------------------------------- views

  /**
   * Describe a resource as the viewer may see it, optionally as of a past time.
   * Claims from every source are kept side by side; nothing is collapsed except
   * the deterministic `display` choice.
   */
  async describe(resourceId: string, viewer: Viewer, options: { at?: string } = {}): Promise<ResourceView> {
    if (options.at) assertIso(options.at, "at");
    const asOf = options.at ?? this.#now().toISOString();
    const { resource: live, resolvedFrom } = await this.#visibleResource(resourceId, viewer);
    const ids = [live.id, ...live.aliases];
    const scope: Where = { field: "scopeKey", eq: live.scopeKey };
    // A past view states the status the resource had then: the target of its last
    // lifecycle event at or before that time. The present view uses the stored status.
    let resource = live;
    if (options.at) {
      const events = await this.#queryAll<LifecycleEvent>(C.events, [{ field: "resourceId", eq: live.id }, scope]);
      const last = events.filter((e) => e.at <= asOf).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).at(-1);
      if (last && last.to !== live.status) resource = { ...live, status: last.to as typeof live.status };
    }

    const [identifiers, statements, outgoing, incoming, verifications, observations] = await Promise.all([
      this.#queryAll<IdentifierRecord>(C.identifiers, [{ field: "resourceId", in: [resource.id] }, scope]),
      this.#queryAll<StatementRecord>(C.statements, [{ field: "resourceId", in: ids }, scope]),
      this.#queryAll<RelationshipRecord>(C.relationships, [{ field: "from", in: ids }, scope]),
      this.#queryAll<RelationshipRecord>(C.relationships, [{ field: "to", in: ids }, scope]),
      this.#queryAll<VerificationRecord>(C.verifications, [{ field: "resourceId", in: ids }, scope]),
      this.#queryAll<ObservationRecord>(C.observations, [{ field: "resourceId", in: ids }, scope]),
    ]);
    const lastObservedAt = observations
      .map((o) => o.observedAt)
      .filter((t) => t <= asOf)
      .sort()
      .at(-1);

    const inTime = <T extends { observedAt: string }>(r: T) => r.observedAt <= asOf;
    const verifiedAt = verifications.filter((v) => v.checkedAt <= asOf).map((v) => strip(v)!);
    const evidence = summarizeEvidence({
      status: resource.status,
      statements: statements.filter(inTime).map((s) => strip(s)!),
      verifications: verifiedAt,
      at: asOf,
    });

    // Latest statement per (predicate, source); a retraction ends that source's claim.
    const latest = new Map<string, StatementRecord>();
    for (const s of statements.filter(inTime).sort(byObserved)) {
      latest.set(`${s.predicate}\u0000${s.sourceKey}`, s);
    }
    const claims: Record<string, Claim[]> = {};
    for (const s of latest.values()) {
      if (s.retracted) continue;
      (claims[s.predicate] ??= []).push({
        value: s.value,
        basis: s.basis,
        source: s.source,
        sourceKey: s.sourceKey,
        observedAt: s.observedAt,
        observationId: s.observationId,
        ownerVerified: evidence.verifiedOwners.includes(s.sourceKey),
      });
    }
    const display: Record<string, unknown> = {};
    for (const [predicate, list] of Object.entries(claims)) {
      list.sort(byPrecedence);
      display[predicate] = list[0]!.value;
    }

    // Current relationships. Outgoing: those asserted by each (source, adapter)'s latest
    // observation of this resource, so a skill dropped from a card stops being current.
    // Incoming: the latest assertion per (kind, from, source). Every record stays in history.
    const rel = (r: RelationshipRecord) => r.observedAt <= asOf;
    const latestObservation = new Map<string, ObservationRecord>();
    for (const o of observations.filter(inTime).sort(byObserved)) {
      latestObservation.set(`${sourceKeyOf(o.source)}\u0000${o.source.adapter ?? ""}`, o);
    }
    const currentObservationIds = new Set([...latestObservation.values()].map((o) => o.id));
    const observationById = new Map(observations.map((o) => [o.id, o]));
    const currentOutgoing = new Map<string, RelationshipRecord>();
    for (const r of outgoing.filter(rel).sort(byObserved)) {
      const own = observationById.get(r.observationId);
      if (own && !currentObservationIds.has(own.id)) continue;
      currentOutgoing.set(`${r.kind}\u0000${r.to}\u0000${r.sourceKey}`, r);
    }
    // Incoming edges follow the same rule, read from the asserting resource's side: an edge is
    // current only while it came from that source's latest observation of the asserting resource.
    const fromIds = [...new Set(incoming.filter(rel).map((r) => r.from))];
    const fromObservations = fromIds.length ? await this.#queryAll<ObservationRecord>(C.observations, [{ field: "resourceId", in: fromIds }, scope]) : [];
    const latestFrom = new Map<string, ObservationRecord>();
    for (const o of fromObservations.filter(inTime).sort(byObserved)) latestFrom.set(`${o.resourceId}\u0000${sourceKeyOf(o.source)}\u0000${o.source.adapter ?? ""}`, o);
    const currentFromIds = new Set([...latestFrom.values()].map((o) => o.id));
    const fromObservationIds = new Set(fromObservations.map((o) => o.id));
    const currentIncoming = new Map<string, RelationshipRecord>();
    for (const r of incoming.filter(rel).sort(byObserved)) {
      if (fromObservationIds.has(r.observationId) && !currentFromIds.has(r.observationId)) continue;
      currentIncoming.set(`${r.kind}\u0000${r.from}\u0000${r.sourceKey}`, r);
    }
    return {
      resource: strip(resource)!,
      ...(lastObservedAt ? { lastObservedAt } : {}),
      ...(resolvedFrom ? { resolvedFrom } : {}),
      identifiers: identifiers
        .map((i) => ({ scheme: i.scheme, value: i.value }))
        .sort((a, b) => (a.scheme + a.value).localeCompare(b.scheme + b.value)),
      claims,
      display,
      relationships: {
        outgoing: [...currentOutgoing.values()].map(({ kind, to, basis, sourceKey, observedAt, observationId }) => ({ kind, to, basis, sourceKey, observedAt, observationId })),
        incoming: [...currentIncoming.values()].map(({ kind, from, basis, sourceKey, observedAt, observationId }) => ({ kind, from, basis, sourceKey, observedAt, observationId })),
      },
      evidence,
      asOf,
    };
  }

  // ---------------------------------------------------------------- registration identity boundary

  /**
   * Record the outcome of an ownership check of `origin` for a publisher. Called by the
   * ownership checkers (publication http/dns challenges, revalidation, operator revocation).
   */
  async recordOriginProof(input: { publisherId: string; origin: string; status: OriginProofRecord["status"]; method: string; checkedAt: string; expiresAt?: string; recordedBy: string; evidence?: Record<string, unknown>; reason?: string }): Promise<OriginProofRecord> {
    if (!input.publisherId || !input.recordedBy || !input.method) throw new LedgerError("INVALID_INPUT", "publisherId, method and recordedBy are required");
    if (!["verified", "failed", "revoked"].includes(input.status)) throw new LedgerError("INVALID_INPUT", "unknown proof status");
    let origin: string;
    try {
      origin = normalizeOrigin(input.origin);
    } catch {
      throw new LedgerError("INVALID_INPUT", "origin is not a URL origin");
    }
    if (input.status === "verified" && !input.expiresAt) throw new LedgerError("INVALID_INPUT", "a verified origin proof needs an expiry");
    const id = `orp_${digest([input.publisherId, origin]).slice(0, 32)}`;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const prior = await this.#get<OriginProofRecord>(C.originProofs, id);
      const entry = { status: input.status, method: input.method, checkedAt: input.checkedAt, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}), recordedBy: input.recordedBy, ...(input.reason ? { reason: input.reason.slice(0, 300) } : {}) };
      // A failed re-check does not erase a current proof; it is history. Revocation does.
      const keepCurrent = input.status === "failed" && prior?.status === "verified";
      const next: OriginProofRecord = {
        ...(keepCurrent ? strip(prior)! : { id, publisherId: input.publisherId, origin, status: input.status, method: input.method, checkedAt: input.checkedAt, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}), recordedBy: input.recordedBy, ...(input.evidence ? { evidence: input.evidence } : {}) }),
        history: [...(prior?.history ?? []), entry].slice(-50),
      };
      try {
        await this.db.transaction(async (tx) => {
          tx.collection(C.originProofs).set(id, next, (prior ? { ifVersion: prior.__version } : { requireAbsent: true }) as never);
        });
        return next;
      } catch (error) {
        if (!isPrecondition(error)) throw error;
      }
    }
    throw new LedgerError("CONFLICT", "could not record the origin proof");
  }

  /** The current proof record for (publisher, origin), if any (current or not). */
  async originProof(publisherId: string, origin: string): Promise<OriginProofRecord | null> {
    let o: string;
    try {
      o = normalizeOrigin(origin);
    } catch {
      return null;
    }
    return strip(await this.#get<OriginProofRecord>(C.originProofs, `orp_${digest([publisherId, o]).slice(0, 32)}`)) ?? null;
  }

  async #proven(publisherId: string, origin: string): Promise<boolean> {
    const p = await this.originProof(publisherId, origin);
    return !!p && p.status === "verified" && !!p.expiresAt && p.expiresAt > this.#now().toISOString();
  }

  /** Whether this identifier already resolves to a resource the publisher holds. */
  async #held(publisherId: string, scopeKey: string, type: ResourceType, id: IdentifierInput): Promise<boolean> {
    const rec = await this.#get<IdentifierRecord>(C.identifiers, identifierKey(scopeKey, type, id));
    if (!rec) return false;
    const reg = await this.#get<RegistrationRecord>(C.registrations, await this.#canonical(rec.resourceId));
    return reg?.publisherId === publisherId;
  }

  /**
   * The authority an observation carrying a registrant may speak with. Only a publisher source
   * acting as itself may register; it speaks for its own publisher-ref namespace, for origins it
   * has a current proof for, and for identifiers of resources it already holds (existing
   * registrations stay compatible). Anything else is refused, never silently narrowed.
   */
  async #registrationAuthority(input: ObservationInput, identifiers: readonly IdentifierInput[], options: ObserveOptions): Promise<Authority> {
    const registrant = options.registrant!;
    if (input.source.kind !== "publisher" || input.source.id !== registrant) {
      throw new LedgerError("FORBIDDEN", `identity.REGISTRANT_SOURCE: only the publisher itself can register (source ${input.source.kind}:${input.source.id} is not publisher ${registrant}); nothing was recorded`);
    }
    const asked = options.authority;
    if (asked?.networkId) throw new LedgerError("FORBIDDEN", "identity.NETWORK_REGISTRANT: content under a federation network's authority can never be registered; nothing was recorded");
    if (asked?.publisherId && asked.publisherId !== registrant) throw new LedgerError("FORBIDDEN", "identity.OTHER_PUBLISHER: a publisher cannot speak for another publisher's namespace; nothing was recorded");
    const scopeKey = scopeKeyOf(input.visibility);
    const allowed = new Set<string>();
    const unproven = new Set<string>();
    const consider = async (origin: string, ids: readonly IdentifierInput[]) => {
      if (allowed.has(origin) || unproven.has(origin)) return;
      if (await this.#proven(registrant, origin)) return void allowed.add(origin);
      for (const id of ids) if (await this.#held(registrant, scopeKey, input.resourceType, id)) return void allowed.add(origin);
      unproven.add(origin);
    };
    const byOrigin = new Map<string, IdentifierInput[]>();
    for (const id of identifiers) {
      const o = originOf(id);
      if (o) byOrigin.set(o, [...(byOrigin.get(o) ?? []), id]);
    }
    if (asked) {
      // An explicit authority (e.g. a submitted document's URL): every origin in it must be proven.
      // Without origins it is the publisher's own namespace only.
      for (const raw of asked.origins ?? []) {
        let o: string;
        try {
          o = normalizeOrigin(raw);
        } catch {
          throw new LedgerError("INVALID_INPUT", "authority origin is not a URL origin");
        }
        await consider(o, byOrigin.get(o) ?? []);
      }
    } else {
      // No explicit authority: the origins of the strong identifiers themselves.
      for (const [o, ids] of byOrigin) await consider(o, ids);
    }
    if (unproven.size) {
      throw new LedgerError("FORBIDDEN", `identity.ORIGIN_NOT_PROVEN: publisher ${registrant} has no current ownership proof for ${[...unproven].sort().join(", ")}; prove ownership of the origin before registering resources there. Nothing was recorded.`, { origins: [...unproven].sort() });
    }
    return { publisherId: registrant, ...(allowed.size ? { origins: [...allowed].sort() } : {}) };
  }

  /** register / transfer: the acquiring publisher must speak for one of the resource's identifiers. */
  async #mayAcquire(resourceId: string, scopeKey: string, publisherId: string): Promise<void> {
    const ids = await this.#queryAll<IdentifierRecord>(C.identifiers, [{ field: "resourceId", in: [resourceId] }, { field: "scopeKey", eq: scopeKey }]);
    const origins = new Set<string>();
    for (const r of ids) {
      if (r.strength !== "strong") continue;
      if (r.scheme === "publisher-ref" && r.value.split("/")[0] === publisherId) return;
      const o = originOf({ scheme: r.scheme, value: r.value });
      if (!o) continue;
      if (await this.#proven(publisherId, o)) return;
      origins.add(o);
    }
    throw new LedgerError("FORBIDDEN", `identity.ORIGIN_NOT_PROVEN: publisher ${publisherId} has no current ownership proof for any origin of this resource${origins.size ? ` (${[...origins].sort().join(", ")})` : ""}; nothing was registered`, { origins: [...origins].sort() });
  }

  /**
   * Register an existing resource (for example one Search observed at a URL the publisher
   * published) to a publisher. Idempotent for the same publisher; FORBIDDEN when another
   * publisher holds it (only `transferRegistration` changes the holder).
   */
  async register(resourceId: string, viewer: Viewer, publisherId: string, actor: string, reason?: string): Promise<{ registration: RegistrationRecord; created: boolean }> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const existing = strip(await this.#get<RegistrationRecord>(C.registrations, resource.id));
    if (existing) {
      if (existing.publisherId !== publisherId) throw new LedgerError("FORBIDDEN", "this resource is registered by another publisher");
      return { registration: existing, created: false };
    }
    await this.#mayAcquire(resource.id, resource.scopeKey, publisherId);
    const now = this.#now().toISOString();
    const reg: RegistrationRecord = { id: resource.id, resourceId: resource.id, publisherId, scopeKey: resource.scopeKey, registeredAt: now, observationId: "" };
    const ev: RegistrationEvent = { id: newId("rge", this.#now()), resourceId: resource.id, action: "registered", publisherId, actor, at: now, scopeKey: resource.scopeKey, ...(reason ? { reason } : {}) };
    try {
      await this.db.transaction(async (tx) => {
        tx.collection(C.registrations).set(resource.id, reg, { requireAbsent: true } as never);
        tx.collection(C.registrationEvents).set(ev.id, ev, { requireAbsent: true } as never);
      });
    } catch (error) {
      if (!isPrecondition(error)) throw error;
      return this.register(resourceId, viewer, publisherId, actor, reason);
    }
    return { registration: reg, created: true };
  }

  /**
   * Move a registration from one publisher to another. The caller decides that the move is
   * authorized (offer, acceptance and the recipient's ownership proof, or an operator).
   * Conditional on the current holder, so two transfers cannot both succeed.
   */
  async transferRegistration(resourceId: string, viewer: Viewer, fromPublisherId: string, toPublisherId: string, actor: string, reason?: string): Promise<RegistrationRecord> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const existing = await this.#get<RegistrationRecord>(C.registrations, resource.id);
    if (!existing || existing.publisherId !== fromPublisherId) throw new LedgerError("CONFLICT", "the resource is not registered to the transferring publisher");
    await this.#mayAcquire(resource.id, resource.scopeKey, toPublisherId);
    const now = this.#now().toISOString();
    const next: RegistrationRecord = { ...strip(existing)!, publisherId: toPublisherId, registeredAt: now };
    const ev: RegistrationEvent = { id: newId("rge", this.#now()), resourceId: resource.id, action: "transferred", publisherId: toPublisherId, fromPublisherId, actor, at: now, scopeKey: resource.scopeKey, ...(reason ? { reason } : {}) };
    await this.db.transaction(async (tx) => {
      tx.collection(C.registrations).set(resource.id, next, { ifVersion: existing.__version } as never);
      tx.collection(C.registrationEvents).set(ev.id, ev, { requireAbsent: true } as never);
    });
    return next;
  }

  /** Every registration change of a resource, oldest first. */
  async registrationHistory(resourceId: string, viewer: Viewer): Promise<RegistrationEvent[]> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const events = await this.#queryAll<RegistrationEvent>(C.registrationEvents, [{ field: "resourceId", eq: resource.id }, { field: "scopeKey", eq: resource.scopeKey }]);
    return events.map((e) => strip(e)!).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }

  /** The publisher registration of a resource (following merges), or null. */
  async getRegistration(resourceId: string, viewer: Viewer): Promise<RegistrationRecord | null> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    return strip(await this.#get<RegistrationRecord>(C.registrations, resource.id));
  }

  /** Every observation recorded for a resource (and resources merged into it), oldest first. */
  async history(resourceId: string, viewer: Viewer): Promise<{ observations: ObservationRecord[]; events: LifecycleEvent[] }> {
    const { resource } = await this.#visibleResource(resourceId, viewer);
    const ids = [resource.id, ...resource.aliases];
    const scope: Where = { field: "scopeKey", eq: resource.scopeKey };
    const [observations, events] = await Promise.all([
      this.#queryAll<ObservationRecord>(C.observations, [{ field: "resourceId", in: ids }, scope]),
      this.#queryAll<LifecycleEvent>(C.events, [{ field: "resourceId", in: ids }, scope]),
    ]);
    return {
      observations: observations.map((o) => strip(o)!).sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id)),
      events: events.map((e) => strip(e)!).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),
    };
  }

  /** Observations that could not be attached because their identifiers matched several resources. */
  async conflicts(viewer: Viewer): Promise<ObservationRecord[]> {
    const records = await this.#queryAll<ObservationRecord>(C.observations, [
      { field: "outcome", eq: "conflict" },
      { field: "scopeKey", in: this.#scopeKeys(viewer) },
    ]);
    return records.map((r) => strip(r)!);
  }

  async duplicateCandidates(viewer: Viewer): Promise<DuplicateCandidate[]> {
    const records = await this.#queryAll<DuplicateCandidate>(C.candidates, [{ field: "scopeKey", in: this.#scopeKeys(viewer) }]);
    return records.map(({ resourceId, otherResourceId, reason }) => ({ resourceId, otherResourceId, reason }));
  }
}

function byObserved(a: { observedAt: string; id: string }, b: { observedAt: string; id: string }): number {
  return a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id);
}

const BASIS_RANK: Record<StatementRecord["basis"], number> = { observed: 1, declared: 2, extracted: 3 };

/** Ownership-verified source first, then observed > declared > extracted, then most recent. */
function byPrecedence(a: Claim, b: Claim): number {
  if (a.ownerVerified !== b.ownerVerified) return a.ownerVerified ? -1 : 1;
  const r = BASIS_RANK[a.basis] - BASIS_RANK[b.basis];
  if (r !== 0) return r;
  return b.observedAt.localeCompare(a.observedAt) || a.sourceKey.localeCompare(b.sourceKey);
}
