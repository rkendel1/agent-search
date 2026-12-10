import { createHash } from "node:crypto";
import {
  LedgerError,
  visibilityOfScope,
  type AssociationRecord,
  type ObservationRecord,
  type ObservedContract,
  type ResourceLedger,
  type ResourceView,
  type VerificationInput,
  type VerificationRecord,
  type Viewer,
} from "@appport/search-core";
import { NEVER, DueWatermark } from "./due.js";
import type { DiscoveryRun, DiscoveryService, DiscoveryTask, Seed } from "./pipeline.js";
import { advertisedBy } from "./reconcile.js";

/**
 * Independent verification of published and discovered resources.
 *
 * A check answers one question about one subject, by a method Search can repeat:
 *  - "<protocol>:descriptor" targets: Search retrieved the resource's machine-readable
 *    description itself (one bounded GET through the Retriever, as a discovery run), it parsed
 *    under the protocol's adapter, and it still describes the same resource. The contract it
 *    states is fingerprinted, so a change is detected and kept as history.
 *  - "<protocol>:declared-consistency": what the registered publisher submitted matches what
 *    Search retrieved (same advertised capabilities, same interfaces).
 *
 * What a check never does: call an endpoint the description names, invoke a capability, MCP
 * tool, A2A task or API operation, send any credential, or create any grant. A passing check
 * says the description is real and current; it says nothing about the capability's behaviour,
 * safety or the caller's authority to use it.
 *
 * Every decision is a ledger verification record (append-only). This service keeps only
 * scheduling state, which it can rebuild from those records.
 */

export const VERIFIER = { kind: "protocol-probe" as const, id: "appport-search", adapter: "search-verifier", adapterVersion: "1.0.0" };
export const DESCRIPTOR_METHOD = "search.verify.descriptor";
export const CONSISTENCY_METHOD = "search.verify.declared-consistency";
export const FEDERATION_CONSISTENCY_METHOD = "search.verify.federation-consistency";
const SCHEDULES = "verification_schedules";
const ENDPOINTS = "verification_endpoints";
/** Retrieval refusals that come from destination policy rather than the remote site. */
const DESTINATION_REFUSALS = new Set(["invalid-url", "unsupported-scheme", "blocked-destination", "blocked-port", "network-mismatch", "network-unavailable"]);

export type VerifiableProtocol = "a2a" | "openapi" | "appport";

/** What Search can and cannot check, per protocol. Reported, never guessed. */
export const PROTOCOL_SUPPORT: Readonly<Record<string, { supported: boolean; checks: string[]; notChecked: string[]; reason?: string }>> = {
  a2a: {
    supported: true,
    checks: ["the public Agent Card is retrievable without credentials", "it parses as an A2A 0.3 or 1.x card", "it still describes the same agent", "its skills, interfaces and versions (fingerprinted; changes kept)"],
    notChecked: ["the agent's endpoints (no task or message is sent)", "authenticated extended cards", "card signatures (recorded as present, not verified)"],
  },
  openapi: {
    supported: true,
    checks: ["the OpenAPI document is retrievable without credentials", "it parses as OpenAPI 3.0/3.1", "it still describes the same API", "its version, servers and operations (fingerprinted; changes kept)"],
    notChecked: ["the described operations (no API request is sent)", "remote $ref documents (the contract is marked incomplete)", "Swagger 2.0 (unsupported)"],
  },
  appport: {
    supported: true,
    checks: ["the public AppPort discovery documents are retrievable", "AppPort's own reference verification of the description and each capability", "the published capabilities (fingerprinted; changes kept)"],
    notChecked: ["any capability call", "any grant: an AppPort description or Search ownership is not authorization"],
  },
  mcp: {
    supported: false,
    checks: [],
    notChecked: ["the server's tool list"],
    reason: "MCP exposes its tools only through tools/list inside a JSON-RPC session (POST, after initialize), often with credentials. Search's Retriever is GET-only and Search does not open sessions with servers, so MCP tool lists remain publisher-asserted.",
  },
  web: { supported: false, checks: [], notChecked: ["web pages have no contract to verify"], reason: "A web page states no machine-readable contract. Its availability is recorded by refresh, not verified." },
};

export interface VerificationLimits {
  /** How often a subject is checked. */
  intervalMs: number;
  /** How long a passing check counts before it reads "expired". */
  ttlMs: number;
  /** Longest delay after repeated non-passing results. */
  maxBackoffMs: number;
  /** A manual request at most once per this interval per subject. */
  manualSpacingMs: number;
  /** Checks started per pass, across all subjects. */
  maxPerPass: number;
  /** Checks in flight per host. */
  maxPerHost: number;
  /** Checks in flight per registered publisher. */
  maxPerPublisher: number;
  /** Retrieval attempts per check (retryable failures only), as discovery jobs. */
  maxAttempts: number;
}

export const DEFAULT_VERIFICATION_LIMITS: VerificationLimits = {
  intervalMs: 24 * 3600_000,
  ttlMs: 7 * 24 * 3600_000,
  maxBackoffMs: 7 * 24 * 3600_000,
  manualSpacingMs: 10 * 60_000,
  maxPerPass: 10,
  maxPerHost: 1,
  maxPerPublisher: 2,
  maxAttempts: 3,
};

export interface VerificationSchedule {
  id: string;
  resourceId: string;
  scopeKey: string;
  protocol: VerifiableProtocol;
  url: string;
  host: string;
  seed: Seed;
  publisherId?: string;
  enrolledBy: string;
  intervalMs: number;
  /** Present when waiting: the next check's time. */
  dueAt?: string;
  /** Present (true) while a run is in flight. Hash-indexed: in-flight work is read without a scan. */
  inFlight?: true;
  runId?: string;
  runStartedAt?: string;
  correlationId?: string;
  trigger?: string;
  requestedAt?: string;
  requestedBy?: string;
  consecutiveFailures: number;
  lastResult?: string;
  lastCheckedAt?: string;
  lastPassedAt?: string;
  lastFingerprint?: string;
  endpoints?: string[];
  createdAt: string;
  updatedAt: string;
}

export class VerificationError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "INVALID_INPUT" | "FORBIDDEN" | "RATE_LIMITED" | "UNSUPPORTED",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "VerificationError";
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v);
const digestJson = (v: unknown) => `sha256:${sha(JSON.stringify(canon(v) ?? null))}`;
const strip = <T>(r: unknown): T => {
  const { __version: _v, __versionToken: _t, ...rest } = r as Record<string, unknown>;
  return rest as T;
};
const viewerOf = (scopeKey: string): Viewer => ({ scopes: [visibilityOfScope(scopeKey)] });

/** Predicates that are evidence about retrieval, not part of a contract. */
const NON_CONTRACT = new Set(["retrieval"]);

/**
 * The contract a set of observations states, as stable items: one per observed resource
 * (keyed by type and its first identifier), digesting its statements and relationships
 * without any time. Same document content, same fingerprint; whitespace or key order do not
 * matter; one changed skill or operation changes exactly its item.
 */
export function contractOf(observations: readonly Pick<ObservationRecord, "resourceType" | "identifiers" | "statements" | "relationships" | "source">[], options: { documentUrl?: string } = {}): { fingerprint: string; items: Record<string, string> } {
  // Location-independent: the document's own URL is replaced by a placeholder, so the same
  // contract served at two URLs has one fingerprint (what makes "same-contract" detectable).
  const doc = options.documentUrl;
  const local = (text: string) => (doc ? text.split(doc).join("<document>") : text);
  const digestLocal = (v: unknown) => `sha256:${sha(local(JSON.stringify(canon(v) ?? null)))}`;
  const items: Record<string, string> = {};
  for (const o of observations) {
    if (o.source.adapter === "retrieval") continue;
    const id = [...o.identifiers].sort((a, b) => (a.scheme + a.value).localeCompare(b.scheme + b.value)).find((i) => !["hostname", "name"].includes(i.scheme)) ?? o.identifiers[0];
    if (!id) continue;
    const key = local(`${o.resourceType}:${id.scheme}:${id.value}`).slice(0, 500);
    const statements = o.statements.filter((s) => !NON_CONTRACT.has(s.predicate)).map((s) => [s.predicate, s.value]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const relationships = o.relationships.map((r) => [r.kind, r.target.type, r.target.identifiers.map((i) => `${i.scheme}:${i.value}`).sort()]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    // Several observations of one item (e.g. paged lists) merge into one digest.
    const prior = items[key];
    items[key] = digestLocal(prior ? [prior, statements, relationships] : [statements, relationships]);
  }
  const keys = Object.keys(items).sort();
  return { fingerprint: digestJson(keys.map((k) => [k, items[k]])), items: Object.fromEntries(keys.map((k) => [k, items[k]!])) };
}

/** Items added, removed and changed between two contracts. */
export function contractDiff(before: Record<string, string> | undefined, after: Record<string, string> | undefined): { added: string[]; removed: string[]; changed: string[] } {
  const b = before ?? {};
  const a = after ?? {};
  return {
    added: Object.keys(a).filter((k) => !(k in b)).sort(),
    removed: Object.keys(b).filter((k) => !(k in a)).sort(),
    changed: Object.keys(a).filter((k) => k in b && b[k] !== a[k]).sort(),
  };
}

/** Endpoint URLs a resource's current claims name (interfaces and servers), normalized, bounded. */
export function endpointsOf(view: Pick<ResourceView, "display">): string[] {
  const out = new Set<string>();
  const add = (u: unknown) => {
    if (typeof u !== "string") return;
    try {
      const url = new URL(u);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      url.hash = "";
      out.add(url.toString().replace(/\/$/, ""));
    } catch {
      /* not a URL */
    }
  };
  const interfaces = view.display["interfaces"];
  if (Array.isArray(interfaces)) for (const i of interfaces) add((i as { url?: unknown })?.url);
  const servers = view.display["servers"];
  if (Array.isArray(servers)) for (const s of servers) add(typeof s === "string" ? s : (s as { url?: unknown })?.url);
  return [...out].sort().slice(0, 20);
}

export interface VerificationServiceOptions {
  ledger: ResourceLedger;
  discovery: DiscoveryService;
  now?: () => Date;
  limits?: Partial<VerificationLimits>;
}

export interface CheckOutcome {
  target: string;
  outcome: VerificationRecord["outcome"];
  verificationId: string;
  failure?: { category: string; detail?: string };
  contractChanged?: { from: string; to: string; added: string[]; removed: string[]; changed: string[] };
}

export class VerificationService {
  readonly #ledger: ResourceLedger;
  readonly #discovery: DiscoveryService;
  readonly #now: () => Date;
  readonly #watermark: DueWatermark;
  readonly limits: VerificationLimits;

  constructor(options: VerificationServiceOptions) {
    this.#ledger = options.ledger;
    this.#discovery = options.discovery;
    this.#now = options.now ?? (() => new Date());
    this.limits = { ...DEFAULT_VERIFICATION_LIMITS, ...options.limits };
    this.#watermark = new DueWatermark(this.#ledger, "verification", this.#now);
    const db = this.#db as unknown as { collection(n: string): { createIndex?(c: { name: string; type: "hash"; field: string }): void; listIndexes?(): { name: string }[] } };
    for (const [c, f] of [
      [SCHEDULES, "inFlight"],
      [SCHEDULES, "resourceId"],
    ] as const) {
      const col = db.collection(c);
      const name = `${c}_${f}`;
      try {
        if (!col.listIndexes?.().some((i) => i.name === name)) col.createIndex?.({ name, type: "hash", field: f });
      } catch (e) {
        if (!/exist/i.test((e as Error).message)) throw e;
      }
    }
  }

  get #db() {
    return this.#ledger.db;
  }

  #scheduleId(scopeKey: string, resourceId: string) {
    return `vsc_${sha(`${scopeKey}\u0000${resourceId}`).slice(0, 24)}`;
  }

  // ================================================================ subjects

  /**
   * What would be checked for a resource: the descriptor Search can retrieve, or why there is
   * none. A capability is checked through the resource that exposes it.
   */
  async subject(resourceId: string, viewer: Viewer): Promise<{ resourceId: string; scopeKey: string; protocol: string; supported: boolean; url?: string; seed?: Seed; reason?: string; via?: string; federated?: boolean }> {
    let view = await this.#ledger.describe(resourceId, viewer);
    let via: string | undefined;
    if (view.resource.type === "capability") {
      const provider = view.relationships.incoming.find((r) => r.kind === "exposes" || r.kind === "implements");
      if (!provider) return { resourceId: view.resource.id, scopeKey: view.resource.scopeKey, protocol: "unknown", supported: false, reason: "no resource Search knows exposes this capability" };
      via = view.resource.id;
      view = await this.#ledger.describe(provider.from, viewer);
    }
    const id = (scheme: string) => view.identifiers.find((i) => i.scheme === scheme)?.value;
    const base = { resourceId: view.resource.id, scopeKey: view.resource.scopeKey, ...(via ? { via } : {}) };
    // An import from a federation peer: its canonical URL is a peer's statement, so Search checks
    // that URL itself. The result is recorded on the import; the content binds to its own origin.
    const fed = view.display["federation.provenance"] as { protocol?: unknown; canonicalUrl?: unknown } | undefined;
    if (view.identifiers.some((i) => i.scheme === "federation-ref") && fed && typeof fed.canonicalUrl === "string") {
      const url = fed.canonicalUrl;
      const fb = { ...base, federated: true };
      if (fed.protocol === "appport") return { ...fb, protocol: "appport", supported: true, url: new URL(url).origin, seed: { kind: "appport", url: new URL(url).origin } };
      if (fed.protocol === "a2a") return { ...fb, protocol: "a2a", supported: true, url, seed: { kind: "document", url, adapter: "a2a-agent-card" } };
      if (fed.protocol === "openapi") return { ...fb, protocol: "openapi", supported: true, url, seed: { kind: "document", url, adapter: "openapi" } };
      const p = String(fed.protocol ?? "unknown");
      return { ...fb, protocol: p, supported: false, reason: PROTOCOL_SUPPORT[p]?.reason ?? "Search cannot check this protocol's description" };
    }
    const appport = id("appport-origin");
    if (appport) return { ...base, protocol: "appport", supported: true, url: appport, seed: { kind: "appport", url: appport } };
    const card = id("a2a-agent-card");
    if (card) return { ...base, protocol: "a2a", supported: true, url: card, seed: { kind: "document", url: card, adapter: "a2a-agent-card" } };
    const openapi = id("openapi-document");
    if (openapi) return { ...base, protocol: "openapi", supported: true, url: openapi, seed: { kind: "document", url: openapi, adapter: "openapi" } };
    if (id("mcp-endpoint") || id("mcp-registry-name")) return { ...base, protocol: "mcp", supported: false, reason: PROTOCOL_SUPPORT["mcp"]!.reason! };
    return { ...base, protocol: "web", supported: false, reason: "the resource has no machine-readable description (A2A card, OpenAPI document or AppPort origin) Search can check" };
  }

  async #schedule(scopeKey: string, resourceId: string): Promise<(VerificationSchedule & { __version: number }) | null> {
    return (await this.#db.collection(SCHEDULES).get(this.#scheduleId(scopeKey, resourceId))) as (VerificationSchedule & { __version: number }) | null;
  }

  /** Write a schedule if unchanged since read; returns false when another writer won. */
  async #save(prior: (VerificationSchedule & { __version?: number }) | null, next: VerificationSchedule): Promise<boolean> {
    const clean = JSON.parse(JSON.stringify({ ...next, updatedAt: this.#now().toISOString() })) as VerificationSchedule;
    try {
      await this.#db.transaction(async (tx) => {
        tx.collection(SCHEDULES).set(clean.id, clean as never, (prior?.__version !== undefined ? { ifVersion: prior.__version } : { requireAbsent: true }) as never);
      });
    } catch (e) {
      if (/precondition|version|conflict|exists/i.test((e as Error).message) || ["PRECONDITION_FAILED", "CONFLICT"].includes((e as { code?: string }).code ?? "")) return false;
      throw e;
    }
    if (clean.dueAt) await this.#watermark.lower(clean.dueAt);
    return true;
  }

  /**
   * Enroll a resource for scheduled verification (idempotent). Returns the schedule, or the
   * reason the resource cannot be checked. `dueAt` defaults to now.
   */
  async enroll(resourceId: string, viewer: Viewer, input: { by: string; publisherId?: string; dueAt?: string }): Promise<{ schedule?: VerificationSchedule; supported: boolean; reason?: string; protocol: string }> {
    const s = await this.subject(resourceId, viewer);
    if (!s.supported || !s.seed || !s.url) return { supported: false, protocol: s.protocol, ...(s.reason ? { reason: s.reason } : {}) };
    for (let attempt = 0; attempt < 5; attempt++) {
      const prior = await this.#schedule(s.scopeKey, s.resourceId);
      if (prior && prior.url === s.url && (!input.publisherId || prior.publisherId === input.publisherId) && (prior.dueAt || prior.inFlight)) return { schedule: strip(prior), supported: true, protocol: s.protocol };
      const now = this.#now().toISOString();
      const next: VerificationSchedule = prior
        ? { ...strip<VerificationSchedule>(prior), url: s.url, seed: s.seed, host: new URL(s.url).host, protocol: s.protocol as VerifiableProtocol, ...(input.publisherId ? { publisherId: input.publisherId } : {}), ...(!prior.dueAt && !prior.inFlight ? { dueAt: input.dueAt ?? now } : {}) }
        : {
            id: this.#scheduleId(s.scopeKey, s.resourceId),
            resourceId: s.resourceId,
            scopeKey: s.scopeKey,
            protocol: s.protocol as VerifiableProtocol,
            url: s.url,
            host: new URL(s.url).host,
            seed: s.seed,
            ...(input.publisherId ? { publisherId: input.publisherId } : {}),
            enrolledBy: input.by,
            intervalMs: this.limits.intervalMs,
            dueAt: input.dueAt ?? now,
            consecutiveFailures: 0,
            createdAt: now,
            updatedAt: now,
          };
      if (await this.#save(prior, next)) return { schedule: next, supported: true, protocol: s.protocol };
    }
    throw new VerificationError("INVALID_INPUT", "the schedule changed concurrently; retry");
  }

  /**
   * Ask for a check now (an operator, or the registered publisher of the resource). Queued:
   * the next pass starts it within the same budgets as scheduled checks. Rate-limited per
   * subject. For a protocol Search cannot check, an `unverifiable` record states why.
   */
  async request(resourceId: string, viewer: Viewer, input: { requestedBy: string; publisherId?: string; reason?: string }): Promise<{ queued: boolean; protocol: string; supported: boolean; reason?: string; schedule?: VerificationSchedule; verificationId?: string }> {
    const s = await this.subject(resourceId, viewer);
    if (input.publisherId) {
      const reg = await this.#ledger.getRegistration(s.resourceId, viewer);
      if (reg?.publisherId !== input.publisherId) throw new VerificationError("FORBIDDEN", "a publisher may request verification only of a resource registered to it");
    }
    if (!s.supported) {
      const at = this.#now().toISOString();
      const v = await this.#ledger.recordVerification(
        {
          resourceId: s.resourceId,
          dimension: "protocol",
          target: `${s.protocol}:descriptor`,
          outcome: "unverifiable",
          method: DESCRIPTOR_METHOD,
          verifier: VERIFIER,
          checkedAt: at,
          startedAt: at,
          correlationId: `vrq_${sha(`${s.resourceId}\u0000${at}`).slice(0, 20)}`,
          protocol: { name: s.protocol },
          failure: { category: "protocol-not-inspectable", detail: s.reason ?? "unsupported" },
          evidence: { kind: "verification.unsupported", data: { requestedBy: input.requestedBy, ...(input.reason ? { reason: input.reason.slice(0, 300) } : {}), support: PROTOCOL_SUPPORT[s.protocol] ?? null } },
        },
        viewer,
        { idempotencyKey: `unsupported:${s.protocol}:${at.slice(0, 15)}` },
      );
      return { queued: false, protocol: s.protocol, supported: false, ...(s.reason ? { reason: s.reason } : {}), verificationId: v.id };
    }
    const enrolled = await this.enroll(s.resourceId, viewer, { by: input.requestedBy, ...(input.publisherId ? { publisherId: input.publisherId } : {}) });
    for (let attempt = 0; attempt < 5; attempt++) {
      const prior = (await this.#schedule(s.scopeKey, s.resourceId))!;
      const now = this.#now();
      // Manual requests are spaced whatever the schedule's state, so the answer does not depend on
      // how quickly the worker picked up the previous one.
      if (prior.requestedAt && now.getTime() - Date.parse(prior.requestedAt) < this.limits.manualSpacingMs) {
        throw new VerificationError("RATE_LIMITED", `a check of this resource was requested less than ${Math.round(this.limits.manualSpacingMs / 60_000)} minutes ago`, { retryAfterMs: this.limits.manualSpacingMs - (now.getTime() - Date.parse(prior.requestedAt)) });
      }
      if (prior.inFlight) return { queued: true, protocol: s.protocol, supported: true, schedule: strip(prior) };
      const next: VerificationSchedule = { ...strip<VerificationSchedule>(prior), dueAt: now.toISOString(), requestedAt: now.toISOString(), requestedBy: input.requestedBy, trigger: "request" };
      if (await this.#save(prior, next)) return { queued: true, protocol: s.protocol, supported: true, schedule: next };
    }
    void enrolled;
    throw new VerificationError("INVALID_INPUT", "the schedule changed concurrently; retry");
  }

  // ================================================================ the pass

  /**
   * One pass: settle checks whose runs finished, then start due checks within budgets
   * (per pass, per host, per publisher). Reads no schedule when nothing is due and nothing
   * is in flight. Safe from several workers: schedule versions decide.
   */
  async tick(): Promise<{ settled: number; started: number; scanned: boolean }> {
    let settled = 0;
    let started = 0;
    const inFlight = await this.#all<VerificationSchedule & { __version: number }>([{ field: "inFlight", eq: true }]);
    for (const s of inFlight) if (await this.#settleRun(s).catch(() => false)) settled++;
    const now = this.#now().toISOString();
    const before = await this.#watermark.read();
    if (before && before.earliestDueAt > now) return { settled, started, scanned: false };
    const waiting = (await this.#all<VerificationSchedule & { __version: number }>([])).filter((s) => !s.inFlight && s.dueAt);
    const due = waiting.filter((s) => s.dueAt! <= now).sort((a, b) => a.dueAt!.localeCompare(b.dueAt!) || a.id.localeCompare(b.id));
    const stillInFlight = settled ? await this.#all<VerificationSchedule & { __version: number }>([{ field: "inFlight", eq: true }]) : inFlight;
    const perHost = new Map<string, number>();
    const perPublisher = new Map<string, number>();
    for (const s of stillInFlight) {
      perHost.set(s.host, (perHost.get(s.host) ?? 0) + 1);
      if (s.publisherId) perPublisher.set(s.publisherId, (perPublisher.get(s.publisherId) ?? 0) + 1);
    }
    const startedIds = new Set<string>();
    for (const s of due) {
      if (started >= this.limits.maxPerPass) break;
      if ((perHost.get(s.host) ?? 0) >= this.limits.maxPerHost) continue;
      if (s.publisherId && (perPublisher.get(s.publisherId) ?? 0) >= this.limits.maxPerPublisher) continue;
      if (await this.#start(s).catch(() => false)) {
        started++;
        startedIds.add(s.id);
        perHost.set(s.host, (perHost.get(s.host) ?? 0) + 1);
        if (s.publisherId) perPublisher.set(s.publisherId, (perPublisher.get(s.publisherId) ?? 0) + 1);
      }
    }
    const left = waiting.filter((s) => !startedIds.has(s.id)).map((s) => s.dueAt!).sort()[0] ?? NEVER;
    await this.#watermark.settle(before, left);
    return { settled, started, scanned: true };
  }

  async #all<T>(where: unknown[]): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = (await this.#db.query({ collection: SCHEDULES, where, limit: 1000, ...(cursor ? { cursor } : {}) } as never)) as { records: unknown[]; nextCursor?: string; exhausted?: boolean };
      out.push(...(page.records as T[]));
      if (page.exhausted || !page.nextCursor || out.length >= 100_000) return out;
      cursor = page.nextCursor;
    }
  }

  async #start(s: VerificationSchedule & { __version: number }): Promise<boolean> {
    const fresh = await this.#schedule(s.scopeKey, s.resourceId);
    if (!fresh || fresh.inFlight || !fresh.dueAt || fresh.dueAt > this.#now().toISOString()) return false;
    const view = await this.#ledger.describe(fresh.resourceId, viewerOf(fresh.scopeKey)).catch(() => null);
    // A merged-away, retired (withdrawn) or suspended subject is not checked; its history stays.
    if (!view || view.resource.status !== "active") {
      return this.#save(fresh, { ...strip<VerificationSchedule>(fresh), dueAt: undefined as never, lastResult: view ? `skipped:${view.resource.status}` : "skipped:missing" });
    }
    const run = await this.#startRun(fresh);
    const correlationId = `vrq_${sha(`${fresh.id}\u0000${run.id}`).slice(0, 20)}`;
    const ok = await this.#save(fresh, { ...strip<VerificationSchedule>(fresh), dueAt: undefined as never, inFlight: true, runId: run.id, runStartedAt: this.#now().toISOString(), correlationId, trigger: fresh.trigger ?? "schedule" });
    return ok;
  }

  #startRun(s: Pick<VerificationSchedule, "seed" | "scopeKey">): Promise<DiscoveryRun> {
    // Bounded exactly like a publication refresh: one descriptor (AppPort counts 3), one host, no follow-ups.
    return this.#discovery.startRun({ seeds: [s.seed], visibility: visibilityOfScope(s.scopeKey), policy: { maxRequests: 4, perHostRequests: 4, maxHosts: 1, maxDepth: 0, followUps: [], maxAttempts: this.limits.maxAttempts, sameOriginRedirects: true } });
  }

  async #settleRun(s: VerificationSchedule & { __version: number }): Promise<boolean> {
    const run = await this.#discovery.getRun(s.runId!);
    if (!run) {
      // The run record is gone (should not happen): reschedule rather than stay stuck.
      return this.#save(s, { ...strip<VerificationSchedule>(s), inFlight: undefined as never, runId: undefined as never, dueAt: this.#now().toISOString() });
    }
    if (run.status !== "completed" && !(await this.#discovery.completeIfSettled(run.id))) return false;
    await this.evaluateRun(s.resourceId, s.scopeKey, run.id, { trigger: s.trigger ?? "schedule", ...(s.correlationId ? { correlationId: s.correlationId } : {}) });
    return true;
  }

  // ================================================================ evaluation

  /**
   * Decide what a completed one-descriptor discovery run shows about a subject and record it.
   * Used for scheduled and requested checks, and for publication refresh runs (so a published
   * document is not retrieved twice). Idempotent per run.
   */
  async evaluateRun(resourceId: string, scopeKey: string, runId: string, options: { trigger: string; correlationId?: string; publisherId?: string }): Promise<CheckOutcome[]> {
    const viewer = viewerOf(scopeKey);
    const run = await this.#discovery.getRun(runId);
    if (!run) throw new VerificationError("NOT_FOUND", `run ${runId} not found`);
    const task: DiscoveryTask | undefined = (await this.#discovery.tasks(runId))[0];
    const resolved = await this.subject(resourceId, viewer);
    if (!resolved.supported) return [];
    // The URL this run retrieved decides, not the subject's identifiers now: the run itself may
    // have added an identifier (e.g. content reached through a redirect).
    const seedUrl = run.seeds[0]?.url;
    const s = { ...resolved, url: run.seeds[0]?.kind === "appport" ? new URL(seedUrl!).origin : (seedUrl ?? resolved.url) };
    const target = `${s.protocol}:descriptor`;
    const correlationId = options.correlationId ?? `vrq_${sha(`${s.resourceId}\u0000${runId}`).slice(0, 20)}`;
    const at = this.#now().toISOString();
    const outcome = task?.outcome;
    const history = await this.#ledger.verifications(s.resourceId, viewer, { dimension: "protocol", target });
    const previousWithContract = [...history].reverse().find((v) => v.contract);
    const references: NonNullable<VerificationInput["references"]> = { run: runId, ...(task ? { task: task.id } : {}), ...(outcome?.observationIds?.length ? { observations: outcome.observationIds.slice(0, 200) } : {}), ...(outcome?.contentRef ? { content: outcome.contentRef } : {}) };
    const retrieval = outcome?.retrieval ?? outcome?.retrievals?.at(-1);
    const data: Record<string, unknown> = {
      trigger: options.trigger,
      url: s.url,
      task: task ? { status: task.status, attempts: task.attempts } : null,
      ...(retrieval ? { retrieval: { status: retrieval.status ?? null, ok: retrieval.ok, category: retrieval.category ?? null, contentHash: retrieval.contentHash ?? null, finalUrl: retrieval.finalUrl, redirects: retrieval.redirects, durationMs: retrieval.durationMs, notModified: retrieval.notModified ?? false } } : {}),
      findings: (outcome?.findings ?? []).filter((f) => f.severity !== "info" || f.code.endsWith("remote-ref")).slice(0, 20).map((f) => ({ severity: f.severity, code: f.code, message: f.message.slice(0, 200) })),
    };

    let decision: Pick<VerificationInput, "outcome"> & { failure?: { category: string; detail?: string }; contract?: ObservedContract };
    const status = task?.status ?? "missing";
    if (status === "succeeded" || status === "not-modified") {
      const parsed = outcome?.adapter?.status === "parsed" || status === "not-modified";
      // An import is checked through the document at its canonical URL: that document binds to a
      // resource at its own origin (never the import), so any resource it describes counts.
      const mine = resolved.federated ? (outcome?.resourceIds ?? []).length > 0 : (outcome?.resourceIds ?? []).includes(s.resourceId);
      // A description must come from its own origin: content reached through a redirect to
      // another origin says nothing about this one, even when it names the same endpoints.
      const finalOrigin = retrieval?.finalUrl ? new URL(retrieval.finalUrl).origin : undefined;
      const crossOrigin = !!finalOrigin && finalOrigin !== new URL(s.url!).origin;
      if (crossOrigin) decision = { outcome: "failed", failure: { category: "cross-origin-redirect", detail: `the description at ${s.url} redirected to ${finalOrigin}` } };
      else if (!parsed) decision = { outcome: "failed", failure: { category: outcome?.adapter?.status === "empty" ? "empty-document" : "invalid-document", detail: "the retrieved document did not parse as a description" } };
      else if (outcome?.conflicts) decision = { outcome: "inconclusive", failure: { category: "identity-conflict", detail: "the document's identifiers match several resources; Search did not attach it" } };
      else if (!mine) decision = { outcome: "failed", failure: { category: "identity-mismatch", detail: "the document at this URL no longer describes this resource" } };
      else {
        let contract: ObservedContract;
        if (status === "not-modified" && previousWithContract?.contract) contract = previousWithContract.contract;
        else {
          const observations = await this.#ledger.observations(outcome?.observationIds ?? [], viewer);
          const c = contractOf(observations, { documentUrl: s.url! });
          const primary = observations.find((o) => o.identifiers.some((i) => s.url && i.value === s.url)) ?? observations[0];
          const native = primary?.statements.find((x) => x.predicate === "native")?.value as { documentVersion?: unknown; protocolVersion?: unknown } | undefined;
          const remoteRefs = (outcome?.findings ?? []).filter((f) => f.code === "openapi.remote-ref").length;
          contract = {
            fingerprint: c.fingerprint,
            ...(typeof native?.documentVersion === "string" ? { version: native.documentVersion } : {}),
            ...(typeof native?.protocolVersion === "string" ? { protocolVersion: native.protocolVersion } : outcome?.protocol?.version ? { protocolVersion: outcome.protocol.version } : {}),
            complete: remoteRefs === 0,
            items: Object.fromEntries(Object.entries(c.items).slice(0, 1000)),
          };
          if (remoteRefs) data["unresolvedRemoteRefs"] = remoteRefs;
        }
        decision = { outcome: "verified", contract };
        // AppPort: the descriptor is only as good as AppPort's own reference verification of it.
        if (s.protocol === "appport") {
          const refSubject = resolved.federated ? (outcome?.resourceIds?.[0] ?? s.resourceId) : s.resourceId;
          const ref = (await this.#ledger.verifications(refSubject, viewer, { dimension: "protocol", target: "appport/1" })).filter((v) => v.checkedAt >= run.createdAt).at(-1);
          if (ref && ref.outcome !== "verified") decision = { outcome: "failed", failure: { category: "appport-reference-failed", detail: "AppPort discovery did not verify the application's description" }, contract };
          if (ref) references.verifications = [ref.id];
        }
      }
    } else if (status === "absent") decision = { outcome: "failed", failure: { category: "descriptor-absent", detail: `the description is no longer served at ${s.url} (${outcome?.error?.status ?? "404/410"})` } };
    else if (status === "skipped") decision = { outcome: "inconclusive", failure: { category: outcome?.error?.category ?? "robots", detail: outcome?.error?.message?.slice(0, 300) ?? "not retrieved" } };
    else if (status === "dead-letter") decision = { outcome: "unavailable", failure: { category: outcome?.error?.category ?? "unavailable", detail: outcome?.error?.message?.slice(0, 300) ?? "retries exhausted" } };
    else if (status === "failed") {
      const category = outcome?.error?.category ?? "failed";
      const swagger = (outcome?.findings ?? []).some((f) => f.code === "openapi.swagger2-unsupported");
      if (swagger) decision = { outcome: "unverifiable", failure: { category: "unsupported-version", detail: "Swagger 2.0 is not supported; only OpenAPI 3.0/3.1 documents are checked" } };
      else if (category === "redirect-blocked") decision = { outcome: "failed", failure: { category: "cross-origin-redirect", detail: `the description at ${s.url} redirected off its origin; the check refuses to follow it (${outcome?.error?.message?.slice(0, 200) ?? "redirect-blocked"})` } };
      else if (DESTINATION_REFUSALS.has(category)) decision = { outcome: "inconclusive", failure: { category: "destination-refused", detail: outcome?.error?.message?.slice(0, 300) ?? category } };
      else decision = { outcome: "failed", failure: { category, detail: outcome?.error?.message?.slice(0, 300) ?? "" } };
    } else decision = { outcome: "inconclusive", failure: { category: "run-incomplete", detail: `the check's run ended with task status ${status}` } };

    let contractChanged: CheckOutcome["contractChanged"];
    if (decision.contract && previousWithContract?.contract && previousWithContract.contract.fingerprint !== decision.contract.fingerprint) {
      const diff = contractDiff(previousWithContract.contract.items, decision.contract.items);
      contractChanged = { from: previousWithContract.contract.fingerprint, to: decision.contract.fingerprint, ...diff };
      data["contractChange"] = { ...contractChanged, previousVerificationId: previousWithContract.id, added: diff.added.slice(0, 50), removed: diff.removed.slice(0, 50), changed: diff.changed.slice(0, 50) };
    }

    const record = await this.#ledger.recordVerification(
      {
        resourceId: s.resourceId,
        dimension: "protocol",
        target,
        outcome: decision.outcome,
        method: DESCRIPTOR_METHOD,
        verifier: { ...VERIFIER, originalId: s.url! },
        checkedAt: at,
        startedAt: run.createdAt,
        correlationId,
        protocol: { name: s.protocol, ...(decision.contract?.protocolVersion ? { version: decision.contract.protocolVersion } : {}) },
        ...(decision.outcome === "verified" ? { expiresAt: new Date(Date.parse(at) + this.limits.ttlMs).toISOString() } : {}),
        ...(decision.contract ? { contract: decision.contract } : {}),
        ...(decision.failure ? { failure: decision.failure } : {}),
        references,
        evidence: { kind: "search.descriptor-check", ...(retrieval?.contentHash ? { digest: retrieval.contentHash } : {}), ...(outcome?.contentRef ? { ref: outcome.contentRef } : {}), data },
      },
      viewer,
      { idempotencyKey: `descriptor:${runId}` },
    );
    const results: CheckOutcome[] = [{ target, outcome: record.outcome, verificationId: record.id, ...(record.failure ? { failure: record.failure } : {}), ...(contractChanged ? { contractChanged } : {}) }];

    if (record.outcome === "verified" && resolved.federated) {
      // The same check is this installation's check of the local resource the document binds to,
      // so both carry it and the existing same-contract association relates them (never a merge).
      const local = (outcome?.resourceIds ?? []).find((id) => id !== s.resourceId);
      if (local) {
        const { id: _id, scopeKey: _sk, recordedAt: _ra, fingerprint: _fp, ...input } = record;
        const lr = await this.#ledger.recordVerification({ ...input, resourceId: local }, viewer, { idempotencyKey: `descriptor:${runId}:local` }).catch(() => null);
        if (lr) await this.relate(local, viewer, lr).catch(() => undefined);
      }
      results.push(await this.#federationConsistency(s.resourceId, s.protocol, record, viewer, { at, runId, correlationId }));
    }
    if (record.outcome === "verified") {
      const consistency = await this.#declaredConsistency(s.resourceId, s.protocol, viewer, { at, runId, correlationId });
      if (consistency) results.push(consistency);
      await this.relate(s.resourceId, viewer, record).catch(() => undefined);
    }

    // Scheduling state follows the decision.
    for (let attempt = 0; attempt < 5; attempt++) {
      const prior = await this.#schedule(s.scopeKey, s.resourceId);
      if (!prior) break;
      const passed = record.outcome === "verified";
      const failures = passed ? 0 : prior.consecutiveFailures + 1;
      const delay = passed ? prior.intervalMs : Math.min(this.limits.maxBackoffMs, prior.intervalMs * 2 ** Math.min(failures - 1, 6));
      const next: VerificationSchedule = {
        ...strip<VerificationSchedule>(prior),
        inFlight: undefined as never,
        runId: undefined as never,
        runStartedAt: undefined as never,
        correlationId: undefined as never,
        trigger: undefined as never,
        dueAt: record.outcome === "unverifiable" ? (undefined as never) : new Date(Date.parse(at) + delay).toISOString(),
        consecutiveFailures: failures,
        lastResult: record.outcome,
        lastCheckedAt: at,
        ...(passed ? { lastPassedAt: at } : {}),
        ...(record.contract ? { lastFingerprint: record.contract.fingerprint } : {}),
        ...(options.publisherId ? { publisherId: options.publisherId } : {}),
      };
      // A run this schedule did not start (a publication refresh) leaves an in-flight run alone.
      if (prior.inFlight && prior.runId !== runId) {
        next.inFlight = true;
        next.runId = prior.runId!;
        delete next.dueAt;
      }
      if (await this.#save(prior, next)) break;
    }
    return results;
  }

  /**
   * For an import: does the contract this installation observed at the canonical URL match the
   * fingerprint the originating network reported? The remote report is a claim; this is the check.
   */
  async #federationConsistency(resourceId: string, protocol: string, record: VerificationRecord, viewer: Viewer, ctx: { at: string; runId: string; correlationId: string }): Promise<CheckOutcome> {
    const view = await this.#ledger.describe(resourceId, viewer);
    const remote = view.display["federation.remoteVerification"] as { protocol?: { fingerprint?: unknown; outcome?: unknown; checkedAt?: unknown } } | undefined;
    const declared = typeof remote?.protocol?.fingerprint === "string" ? remote.protocol.fingerprint : undefined;
    const observed = record.contract?.fingerprint;
    const outcome = !declared ? "inconclusive" : declared === observed ? "verified" : "failed";
    const r = await this.#ledger.recordVerification(
      {
        resourceId,
        dimension: "protocol",
        target: "federation:declared-consistency",
        outcome,
        method: FEDERATION_CONSISTENCY_METHOD,
        verifier: VERIFIER,
        checkedAt: ctx.at,
        correlationId: ctx.correlationId,
        protocol: { name: protocol },
        ...(outcome === "verified" ? { expiresAt: new Date(Date.parse(ctx.at) + this.limits.ttlMs).toISOString() } : {}),
        ...(outcome === "failed" ? { failure: { category: "remote-contract-mismatch", detail: "the contract observed here differs from the one the originating network reported" } } : {}),
        ...(outcome === "inconclusive" ? { failure: { category: "no-remote-fingerprint", detail: "the originating network reported no contract fingerprint to compare" } } : {}),
        references: { run: ctx.runId, verifications: [record.id] },
        evidence: { kind: "search.federation-consistency", data: { reportedFingerprint: declared ?? null, reportedOutcome: typeof remote?.protocol?.outcome === "string" ? remote.protocol.outcome : null, reportedCheckedAt: typeof remote?.protocol?.checkedAt === "string" ? remote.protocol.checkedAt : null, observedFingerprint: observed ?? null } },
      },
      viewer,
      { idempotencyKey: `federation-consistency:${ctx.runId}` },
    );
    return { target: r.target!, outcome: r.outcome, verificationId: r.id, ...(r.failure ? { failure: r.failure } : {}) };
  }

  /**
   * Compare what the registered publisher submitted with what Search retrieved: the
   * capabilities each advertises and the interfaces each states. Only when both exist.
   */
  async #declaredConsistency(resourceId: string, protocol: string, viewer: Viewer, ctx: { at: string; runId: string; correlationId: string }): Promise<CheckOutcome | null> {
    const reg = await this.#ledger.getRegistration(resourceId, viewer).catch(() => null);
    if (!reg) return null;
    const view = await this.#ledger.describe(resourceId, viewer);
    const publisherKey = `publisher:${reg.publisherId}`;
    if (!view.evidence.declaredBy.includes(publisherKey)) return null;
    const crawlerKey = "crawler:appport-search";
    const target = { resourceType: view.resource.type, identifiers: view.identifiers as never };
    const [declared, observed] = await Promise.all([advertisedBy(this.#ledger, viewer, target, publisherKey), advertisedBy(this.#ledger, viewer, target, crawlerKey)]);
    const declaredOnly = [...declared.ids].filter((x) => !observed.ids.has(x)).sort();
    const observedOnly = [...observed.ids].filter((x) => !declared.ids.has(x)).sort();
    const claim = (key: string, predicate: string) => view.claims[predicate]?.find((c) => c.sourceKey === key)?.value;
    const interfacesDiffer = claim(publisherKey, "interfaces") !== undefined && claim(crawlerKey, "interfaces") !== undefined && digestJson(claim(publisherKey, "interfaces")) !== digestJson(claim(crawlerKey, "interfaces"));
    const consistent = declaredOnly.length === 0 && observedOnly.length === 0 && !interfacesDiffer;
    const record = await this.#ledger.recordVerification(
      {
        resourceId,
        dimension: "protocol",
        target: `${protocol}:declared-consistency`,
        outcome: consistent ? "verified" : "failed",
        method: CONSISTENCY_METHOD,
        verifier: VERIFIER,
        checkedAt: ctx.at,
        correlationId: ctx.correlationId,
        protocol: { name: protocol },
        ...(consistent ? { expiresAt: new Date(Date.parse(ctx.at) + this.limits.ttlMs).toISOString() } : { failure: { category: "declared-contract-mismatch", detail: `${declaredOnly.length} declared but not observed, ${observedOnly.length} observed but not declared${interfacesDiffer ? ", interfaces differ" : ""}` } }),
        references: { run: ctx.runId },
        evidence: { kind: "search.declared-vs-observed", data: { publisher: publisherKey, observedBy: crawlerKey, declaredCapabilities: declared.ids.size, observedCapabilities: observed.ids.size, declaredOnly: declaredOnly.slice(0, 50), observedOnly: observedOnly.slice(0, 50), interfacesDiffer } },
      },
      viewer,
      { idempotencyKey: `consistency:${ctx.runId}` },
    );
    return { target: record.target!, outcome: record.outcome, verificationId: record.id, ...(record.failure ? { failure: record.failure } : {}) };
  }

  // ================================================================ relationships

  /**
   * Relate a just-verified resource to others in its scope by Search's own evidence: an
   * identical contract fingerprint (exact) or a shared endpoint URL (strong). A pair held by
   * two different publishers is "disputed". An association the latest evidence no longer
   * supports becomes "superseded". Never a merge.
   */
  async relate(resourceId: string, viewer: Viewer, record: VerificationRecord): Promise<void> {
    const at = record.checkedAt;
    const scopeKey = record.scopeKey;
    const regOf = async (id: string) => (await this.#ledger.getRegistration(id, viewer).catch(() => null))?.publisherId;
    const mine = await regOf(resourceId);
    const status = async (other: string): Promise<AssociationRecord["status"]> => {
      const theirs = await regOf(other);
      return mine && theirs && mine !== theirs ? "disputed" : "current";
    };
    const existing = await this.#ledger.associations(resourceId, viewer);
    const supported = new Set<string>();

    // Same contract: the other resource's latest check of the same target observed this fingerprint.
    if (record.contract) {
      const others = new Set((await this.#ledger.verificationsByFingerprint(record.contract.fingerprint, scopeKey)).filter((v) => v.resourceId !== resourceId && v.target === record.target).map((v) => v.resourceId));
      for (const other of others) {
        const latest = (await this.#ledger.verifications(other, viewer, { dimension: "protocol", target: record.target! }).catch(() => [])).filter((v) => v.contract).at(-1);
        if (latest?.contract?.fingerprint !== record.contract.fingerprint) continue;
        const a = await this.#ledger.associate({ kind: "same-contract", a: resourceId, b: other, strength: "exact", method: "verification.fingerprint", basis: record.contract.fingerprint, status: await status(other), reason: "both resources' latest checks observed the identical contract", verifications: [record.id, latest.id], at }, viewer);
        supported.add(a.id);
      }
    }

    // Shared endpoint: kept in a small index of endpoint -> resources, per scope.
    const view = await this.#ledger.describe(resourceId, viewer);
    const endpoints = endpointsOf(view);
    const schedule = await this.#schedule(scopeKey, resourceId);
    const before = new Set(schedule?.endpoints ?? []);
    for (const url of new Set([...before, ...endpoints])) {
      const id = `vep_${sha(`${scopeKey}\u0000${url}`).slice(0, 24)}`;
      for (let attempt = 0; attempt < 5; attempt++) {
        const rec = (await this.#db.collection(ENDPOINTS).get(id)) as { id: string; url: string; scopeKey: string; resourceIds: string[]; __version?: number } | null;
        const ids = new Set(rec?.resourceIds ?? []);
        if (endpoints.includes(url)) ids.add(resourceId);
        else ids.delete(resourceId);
        const next = { id, url, scopeKey, resourceIds: [...ids].sort().slice(0, 50) };
        try {
          await this.#db.transaction(async (tx) => {
            tx.collection(ENDPOINTS).set(id, next as never, (rec ? { ifVersion: rec.__version } : { requireAbsent: true }) as never);
          });
        } catch (e) {
          if (/precondition|version|conflict|exists/i.test((e as Error).message)) continue;
          throw e;
        }
        if (endpoints.includes(url)) {
          for (const other of next.resourceIds.filter((x) => x !== resourceId)) {
            const otherView = await this.#ledger.describe(other, viewer).catch(() => null);
            if (!otherView || !endpointsOf(otherView).includes(url)) continue;
            const a = await this.#ledger.associate({ kind: "shares-endpoint", a: resourceId, b: other, strength: "strong", method: "verification.endpoint", basis: url, status: await status(other), reason: "both resources' current descriptions name this endpoint", verifications: [record.id], at }, viewer);
            supported.add(a.id);
          }
        }
        break;
      }
    }
    if (schedule) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const prior = await this.#schedule(scopeKey, resourceId);
        if (!prior || (await this.#save(prior, { ...strip<VerificationSchedule>(prior), endpoints }))) break;
      }
    }

    // What this resource's current evidence no longer supports.
    for (const a of existing) {
      if (supported.has(a.id) || a.status === "superseded") continue;
      const other = a.a === resourceId ? a.b : a.a;
      await this.#ledger.associate({ kind: a.kind, a: resourceId, b: other, strength: a.strength, method: a.method, basis: a.basis, status: "superseded", reason: a.kind === "same-contract" ? "the contracts no longer match" : "the endpoint is no longer shared", verifications: [record.id], at }, viewer).catch(() => undefined);
    }
  }

  // ================================================================ reads

  /**
   * Verification state of a resource as the viewer may see it: what can be checked, the latest
   * result per check, the last pass, expiry and schedule. Reads ledger records; nothing here is
   * an authority of its own.
   */
  async status(resourceId: string, viewer: Viewer) {
    const s = await this.subject(resourceId, viewer);
    const records = await this.#ledger.verifications(s.resourceId, viewer);
    const now = this.#now().toISOString();
    const checks: Record<string, unknown>[] = [];
    const targets = [...new Set(records.filter((r) => r.dimension === "protocol" || r.dimension === "capability" || r.dimension === "endpoint").map((r) => `${r.dimension}\u0000${r.target ?? "*"}`))];
    for (const key of targets) {
      const [dimension, target] = key.split("\u0000") as [string, string];
      const list = records.filter((r) => r.dimension === dimension && (r.target ?? "*") === target);
      const latest = list.at(-1)!;
      const lastPass = [...list].reverse().find((r) => r.outcome === "verified");
      const expired = latest.outcome === "verified" && !!latest.expiresAt && latest.expiresAt <= now;
      checks.push({
        dimension,
        target,
        result: expired ? "expired" : latest.outcome === "verified" ? "passed" : latest.outcome,
        checkedAt: latest.checkedAt,
        method: latest.method,
        verifier: `${latest.verifier.kind}:${latest.verifier.id}/${latest.verifier.adapter}@${latest.verifier.adapterVersion}`,
        ...(latest.expiresAt ? { expiresAt: latest.expiresAt } : {}),
        ...(latest.failure ? { failure: latest.failure } : {}),
        ...(latest.contract ? { contract: { fingerprint: latest.contract.fingerprint, version: latest.contract.version ?? null, protocolVersion: latest.contract.protocolVersion ?? null, complete: latest.contract.complete, items: Object.keys(latest.contract.items ?? {}).length } } : {}),
        lastPassedAt: lastPass?.checkedAt ?? null,
        verificationId: latest.id,
        attempts: list.length,
      });
    }
    const schedule = s.supported ? await this.#schedule(s.scopeKey, s.resourceId) : null;
    const ownership = records.filter((r) => r.dimension === "ownership");
    return {
      resourceId: s.resourceId,
      ...(s.via ? { checkedThrough: { capability: s.via, provider: s.resourceId } } : {}),
      protocol: s.protocol,
      support: { supported: s.supported, ...(PROTOCOL_SUPPORT[s.protocol] ?? {}), ...(s.reason ? { reason: s.reason } : {}) },
      checks,
      ownership: { records: ownership.length, note: "Ownership (who controls the origin) is recorded separately and is not protocol verification." },
      schedule: schedule
        ? { enrolled: true, state: schedule.inFlight ? "in-flight" : schedule.dueAt ? "waiting" : "stopped", ...(schedule.dueAt ? { nextAt: schedule.dueAt } : {}), intervalMs: schedule.intervalMs, consecutiveFailures: schedule.consecutiveFailures, lastResult: schedule.lastResult ?? null, lastCheckedAt: schedule.lastCheckedAt ?? null, lastPassedAt: schedule.lastPassedAt ?? null }
        : { enrolled: false },
      note: "Verification checks a resource's published description by retrieving it. It never contacts the capability's endpoints, never invokes anything, never sends credentials and never grants authority. A passing check does not mean the capability is safe, authorized or endorsed.",
      asOf: now,
    };
  }

  /** Every verification record of the resource, newest first, bounded, with provenance. */
  async history(resourceId: string, viewer: Viewer, options: { limit?: number; dimension?: string } = {}) {
    const s = await this.subject(resourceId, viewer).catch(() => null);
    const id = s?.resourceId ?? resourceId;
    const records = await this.#ledger.verifications(id, viewer, options.dimension ? { dimension: options.dimension } : {});
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    return {
      resourceId: id,
      total: records.length,
      records: records
        .slice(-limit)
        .reverse()
        .map((r) => ({
          id: r.id,
          dimension: r.dimension,
          target: r.target ?? null,
          result: r.outcome === "verified" ? "passed" : r.outcome,
          method: r.method,
          verifier: r.verifier,
          ...(r.startedAt ? { startedAt: r.startedAt } : {}),
          checkedAt: r.checkedAt,
          recordedAt: r.recordedAt,
          ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
          ...(r.correlationId ? { correlationId: r.correlationId } : {}),
          ...(r.protocol ? { protocol: r.protocol } : {}),
          ...(r.failure ? { failure: r.failure } : {}),
          ...(r.contract ? { contract: { fingerprint: r.contract.fingerprint, version: r.contract.version ?? null, protocolVersion: r.contract.protocolVersion ?? null, complete: r.contract.complete } } : {}),
          ...(r.references ? { references: r.references } : {}),
          evidence: r.evidence,
        })),
    };
  }

  /** Contract changes observed by descriptor checks, oldest first. */
  async changes(resourceId: string, viewer: Viewer) {
    const s = await this.subject(resourceId, viewer);
    const records = (await this.#ledger.verifications(s.resourceId, viewer, { dimension: "protocol" })).filter((r) => r.contract && r.target?.endsWith(":descriptor"));
    const versions: { fingerprint: string; version: string | null; firstSeenAt: string; lastSeenAt: string; verificationIds: string[] }[] = [];
    const changes: { at: string; from: string; to: string; added: string[]; removed: string[]; changed: string[]; verificationId: string; previousVerificationId: string }[] = [];
    let prev: VerificationRecord | undefined;
    for (const r of records) {
      const last = versions.at(-1);
      if (last && last.fingerprint === r.contract!.fingerprint) {
        last.lastSeenAt = r.checkedAt;
        last.verificationIds.push(r.id);
      } else {
        versions.push({ fingerprint: r.contract!.fingerprint, version: r.contract!.version ?? null, firstSeenAt: r.checkedAt, lastSeenAt: r.checkedAt, verificationIds: [r.id] });
        if (prev) changes.push({ at: r.checkedAt, from: prev.contract!.fingerprint, to: r.contract!.fingerprint, ...contractDiff(prev.contract!.items, r.contract!.items), verificationId: r.id, previousVerificationId: prev.id });
      }
      prev = r;
    }
    return { resourceId: s.resourceId, protocol: s.protocol, versions: versions.map((v) => ({ ...v, verificationIds: v.verificationIds.slice(-20) })), changes };
  }

  /** Reachability over time: each descriptor check's result, plus observed retrievals of the descriptor. */
  async availability(resourceId: string, viewer: Viewer, options: { limit?: number } = {}) {
    const s = await this.subject(resourceId, viewer);
    const records = (await this.#ledger.verifications(s.resourceId, viewer, { dimension: "protocol" })).filter((r) => r.method === DESCRIPTOR_METHOD);
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const attempts = records.slice(-limit).map((r) => ({
      at: r.checkedAt,
      reachable: r.outcome === "verified" || r.outcome === "failed" ? (r.failure?.category === "descriptor-absent" ? false : true) : r.outcome === "unavailable" ? false : null,
      result: r.outcome === "verified" ? "passed" : r.outcome,
      ...(r.failure ? { category: r.failure.category } : {}),
      verificationId: r.id,
    }));
    const reached = attempts.filter((a) => a.reachable !== null);
    const view = await this.#ledger.describe(s.resourceId, viewer);
    return {
      resourceId: s.resourceId,
      status: view.resource.status,
      current: view.evidence.availability,
      withdrawn: view.resource.status === "retired",
      summary: { attempts: attempts.length, reachable: reached.filter((a) => a.reachable).length, unreachable: reached.filter((a) => !a.reachable).length, undecided: attempts.length - reached.length },
      attempts: attempts.reverse(),
      note: "Unavailable means Search could not reach the description when it checked. It is not a withdrawal: only the publisher (retire) or an operator changes a resource's status.",
    };
  }

  /** Evidence-backed relationships of a resource: Search's associations, weak duplicate candidates, and relationships documents asserted. */
  async relationships(resourceId: string, viewer: Viewer) {
    const view = await this.#ledger.describe(resourceId, viewer);
    const visible = async (id: string) => !!(await this.#ledger.describe(id, viewer).catch(() => null));
    const associations = [];
    for (const a of await this.#ledger.associations(view.resource.id, viewer)) {
      const other = a.a === view.resource.id ? a.b : a.a;
      if (!(await visible(other))) continue;
      associations.push({ kind: a.kind, other, strength: a.strength, status: a.status, method: a.method, basis: a.basis, firstObservedAt: a.firstObservedAt, lastObservedAt: a.lastObservedAt, evidence: a.evidence, history: a.history.slice(-10) });
    }
    const candidates = [];
    for (const c of await this.#ledger.duplicateCandidatesOf(view.resource.id, viewer)) {
      const other = c.resourceId === view.resource.id ? c.otherResourceId : c.resourceId;
      if (!(await visible(other))) continue;
      candidates.push({ kind: "possible-duplicate", other, strength: "weak", status: "review-candidate", method: `shared-${c.reason.scheme}`, basis: c.reason.value });
    }
    const asserted = [
      ...view.relationships.outgoing.map((r) => ({ kind: r.kind, direction: "outgoing", other: r.to, basis: r.basis, source: r.sourceKey, observedAt: r.observedAt, observationId: r.observationId })),
      ...view.relationships.incoming.map((r) => ({ kind: r.kind, direction: "incoming", other: r.from, basis: r.basis, source: r.sourceKey, observedAt: r.observedAt, observationId: r.observationId })),
    ];
    return {
      resourceId: view.resource.id,
      associations,
      duplicateCandidates: candidates,
      asserted,
      semantics: {
        "same-contract": "exact: both resources' latest checks observed the identical contract fingerprint",
        "shares-endpoint": "strong: both resources' current descriptions name the same endpoint URL",
        "possible-duplicate": "weak: the resources share a hostname or name; a review candidate only",
        disputed: "the two resources are registered to different publishers",
        superseded: "the latest evidence no longer supports the association; its history is kept",
        note: "No association merges resources, combines ownership or registrations, or is a publisher's assertion. Asserted relationships are what documents state (basis declared) or what Search observed while parsing them.",
      },
    };
  }

  /** A publisher's own enrolled subjects (for its dashboard): bounded. */
  async schedulesFor(publisherId: string, limit = 200): Promise<VerificationSchedule[]> {
    const page = (await this.#db.query({ collection: SCHEDULES, where: [{ field: "publisherId", eq: publisherId }], limit: Math.min(limit, 1000) } as never)) as { records: unknown[] };
    return page.records.map((r) => strip<VerificationSchedule>(r));
  }
}

export { LedgerError };
