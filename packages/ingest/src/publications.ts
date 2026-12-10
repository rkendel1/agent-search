import { createHash, randomBytes } from "node:crypto";
import { promises as dnsPromises } from "node:dns";
import { isIP } from "node:net";
import { LedgerError, scopeKeyOf, visibilityOfScope, type PublisherRecord, type ResourceLedger, type Viewer } from "@appport/search-core";
import type { Retriever } from "@appport/search-retrieval";
import { DOCUMENT_ADAPTERS, discoverAppPort, type AdapterOutput, type Finding } from "./adapters/index.js";
import type { DiscoveryService, DiscoveryTask } from "./pipeline.js";
import { PublishingError, type PublisherSession, type PublishingService } from "./publishing.js";
import { advertisedBy } from "./reconcile.js";
import { DueWatermark, NEVER } from "./due.js";
import type { VerificationService } from "./verification.js";

/**
 * Publications: the publisher product built on the existing primitives.
 *
 * A publication is a publisher's intent to have one resource (an AppPort application, an A2A
 * agent, an OpenAPI API, an MCP server or a web resource) in the catalog. It is not a ledger
 * record: a draft and its preview never touch the ledger or the index. Publishing writes
 * through the paths that already exist:
 *
 *   - a submitted document  -> PublishingService.submitDocument (the publisher's claims)
 *   - a registered URL      -> a bounded discovery run (Search's own observation), after which
 *                              the observed resource is registered to the publisher
 *
 * Publishing to the catalog requires current, verified ownership of the canonical origin,
 * proven by an HTTPS well-known file or a DNS TXT record. That evidence is recorded on the
 * primary resource only, as an `ownership` verification whose target is the publisher; it
 * never marks a capability as verified, changes ranking, or grants anything.
 */

export type PublicationProtocol = "appport" | "a2a" | "mcp" | "openapi" | "web";
export type PublicationState = "draft" | "pending-verification" | "published" | "verification-expired" | "suspended" | "retired";
export type ChallengeMethod = "http" | "dns";

const PUBLICATIONS = "publications";
const DOCUMENTS = "publication_documents";
const CHALLENGES = "publication_challenges";
const REFRESHES = "publication_refreshes";
const AUDIT = "publisher_audit";

export const WELL_KNOWN_PATH = "/.well-known/appport-search-verification.txt";
export const DNS_LABEL = "_appport-search";
const TOKEN_PREFIX = "appport-search-verification=";

const PROTOCOLS: Record<PublicationProtocol, { adapter: string; url: "required"; document: readonly string[]; resourceTypes: readonly string[] }> = {
  appport: { adapter: "appport", url: "required", document: [], resourceTypes: ["service"] },
  a2a: { adapter: "a2a-agent-card", url: "required", document: ["a2a-agent-card"], resourceTypes: ["agent"] },
  openapi: { adapter: "openapi", url: "required", document: ["openapi"], resourceTypes: ["api"] },
  mcp: { adapter: "mcp-server-json", url: "required", document: ["mcp-server-json"], resourceTypes: ["mcp_server"] },
  web: { adapter: "html-page", url: "required", document: [], resourceTypes: ["document", "service", "organization", "dataset"] },
};

export interface PublicationLimits {
  /** Publications one publisher may hold (retired ones excluded). */
  maxPublications: number;
  /** Open challenges per publication; older ones are expired when a new one is issued. */
  maxOpenChallenges: number;
  /** Verification attempts per challenge. */
  maxChallengeAttempts: number;
  challengeTtlMs: number;
  /** How long a successful ownership check counts. */
  ownershipTtlMs: number;
  /** Revalidate ownership this long before it expires, at most once a day. */
  revalidateBeforeMs: number;
  /** Default and minimum refresh interval for URL publications. */
  refreshIntervalMs: number;
  minRefreshIntervalMs: number;
  /** Longest backoff after repeated refresh failures. */
  maxRefreshBackoffMs: number;
  /** A publisher's own re-ingest request: at most once per this interval per publication. */
  manualRefreshSpacingMs: number;
  /** Refresh runs one publisher may have in flight. */
  maxConcurrentRefreshesPerPublisher: number;
  /** Refresh runs started per worker pass, across all publishers. */
  maxRefreshesPerPass: number;
  /** Largest submitted document. */
  maxDocumentBytes: number;
}

export const DEFAULT_PUBLICATION_LIMITS: PublicationLimits = {
  maxPublications: 100,
  maxOpenChallenges: 5,
  maxChallengeAttempts: 10,
  challengeTtlMs: 7 * 24 * 3600_000,
  ownershipTtlMs: 30 * 24 * 3600_000,
  revalidateBeforeMs: 7 * 24 * 3600_000,
  refreshIntervalMs: 24 * 3600_000,
  minRefreshIntervalMs: 3600_000,
  maxRefreshBackoffMs: 7 * 24 * 3600_000,
  manualRefreshSpacingMs: 10 * 60_000,
  maxConcurrentRefreshesPerPublisher: 2,
  maxRefreshesPerPass: 10,
  maxDocumentBytes: 1024 * 1024,
};

/** Who is acting: a publisher (through its credential) or the instance operator. */
export type Actor = { kind: "publisher"; session: PublisherSession } | { kind: "operator"; id: string };

interface Ownership {
  status: "verified" | "failed" | "revoked";
  method: ChallengeMethod | "operator";
  challengeId?: string;
  publisherId: string;
  checkedAt: string;
  expiresAt?: string;
  /** Ledger verification ids recorded for this ownership, newest last. */
  verificationIds: string[];
  evidence?: Record<string, unknown>;
  reason?: string;
  lastRevalidationAt?: string;
}

export interface PublicationRecord {
  id: string;
  publisherId: string;
  protocol: PublicationProtocol;
  /** The resource's canonical URL: Agent Card, OpenAPI document, AppPort origin, MCP endpoint or page. */
  canonicalUrl: string;
  origin: string;
  host: string;
  scope: string;
  source: { type: "url"; adapter: string } | { type: "document"; adapter: string; documentId: string; hash: string; bytes: number };
  /** For MCP: a submitted tools/list result, applied after the server. */
  tools?: { documentId: string; hash: string; bytes: number };
  endpoints: string[];
  state: Exclude<PublicationState, "verification-expired">;
  stateReason?: string;
  resourceId?: string;
  ownership?: Ownership;
  refresh: {
    intervalMs: number;
    nextAt?: string;
    runId?: string;
    runStartedAt?: string;
    runPurpose?: "publish" | "refresh";
    lastRunAt?: string;
    lastOutcome?: "changed" | "unchanged" | "failed";
    lastError?: string;
    lastContentHash?: string;
    consecutiveFailures: number;
    requestedAt?: string;
  };
  transfer?: { toPublisherId: string; offeredAt: string; offeredBy: string; acceptedAt?: string; expiresAt: string };
  lastError?: { at: string; message: string; code: string };
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  withdrawnAt?: string;
}

interface ChallengeRecord {
  id: string;
  publicationId: string;
  publisherId: string;
  method: ChallengeMethod;
  /** The canonical identity the challenge is bound to. */
  canonicalUrl: string;
  origin: string;
  host: string;
  tokenDigest: string;
  /** Kept so ownership can be revalidated. It is public by design: the publisher serves it. */
  token: string;
  status: "pending" | "verified" | "expired" | "failed";
  attempts: number;
  failures: { at: string; reason: string }[];
  createdAt: string;
  expiresAt: string;
  verifiedAt?: string;
}

export interface AuditEvent {
  id: string;
  at: string;
  actor: string;
  credentialId?: string;
  publisherId?: string;
  action: string;
  publicationId?: string;
  resourceId?: string;
  outcome: "ok" | "denied" | "failed";
  detail?: Record<string, unknown>;
}

export class PublicationError extends PublishingError {}

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const nid = (prefix: string, ...parts: string[]) => `${prefix}_${sha(parts.join("\u0000")).slice(0, 24)}`;
const strip = <T>(r: unknown): T => {
  const { __version: _v, __versionToken: _t, ...rest } = r as Record<string, unknown>;
  return rest as T;
};
const err = (code: ConstructorParameters<typeof PublishingError>[0], message: string, details: Record<string, unknown> = {}) => new PublicationError(code, message, details);

/** A canonical http(s) URL: no credentials, no fragment, at most 2,000 characters. */
export function canonicalUrl(raw: string): URL {
  if (typeof raw !== "string" || raw.length > 2000) throw err("INVALID_INPUT", "url is required (at most 2000 characters)");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw err("INVALID_INPUT", `not a URL: ${raw.slice(0, 200)}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw err("INVALID_INPUT", "only http and https URLs can be published");
  if (u.username || u.password) throw err("INVALID_INPUT", "a URL with credentials cannot be published");
  u.hash = "";
  return u;
}

/** The scopes a publisher may publish into: its own, and its organization's. */
export function publishScopes(p: PublisherRecord): string[] {
  const out = [p.scopeKey];
  if (p.kind === "organization" && p.organizationId) out.push(`org:${p.organizationId}`);
  return [...new Set(out)];
}

/** Build a session for a publisher the host authenticated. Refuses a suspended or unknown publisher. */
export async function publisherSession(ledger: ResourceLedger, publisherId: string, credentialId: string): Promise<PublisherSession | null> {
  const rec = await ledger.db.collection("publishers").get(publisherId);
  if (!rec) return null;
  const p = strip<PublisherRecord>(rec);
  if (p.status !== "active") return null;
  return Object.freeze({ publisher: p, credentialId });
}

type TxtResolver = { resolveTxt(name: string): Promise<string[][]> };

export interface PublicationServiceOptions {
  ledger: ResourceLedger;
  publishing: PublishingService;
  discovery: DiscoveryService;
  retriever: Retriever;
  now?: () => Date;
  limits?: Partial<PublicationLimits>;
  /** DNS for TXT challenges. Default: the system resolver, or `dnsServers` when given. */
  dns?: TxtResolver;
  dnsServers?: string[];
  /**
   * Origins where a plain-http well-known challenge is accepted. Production: none (HTTPS only,
   * so a network attacker cannot answer for the origin). Local development: loopback ports.
   */
  insecureOriginAllowed?: (origin: string) => boolean;
  /**
   * Independent verification. When given, each settled publish or refresh run is also
   * evaluated as a descriptor check (the same retrieval, not a second one), and a published
   * resource is enrolled for scheduled checks.
   */
  verifier?: VerificationService;
  /** Federation export feed: told of every write so a changed public publication is re-sequenced. */
  feed?: { touch(rec: PublicationRecord): Promise<void> };
}

export class PublicationService {
  readonly #ledger: ResourceLedger;
  readonly #publishing: PublishingService;
  readonly #discovery: DiscoveryService;
  readonly #retriever: Retriever;
  readonly #now: () => Date;
  readonly #dns: TxtResolver;
  readonly #insecure: (origin: string) => boolean;
  readonly #verifier: VerificationService | undefined;
  readonly #feed: { touch(rec: PublicationRecord): Promise<void> } | undefined;
  readonly #watermark: DueWatermark;
  /** In-flight records written before Slice 8 lack the `inFlight` field: read them once per process. */
  #legacyChecked = false;
  readonly limits: PublicationLimits;

  constructor(options: PublicationServiceOptions) {
    this.#ledger = options.ledger;
    this.#publishing = options.publishing;
    this.#discovery = options.discovery;
    this.#retriever = options.retriever;
    this.#now = options.now ?? (() => new Date());
    this.limits = { ...DEFAULT_PUBLICATION_LIMITS, ...options.limits };
    if (options.dns) this.#dns = options.dns;
    else {
      const r = new dnsPromises.Resolver({ timeout: 3000, tries: 2 });
      if (options.dnsServers?.length) r.setServers(options.dnsServers);
      this.#dns = r;
    }
    this.#insecure = options.insecureOriginAllowed ?? (() => false);
    this.#verifier = options.verifier;
    this.#feed = options.feed;
    this.#watermark = new DueWatermark(this.#ledger, "publication-refresh", this.#now);
    const db = this.#db as unknown as { collection(n: string): { createIndex?(c: { name: string; type: "hash"; field: string }): void; listIndexes?(): { name: string }[] } };
    for (const [c, f] of [
      [PUBLICATIONS, "publisherId"],
      [PUBLICATIONS, "state"],
      [PUBLICATIONS, "inFlight"],
      [CHALLENGES, "publicationId"],
      [REFRESHES, "publicationId"],
      [AUDIT, "publicationId"],
      [AUDIT, "publisherId"],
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

  // ================================================================ helpers

  async #all<T>(collection: string, where: unknown[]): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = (await this.#db.query({ collection, where, limit: 500, ...(cursor ? { cursor } : {}) } as never)) as { records: unknown[]; nextCursor?: string; exhausted?: boolean };
      // Records keep their version: a caller that saves one writes only if it is unchanged.
      out.push(...(page.records as T[]));
      if (page.exhausted || !page.nextCursor || out.length >= 5000) return out;
      cursor = page.nextCursor;
    }
  }

  async #load(id: string): Promise<(PublicationRecord & { __version: number }) | null> {
    if (typeof id !== "string" || !/^pbl_[a-f0-9]{24}$/.test(id)) return null;
    return (await this.#db.collection(PUBLICATIONS).get(id)) as (PublicationRecord & { __version: number }) | null;
  }

  /** Write the record if nobody changed it since it was read; CONFLICT otherwise (a concurrent change won). */
  async #save(rec: PublicationRecord & { __version?: number }, changes: Partial<PublicationRecord>): Promise<PublicationRecord> {
    // JSON round trip: drops undefined fields at every depth (a field set to undefined is removed).
    const merged = { ...strip<PublicationRecord>(rec), ...changes, updatedAt: this.#now().toISOString() } as PublicationRecord & { inFlight?: true; dueAt?: string };
    // Scheduling fields, derived here (the one writer) so a pass need not scan every record:
    // `inFlight` is hash-indexed; `dueAt` feeds the earliest-due watermark.
    merged.inFlight = merged.refresh?.runId ? true : (undefined as never);
    merged.dueAt = merged.state === "published" && merged.source?.type === "url" && !merged.refresh?.runId && merged.refresh?.nextAt ? merged.refresh.nextAt : (undefined as never);
    const next = JSON.parse(JSON.stringify(merged)) as PublicationRecord & { dueAt?: string };
    try {
      await this.#db.transaction(async (tx) => {
        tx.collection(PUBLICATIONS).set(rec.id, next as never, (rec.__version !== undefined ? { ifVersion: rec.__version } : { requireAbsent: true }) as never);
      });
    } catch (e) {
      if (/precondition|version|conflict|exists/i.test((e as Error).message)) throw err("INVALID_INPUT", "the publication changed while this request ran; read it again and retry", { conflict: true });
      throw e;
    }
    if (next.dueAt) await this.#watermark.lower(next.dueAt);
    if (this.#feed) await this.#feed.touch(next);
    return next;
  }

  async audit(e: Omit<AuditEvent, "id" | "at">): Promise<void> {
    const at = this.#now().toISOString();
    const id = `aud_${at.replace(/\D/g, "")}${randomBytes(5).toString("hex")}`;
    await this.#db.collection(AUDIT).insert({ ...e, id, at } as never, id, { requireAbsent: true });
  }

  #actorId(a: Actor): string {
    return a.kind === "operator" ? a.id : `publisher:${a.session.publisher.id}`;
  }

  #auditBase(a: Actor) {
    return a.kind === "operator" ? { actor: a.id } : { actor: `publisher:${a.session.publisher.id}`, credentialId: a.session.credentialId, publisherId: a.session.publisher.id };
  }

  /**
   * Load a publication the actor may act on. A publisher sees only its own (and, for a
   * pending transfer it accepted, the one offered to it); anything else reads as not found,
   * so ids of other publishers' publications are not confirmed. A refusal is audited.
   */
  async #owned(actor: Actor, id: string, action: string, options: { transferee?: boolean } = {}) {
    const rec = await this.#load(id);
    if (actor.kind === "operator") {
      if (!rec) throw err("NOT_FOUND", "publication not found");
      return rec;
    }
    const me = actor.session.publisher.id;
    const mine = rec && (rec.publisherId === me || (options.transferee && rec.transfer?.toPublisherId === me && rec.transfer.expiresAt > this.#now().toISOString()));
    if (!rec || !mine) {
      await this.audit({ ...this.#auditBase(actor), action, publicationId: typeof id === "string" ? id.slice(0, 40) : "", outcome: "denied", detail: { reason: rec ? "not the publisher" : "not found" } });
      throw err("NOT_FOUND", "publication not found");
    }
    return rec;
  }

  #viewer(rec: Pick<PublicationRecord, "scope">): Viewer {
    return { scopes: [visibilityOfScope(rec.scope)] };
  }

  #session(rec: PublicationRecord, publisher: PublisherRecord): PublisherSession {
    // A ledger-writing session for this publication's scope (an organization publisher may
    // publish into its organization's scope as well as its own).
    return Object.freeze({ publisher: { ...publisher, visibility: visibilityOfScope(rec.scope), scopeKey: rec.scope }, credentialId: "publication" });
  }

  async #publisher(id: string): Promise<PublisherRecord> {
    const p = await this.#db.collection("publishers").get(id);
    if (!p) throw err("NOT_FOUND", "publisher not found");
    return strip<PublisherRecord>(p);
  }

  /** The state a reader sees: a published publication whose ownership lapsed reads verification-expired. */
  #state(rec: PublicationRecord): PublicationState {
    if (rec.state === "published" && !this.#ownershipCurrent(rec)) return "verification-expired";
    return rec.state;
  }

  #ownershipCurrent(rec: PublicationRecord): boolean {
    const o = rec.ownership;
    return !!o && o.status === "verified" && o.publisherId === rec.publisherId && (!o.expiresAt || o.expiresAt > this.#now().toISOString());
  }

  // ================================================================ create, read

  async create(
    actor: Actor & { kind: "publisher" },
    input: { protocol: string; url: string; document?: string; tools?: string; scope?: string; endpoints?: string[]; refreshIntervalHours?: number },
  ): Promise<{ publication: PublicationView; existing: boolean }> {
    const session = actor.session;
    const protocol = input.protocol as PublicationProtocol;
    const spec = PROTOCOLS[protocol];
    if (!spec) throw err("INVALID_INPUT", `protocol must be one of ${Object.keys(PROTOCOLS).join(", ")}`);
    const u = canonicalUrl(input.url);
    const canonical = protocol === "appport" ? u.origin : u.href;
    const scopes = publishScopes(session.publisher);
    const scope = input.scope ?? scopes[0]!;
    if (!scopes.includes(scope)) throw err("FORBIDDEN", `this publisher cannot publish into scope "${scope}"`, { allowed: scopes });
    if (input.document !== undefined && !spec.document.length) throw err("INVALID_INPUT", `${protocol} is published from its URL; Search reads it there (no document upload)`);
    if (protocol === "mcp" && input.document === undefined) throw err("INVALID_INPUT", "an MCP server is published from its server.json (document); its url is the remote endpoint the server.json lists");
    if (input.tools !== undefined && protocol !== "mcp") throw err("INVALID_INPUT", "tools apply to MCP publications only");
    const endpoints = [...new Set((input.endpoints ?? []).map((e) => canonicalUrl(e).href))].slice(0, 20);
    const intervalMs = Math.max(this.limits.minRefreshIntervalMs, Math.round((input.refreshIntervalHours ?? this.limits.refreshIntervalMs / 3600_000) * 3600_000));

    const id = nid("pbl", session.publisher.id, scope, canonical);
    const prior = await this.#load(id);
    if (prior && prior.state !== "retired") return { publication: await this.view(actor, id), existing: true };

    const mine = await this.#all<PublicationRecord>(PUBLICATIONS, [{ field: "publisherId", eq: session.publisher.id }]);
    if (mine.filter((p) => p.state !== "retired").length >= this.limits.maxPublications) throw err("FORBIDDEN", `a publisher may hold at most ${this.limits.maxPublications} publications`);

    const now = this.#now().toISOString();
    let source: PublicationRecord["source"] = { type: "url", adapter: spec.adapter };
    let tools: PublicationRecord["tools"];
    if (input.document !== undefined) {
      const doc = await this.#storeDocument(id, spec.document[0]!, input.document);
      this.#parseOrThrow(spec.document[0]!, doc.body, canonical, session.publisher.id, scope);
      if (protocol === "mcp") this.#assertMcpRemote(doc.body, canonical);
      source = { type: "document", adapter: spec.document[0]!, documentId: doc.id, hash: doc.hash, bytes: doc.bytes };
    }
    if (input.tools !== undefined) {
      const doc = await this.#storeDocument(id, "mcp-tools", input.tools);
      this.#parseOrThrow("mcp-tools", doc.body, canonical, session.publisher.id, scope);
      tools = { documentId: doc.id, hash: doc.hash, bytes: doc.bytes };
    }
    const rec: PublicationRecord = {
      id,
      publisherId: session.publisher.id,
      protocol,
      canonicalUrl: canonical,
      origin: u.origin,
      host: u.hostname,
      scope,
      source,
      ...(tools ? { tools } : {}),
      endpoints,
      state: "draft",
      refresh: { intervalMs, consecutiveFailures: 0 },
      createdAt: now,
      updatedAt: now,
    };
    await this.#save(prior ? { ...rec, __version: prior.__version } as never : rec, {});
    await this.audit({ ...this.#auditBase(actor), action: "publication.create", publicationId: id, outcome: "ok", detail: { protocol, canonicalUrl: canonical, scope, source: source.type } });
    return { publication: await this.view(actor, id), existing: false };
  }

  async #storeDocument(publicationId: string, adapter: string, text: string) {
    if (typeof text !== "string") throw err("INVALID_INPUT", "document must be a string (the JSON or YAML text)");
    const body = new TextEncoder().encode(text);
    if (body.byteLength > this.limits.maxDocumentBytes) throw err("INVALID_INPUT", `documents are limited to ${this.limits.maxDocumentBytes} bytes`);
    const hash = `sha256:${sha(body)}`;
    const id = nid("pdoc", publicationId, adapter, hash);
    await this.#db.collection(DOCUMENTS).insert({ id, publicationId, adapter, hash, bytes: body.byteLength, text, at: this.#now().toISOString() } as never, id).catch(() => {});
    return { id, hash, bytes: body.byteLength, body };
  }

  async #document(id: string): Promise<Uint8Array> {
    const d = (await this.#db.collection(DOCUMENTS).get(id)) as { text: string } | null;
    if (!d) throw err("NOT_FOUND", "stored document missing");
    return new TextEncoder().encode(d.text);
  }

  #parse(adapter: string, body: Uint8Array, url: string, publisherId: string, scope: string, origin: "submitted" | "retrieved" = "submitted"): AdapterOutput {
    return DOCUMENT_ADAPTERS[adapter]!.parse(body, {
      url,
      network: "web",
      visibility: visibilityOfScope(scope),
      observedAt: this.#now().toISOString(),
      origin: origin === "submitted" ? { kind: "submitted", publisherId } : { kind: "retrieved", sourceKind: "crawler", sourceId: "appport-search" },
      content: { hash: `sha256:${sha(body)}`, bytes: body.byteLength },
    });
  }

  #parseOrThrow(adapter: string, body: Uint8Array, url: string, publisherId: string, scope: string): AdapterOutput {
    const out = this.#parse(adapter, body, url, publisherId, scope);
    if (out.status !== "parsed" || !out.observations.length) throw err("INVALID_INPUT", "the document is not valid", { findings: out.findings });
    return out;
  }

  /** An MCP publication's canonical URL must be one of the remotes its server.json states. */
  #assertMcpRemote(body: Uint8Array, canonical: string) {
    let remotes: string[] = [];
    try {
      const j = JSON.parse(new TextDecoder().decode(body)) as { remotes?: { url?: string }[] };
      remotes = (j.remotes ?? []).map((r) => (typeof r.url === "string" ? r.url : "")).filter(Boolean);
    } catch {
      /* the adapter already refused invalid JSON */
    }
    if (!remotes.some((r) => { try { return new URL(r).href === canonical; } catch { return false; } })) {
      throw err("INVALID_INPUT", "the url must be one of the remotes the server.json lists (it is the identity ownership is proven for)", { remotes });
    }
  }

  async list(actor: Actor & { kind: "publisher" }): Promise<PublicationView[]> {
    const recs = await this.#all<PublicationRecord>(PUBLICATIONS, [{ field: "publisherId", eq: actor.session.publisher.id }]);
    const out: PublicationView[] = [];
    for (const r of recs.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) out.push(await this.#view(r));
    return out;
  }

  async view(actor: Actor, id: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.read", { transferee: true });
    return this.#view(rec);
  }

  async #view(rec: PublicationRecord): Promise<PublicationView> {
    const now = this.#now().toISOString();
    const state = this.#state(rec);
    const challenges = (await this.#all<ChallengeRecord>(CHALLENGES, [{ field: "publicationId", eq: rec.id }]))
      .filter((c) => c.status === "pending" && c.expiresAt > now)
      .map((c) => this.#challengeView(c));
    let resource: PublicationView["resource"];
    const capabilities: PublicationView["capabilities"] = [];
    if (rec.resourceId) {
      const viewer = this.#viewer(rec);
      const v = await this.#ledger.describe(rec.resourceId, viewer).catch(() => null);
      if (v) {
        resource = { id: v.resource.id, type: v.resource.type, status: v.resource.status, ...(typeof v.display["name"] === "string" ? { name: v.display["name"] as string } : {}), labels: v.evidence.labels };
        // Every capability the resource has advertised, current or not: a removed one stays
        // listed with its status (retired), so the publisher sees what changed.
        const edges = await this.#all<{ to: string; kind: string; scopeKey: string }>("relationships", [{ field: "from", eq: v.resource.id }]);
        const ids = [...new Set([...v.relationships.outgoing, ...edges.filter((e) => e.scopeKey === rec.scope)].filter((r) => r.kind === "exposes" || r.kind === "implements").map((r) => r.to))].slice(0, 200);
        for (const cid of ids) {
          const c = await this.#ledger.describe(cid, viewer).catch(() => null);
          if (c) capabilities.push({ id: c.resource.id, name: String(c.display["name"] ?? c.resource.id), status: c.resource.status });
        }
      }
    }
    const o = rec.ownership;
    const ownership: PublicationView["ownership"] = !o
      ? { status: challenges.length ? "pending" : "none", note: "Ownership of the canonical origin has not been proven." }
      : o.status === "verified" && o.publisherId === rec.publisherId
        ? { status: this.#ownershipCurrent(rec) ? "verified" : "expired", method: o.method, checkedAt: o.checkedAt, ...(o.expiresAt ? { expiresAt: o.expiresAt } : {}), note: "Proves control of the canonical origin (or, for DNS, its host name) at the time checked. It does not verify the resource's claims or capabilities." }
        : { status: o.status === "revoked" ? "revoked" : challenges.length ? "pending" : "failed", checkedAt: o.checkedAt, ...(o.reason ? { reason: o.reason } : {}), note: "Ownership is not currently proven." };
    const next: string[] = [];
    if (state === "draft" || state === "pending-verification") {
      if (ownership.status !== "verified") next.push(challenges.length ? "Complete the open ownership challenge, then verify it." : "Request an ownership challenge (http or dns).");
      else next.push("Publish it.");
    }
    if (state === "verification-expired") next.push("Ownership lapsed: request a new challenge and verify it. The resource stays in the catalog without an ownership label until then.");
    if (rec.lastError) next.push(`Last error: ${rec.lastError.message}`);
    return {
      id: rec.id,
      publisherId: rec.publisherId,
      protocol: rec.protocol,
      canonicalUrl: rec.canonicalUrl,
      origin: rec.origin,
      scope: rec.scope,
      source: rec.source.type === "url" ? { type: "url", adapter: rec.source.adapter } : { type: "document", adapter: rec.source.adapter, hash: rec.source.hash, bytes: rec.source.bytes },
      ...(rec.tools ? { tools: { hash: rec.tools.hash, bytes: rec.tools.bytes } } : {}),
      endpoints: rec.endpoints,
      state,
      ...(rec.stateReason ? { stateReason: rec.stateReason } : {}),
      ...(resource ? { resource } : {}),
      capabilities,
      ownership,
      challenges,
      refresh: {
        applies: rec.source.type === "url",
        intervalHours: rec.refresh.intervalMs / 3600_000,
        inProgress: !!rec.refresh.runId,
        ...(rec.refresh.nextAt ? { nextAt: rec.refresh.nextAt } : {}),
        ...(rec.refresh.lastRunAt ? { lastRunAt: rec.refresh.lastRunAt } : {}),
        ...(rec.refresh.lastOutcome ? { lastOutcome: rec.refresh.lastOutcome } : {}),
        ...(rec.refresh.lastError ? { lastError: rec.refresh.lastError } : {}),
        consecutiveFailures: rec.refresh.consecutiveFailures,
      },
      ...(rec.transfer ? { transfer: { toPublisherId: rec.transfer.toPublisherId, offeredAt: rec.transfer.offeredAt, expiresAt: rec.transfer.expiresAt, ...(rec.transfer.acceptedAt ? { acceptedAt: rec.transfer.acceptedAt } : {}) } } : {}),
      ...(rec.lastError ? { lastError: rec.lastError } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(rec.publishedAt ? { publishedAt: rec.publishedAt } : {}),
      ...(rec.withdrawnAt ? { withdrawnAt: rec.withdrawnAt } : {}),
      next,
    };
  }

  #challengeView(c: ChallengeRecord) {
    return {
      id: c.id,
      method: c.method,
      status: c.status,
      expiresAt: c.expiresAt,
      attempts: c.attempts,
      ...(c.failures.length ? { lastFailure: c.failures.at(-1)! } : {}),
      instructions:
        c.method === "http"
          ? { url: `${c.origin}${WELL_KNOWN_PATH}`, content: `${TOKEN_PREFIX}${c.token}`, note: "Serve this line in the file (text/plain). Other lines are ignored. Redirects to another origin are not followed." }
          : { name: `${DNS_LABEL}.${c.host}`, type: "TXT", value: `${TOKEN_PREFIX}${c.token}`, note: "Proves control of this exact host name, not of its parent or subdomains." },
    };
  }

  // ================================================================ preview

  /** What publishing would record: the resource and capabilities the native descriptor yields. Writes nothing. */
  async preview(actor: Actor, id: string): Promise<PreviewView> {
    const rec = await this.#owned(actor, id, "publication.preview");
    if (rec.protocol === "appport") {
      const d = await discoverAppPort(rec.origin, this.#retriever, "web");
      const caps = (d.result as { capabilities?: { name: string; version?: unknown }[] }).capabilities ?? [];
      return { source: "retrieved", url: rec.origin, state: (d.result as { state?: string }).state ?? "unknown", resources: [{ type: "service", identifiers: [{ scheme: "appport-origin", value: rec.origin }] }], capabilities: caps.map((c) => ({ name: c.name, ...(c.version !== undefined ? { version: c.version } : {}) })), findings: [], complete: true };
    }
    let body: Uint8Array;
    let origin: "submitted" | "retrieved" = "submitted";
    let retrieval: PreviewView["retrieval"];
    if (rec.source.type === "document") body = await this.#document(rec.source.documentId);
    else {
      const r = await this.#retriever.retrieve({ url: rec.canonicalUrl, network: "web", accept: ["application/json", "application/yaml", "text/yaml", "text/html", "*/*"], limits: { maxBytes: this.limits.maxDocumentBytes, sameOriginRedirects: true } });
      retrieval = r.ok ? { ok: true, status: r.status, ...(r.contentHash ? { contentHash: r.contentHash } : {}), bytes: r.bytes } : { ok: false, category: r.category, message: r.message };
      if (!r.ok) return { source: "retrieved", url: rec.canonicalUrl, retrieval, resources: [], capabilities: [], findings: [{ severity: "error", code: "retrieval.failed", message: `${r.category}: ${r.message}` }], complete: false };
      body = r.body;
      origin = "retrieved";
    }
    const out = this.#parse(rec.source.adapter, body, rec.canonicalUrl, rec.publisherId, rec.scope, origin);
    const extra = rec.tools ? this.#parse("mcp-tools", await this.#document(rec.tools.documentId), rec.canonicalUrl, rec.publisherId, rec.scope) : undefined;
    const obs = [...out.observations, ...(extra?.observations.slice(1) ?? [])];
    const st = (o: (typeof obs)[number], p: string) => o.input.statements?.find((s) => s.predicate === p)?.value;
    return {
      source: origin,
      url: rec.canonicalUrl,
      ...(retrieval ? { retrieval } : {}),
      resources: obs.filter((o) => o.input.resourceType !== "capability").map((o) => ({ type: o.input.resourceType, identifiers: o.input.identifiers, ...(st(o, "name") !== undefined ? { name: st(o, "name") } : {}) })),
      capabilities: obs.filter((o) => o.input.resourceType === "capability").map((o) => ({ name: String(st(o, "name") ?? o.input.identifiers[0]!.value), ...(st(o, "native") !== undefined ? { native: st(o, "native") } : {}), hasInputSchema: st(o, "inputSchema") !== undefined })),
      findings: [...out.findings, ...(extra?.findings ?? [])],
      complete: out.complete === true && (extra ? extra.complete === true : true),
    };
  }

  // ================================================================ descriptors

  /** Replace the submitted descriptor (or the MCP tool list). A published publication records it at once. */
  async setDocument(actor: Actor & { kind: "publisher" }, id: string, input: { document: string; kind?: "primary" | "tools" }) {
    const rec = await this.#owned(actor, id, "publication.document");
    const kind = input.kind ?? "primary";
    if (kind === "primary" && rec.source.type !== "document") throw err("INVALID_INPUT", `this publication is read from its URL (${rec.canonicalUrl}); change it there and request a refresh`);
    if (kind === "tools" && rec.protocol !== "mcp") throw err("INVALID_INPUT", "tools apply to MCP publications only");
    if (rec.state === "retired" || rec.state === "suspended") throw err("INVALID_INPUT", `the publication is ${rec.state}`);
    const adapter = kind === "tools" ? "mcp-tools" : rec.source.adapter;
    const doc = await this.#storeDocument(rec.id, adapter, input.document);
    this.#parseOrThrow(adapter, doc.body, rec.canonicalUrl, rec.publisherId, rec.scope);
    if (kind === "primary" && rec.protocol === "mcp") this.#assertMcpRemote(doc.body, rec.canonicalUrl);
    const changes: Partial<PublicationRecord> = kind === "tools" ? { tools: { documentId: doc.id, hash: doc.hash, bytes: doc.bytes } } : { source: { type: "document", adapter, documentId: doc.id, hash: doc.hash, bytes: doc.bytes } };
    let recorded: unknown;
    if (rec.state === "published") {
      if (!this.#ownershipCurrent(rec)) throw err("FORBIDDEN", "ownership verification has expired; verify ownership again before changing what is published");
      const session = this.#session(rec, await this.#publisher(rec.publisherId));
      await this.#ensureProof(rec);
      const r = await this.#publishing.submitDocument(session, { adapter, body: doc.body, url: rec.canonicalUrl, idempotencyKey: doc.hash });
      recorded = { observationId: r.observationId, capabilities: r.capabilities.length, ...(r.lifecycle ? { lifecycle: r.lifecycle } : {}), findings: r.findings };
    }
    await this.#save(rec, changes);
    await this.audit({ ...this.#auditBase(actor), action: "publication.document", publicationId: rec.id, ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), outcome: "ok", detail: { kind, hash: doc.hash, recorded: rec.state === "published" } });
    return { publication: await this.#view((await this.#load(rec.id))!), ...(recorded ? { recorded } : {}) };
  }

  // ================================================================ ownership

  async requestChallenge(actor: Actor & { kind: "publisher" }, id: string, method: ChallengeMethod) {
    const rec = await this.#owned(actor, id, "ownership.challenge", { transferee: true });
    if (method !== "http" && method !== "dns") throw err("INVALID_INPUT", "method is http or dns");
    if (rec.state === "retired" || rec.state === "suspended") throw err("INVALID_INPUT", `the publication is ${rec.state}`);
    const me = actor.session.publisher.id;
    if (rec.publisherId !== me && !rec.transfer?.acceptedAt) throw err("NOT_FOUND", "publication not found");
    if (method === "http" && !rec.origin.startsWith("https:") && !this.#insecure(rec.origin)) throw err("INVALID_INPUT", "an http challenge needs an https origin (a plain-http file could be answered by anyone on the network path); use dns, or publish the https URL");
    if (method === "dns" && (isIP(rec.host) || !rec.host.includes(".") || rec.host === "localhost")) throw err("INVALID_INPUT", "a dns challenge needs a DNS host name, not an address or a local name");
    const now = this.#now();
    const open = (await this.#all<ChallengeRecord>(CHALLENGES, [{ field: "publicationId", eq: rec.id }])).filter((c) => c.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const c of open.slice(0, Math.max(0, open.length - this.limits.maxOpenChallenges + 1))) await this.#db.collection(CHALLENGES).update(c.id, { status: "expired" } as never);
    const token = randomBytes(24).toString("base64url");
    const c: ChallengeRecord = {
      id: nid("chl", rec.id, me, method, token),
      publicationId: rec.id,
      publisherId: me,
      method,
      canonicalUrl: rec.canonicalUrl,
      origin: rec.origin,
      host: rec.host,
      tokenDigest: sha(token),
      token,
      status: "pending",
      attempts: 0,
      failures: [],
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.limits.challengeTtlMs).toISOString(),
    };
    await this.#db.collection(CHALLENGES).insert(c as never, c.id, { requireAbsent: true });
    if (rec.publisherId === me && (rec.state === "draft" || rec.state === "pending-verification") && !this.#ownershipCurrent(rec)) await this.#save(rec, { state: "pending-verification" });
    await this.audit({ ...this.#auditBase(actor), action: "ownership.challenge", publicationId: rec.id, outcome: "ok", detail: { challengeId: c.id, method } });
    return this.#challengeView(c);
  }

  /** Check what the origin (or its DNS) serves now. Evidence: what was retrieved, from where, when. */
  async #check(c: Pick<ChallengeRecord, "method" | "origin" | "host" | "token">): Promise<{ ok: boolean; reason?: string; evidence: Record<string, unknown> }> {
    const expected = `${TOKEN_PREFIX}${c.token}`;
    if (c.method === "http") {
      const url = `${c.origin}${WELL_KNOWN_PATH}`;
      const r = await this.#retriever.retrieve({ url, network: "web", accept: ["text/plain"], limits: { maxBytes: 4096, sameOriginRedirects: true } });
      const lines = r.ok ? Buffer.from(r.body).toString("utf8").split(/\r?\n/).map((l) => l.trim()) : [];
      const ok = r.ok && lines.includes(expected);
      const evidence = { kind: "http-retrieval", url, finalUrl: r.url, ok: r.ok, redirects: r.redirects.length, ...(r.ok ? { status: r.status, contentHash: r.contentHash } : { category: r.category, ...(r.status ? { status: r.status } : {}) }), ...(r.remoteAddress ? { remoteAddress: r.remoteAddress } : {}) };
      return { ok, ...(ok ? {} : { reason: r.ok ? "the file does not contain the challenge token" : `${r.category}: ${r.message}` }), evidence };
    }
    const name = `${DNS_LABEL}.${c.host}`;
    try {
      const records = await this.#dns.resolveTxt(name);
      const values = records.map((chunks) => chunks.join(""));
      const ok = values.includes(expected);
      return { ok, ...(ok ? {} : { reason: values.length ? "no TXT record holds the challenge token" : "no TXT record at the name" }), evidence: { kind: "dns-txt", name, records: values.length, matched: ok } };
    } catch (e) {
      const code = (e as { code?: string }).code ?? "ERROR";
      return { ok: false, reason: `dns ${code}`, evidence: { kind: "dns-txt", name, error: code } };
    }
  }

  async verifyChallenge(actor: Actor & { kind: "publisher" }, id: string, challengeId: string) {
    let rec = await this.#owned(actor, id, "ownership.verify", { transferee: true });
    const me = actor.session.publisher.id;
    const c = (await this.#db.collection(CHALLENGES).get(String(challengeId))) as (ChallengeRecord & { __version: number }) | null;
    // A challenge is bound to one publication, one publisher and one canonical identity.
    if (!c || c.publicationId !== rec.id || c.publisherId !== me || c.canonicalUrl !== rec.canonicalUrl) {
      await this.audit({ ...this.#auditBase(actor), action: "ownership.verify", publicationId: rec.id, outcome: "denied", detail: { reason: "challenge not bound to this publication and publisher" } });
      throw err("NOT_FOUND", "challenge not found for this publication");
    }
    const now = this.#now();
    if (c.status !== "pending") throw err("INVALID_INPUT", `the challenge is ${c.status}; request a new one`, { challengeStatus: c.status });
    if (c.expiresAt <= now.toISOString()) {
      await this.#db.collection(CHALLENGES).update(c.id, { status: "expired" } as never);
      throw err("CHALLENGE_FAILED", "the challenge expired; request a new one");
    }
    if (c.attempts >= this.limits.maxChallengeAttempts) {
      await this.#db.collection(CHALLENGES).update(c.id, { status: "failed" } as never);
      throw err("CHALLENGE_FAILED", "too many attempts; request a new challenge");
    }
    const result = await this.#check(c);
    const at = now.toISOString();
    if (!result.ok) {
      const failures = [...c.failures, { at, reason: result.reason ?? "failed" }].slice(-10);
      await this.#db.collection(CHALLENGES).update(c.id, { attempts: c.attempts + 1, failures } as never);
      await this.audit({ ...this.#auditBase(actor), action: "ownership.verify", publicationId: rec.id, outcome: "failed", detail: { challengeId: c.id, method: c.method, reason: result.reason, evidence: result.evidence } });
      return { outcome: "failed" as const, reason: result.reason, evidence: result.evidence, publication: await this.#view(rec) };
    }
    // Single use: only one request can move the challenge from pending to verified.
    try {
      await this.#db.transaction(async (tx) => {
        tx.collection(CHALLENGES).set(c.id, { ...strip<ChallengeRecord>(c), status: "verified", attempts: c.attempts + 1, verifiedAt: at } as never, { ifVersion: c.__version } as never);
      });
    } catch {
      throw err("INVALID_INPUT", "the challenge was already used");
    }
    const ownership: Ownership = { status: "verified", method: c.method, challengeId: c.id, publisherId: me, checkedAt: at, expiresAt: new Date(now.getTime() + this.limits.ownershipTtlMs).toISOString(), verificationIds: [], evidence: result.evidence };
    rec = (await this.#load(rec.id))!;
    await this.#recordProof(rec, ownership, "verified", me);
    // A transfer completes when the recipient who accepted it proves ownership.
    if (rec.publisherId !== me && rec.transfer?.toPublisherId === me && rec.transfer.acceptedAt) {
      return this.#completeTransfer(actor, rec, ownership);
    }
    const changes: Partial<PublicationRecord> = { ownership };
    if (rec.state === "pending-verification") changes.state = "draft";
    delete rec.lastError;
    if (rec.resourceId && rec.state === "published") ownership.verificationIds.push(await this.#recordOwnership(rec, ownership));
    await this.#save(rec, changes);
    await this.audit({ ...this.#auditBase(actor), action: "ownership.verify", publicationId: rec.id, ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), outcome: "ok", detail: { challengeId: c.id, method: c.method, expiresAt: ownership.expiresAt, evidence: result.evidence } });
    return { outcome: "verified" as const, evidence: result.evidence, publication: await this.#view((await this.#load(rec.id))!) };
  }

  /**
   * Record the ownership outcome as an origin proof in the ledger: the registration identity
   * boundary reads it (Slice 10). The publication record keeps its own copy for its lifecycle.
   */
  async #recordProof(rec: PublicationRecord, o: Ownership, status: "verified" | "failed" | "revoked", publisherId = o.publisherId): Promise<void> {
    await this.#ledger.recordOriginProof({
      publisherId,
      origin: rec.origin,
      status,
      method: o.method === "http" ? "https-well-known-token" : o.method === "dns" ? "dns-txt-token" : "operator",
      checkedAt: o.checkedAt,
      ...(status === "verified" && o.expiresAt ? { expiresAt: o.expiresAt } : {}),
      recordedBy: "publication-ownership",
      evidence: { publicationId: rec.id, ...(o.challengeId ? { challengeId: o.challengeId } : {}) },
      ...(o.reason ? { reason: o.reason } : {}),
    });
  }

  /** Publications verified before origin proofs existed: their stored, current ownership becomes one. */
  async #ensureProof(rec: PublicationRecord): Promise<void> {
    const o = rec.ownership;
    if (!o || o.status !== "verified" || o.publisherId !== rec.publisherId || !this.#ownershipCurrent(rec)) return;
    const p = await this.#ledger.originProof(rec.publisherId, rec.origin);
    if (p?.status === "verified" && p.expiresAt && p.expiresAt >= (o.expiresAt ?? "")) return;
    await this.#recordProof(rec, o, "verified");
  }

  /** Write the ownership evidence onto the published primary resource (never onto its capabilities). */
  async #recordOwnership(rec: PublicationRecord, o: Ownership, outcome: "verified" | "failed" = "verified"): Promise<string> {
    const v = await this.#ledger.recordVerification(
      {
        resourceId: rec.resourceId!,
        dimension: "ownership",
        target: `publisher:${o.publisherId}`,
        outcome,
        method: o.method === "http" ? "https-well-known-token" : o.method === "dns" ? "dns-txt-token" : "operator",
        verifier: { kind: "protocol-probe", id: "appport-search", adapter: "publication-ownership", adapterVersion: "1.0.0", originalId: rec.canonicalUrl },
        checkedAt: o.checkedAt,
        ...(outcome === "verified" && o.expiresAt ? { expiresAt: o.expiresAt } : {}),
        evidence: { kind: o.method === "dns" ? "dns-txt" : o.method === "http" ? "http-retrieval" : "operator-decision", data: { publicationId: rec.id, canonicalUrl: rec.canonicalUrl, ...(o.challengeId ? { challengeId: o.challengeId } : {}), ...(o.reason ? { reason: o.reason } : {}), ...(o.evidence ?? {}) } },
      },
      this.#viewer(rec),
      { idempotencyKey: `${rec.id}:${o.publisherId}:${outcome}:${o.checkedAt}` },
    );
    return v.id;
  }

  /**
   * Re-check verified ownership that is close to expiry (still current, in its last days), with
   * the token the publisher already serves. Ownership that has already expired is not renewed
   * automatically: the publisher proves it again. Bounded: one check per publication per day. Success extends it; failure is recorded
   * and the ownership lapses at its expiry. Returns how many were checked.
   */
  async revalidate(limit = 20): Promise<number> {
    const now = this.#now();
    const soon = new Date(now.getTime() + this.limits.revalidateBeforeMs).toISOString();
    const dayAgo = new Date(now.getTime() - 24 * 3600_000).toISOString();
    const recs = (await this.#all<PublicationRecord & { __version: number }>(PUBLICATIONS, [{ field: "state", eq: "published" }]))
      .filter((r) => r.ownership?.status === "verified" && r.ownership.publisherId === r.publisherId && r.ownership.challengeId && r.ownership.expiresAt && r.ownership.expiresAt > now.toISOString() && r.ownership.expiresAt <= soon && (!r.ownership.lastRevalidationAt || r.ownership.lastRevalidationAt <= dayAgo))
      .slice(0, limit);
    let n = 0;
    for (const r of recs) {
      const c = (await this.#db.collection(CHALLENGES).get(r.ownership!.challengeId!)) as ChallengeRecord | null;
      if (!c) continue;
      const rec = (await this.#load(r.id))!;
      const result = await this.#check(c);
      n++;
      const at = this.#now().toISOString();
      if (result.ok) {
        const o: Ownership = { ...rec.ownership!, checkedAt: at, expiresAt: new Date(this.#now().getTime() + this.limits.ownershipTtlMs).toISOString(), lastRevalidationAt: at, evidence: result.evidence };
        if (rec.resourceId) o.verificationIds = [...o.verificationIds, await this.#recordOwnership(rec, o)].slice(-20);
        await this.#recordProof(rec, o, "verified");
        await this.#save(rec, { ownership: o });
        await this.audit({ actor: "service:revalidation", publisherId: rec.publisherId, action: "ownership.revalidate", publicationId: rec.id, outcome: "ok", detail: { method: c.method, expiresAt: o.expiresAt } });
      } else {
        await this.#recordProof(rec, { ...rec.ownership!, checkedAt: at, reason: String(result.reason ?? "revalidation failed") }, "failed");
        await this.#save(rec, { ownership: { ...rec.ownership!, lastRevalidationAt: at }, lastError: { at, code: "OWNERSHIP_REVALIDATION_FAILED", message: `ownership revalidation failed: ${result.reason}; it lapses at ${rec.ownership!.expiresAt}` } });
        await this.audit({ actor: "service:revalidation", publisherId: rec.publisherId, action: "ownership.revalidate", publicationId: rec.id, outcome: "failed", detail: { method: c.method, reason: result.reason } });
      }
    }
    return n;
  }

  /** Operator: revoke a publication's ownership (e.g. a domain changed hands). Recorded as failed ownership evidence. */
  async revokeOwnership(actor: Actor & { kind: "operator" }, id: string, reason: string) {
    if (!reason?.trim()) throw err("INVALID_INPUT", "a reason is required");
    const rec = await this.#owned(actor, id, "ownership.revoke");
    if (!rec.ownership) throw err("INVALID_INPUT", "the publication has no ownership to revoke");
    const o: Ownership = { ...rec.ownership, status: "revoked", method: "operator", checkedAt: this.#now().toISOString(), reason };
    delete o.expiresAt;
    if (rec.resourceId) o.verificationIds = [...o.verificationIds, await this.#recordOwnership(rec, o, "failed")];
    await this.#recordProof(rec, o, "revoked");
    await this.#save(rec, { ownership: o });
    await this.audit({ ...this.#auditBase(actor), publisherId: rec.publisherId, action: "ownership.revoke", publicationId: rec.id, outcome: "ok", detail: { reason } });
    return this.#view((await this.#load(rec.id))!);
  }

  // ================================================================ publish

  /**
   * Put the publication into the catalog. Needs current verified ownership. A submitted
   * descriptor is recorded at once as the publisher's claims; a URL publication starts a
   * bounded discovery run and completes when the worker settles it (`state` stays as it was,
   * with `refresh.inProgress`, until then).
   */
  async publish(actor: Actor & { kind: "publisher" }, id: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.publish");
    if (rec.state === "suspended") throw err("FORBIDDEN", "the publication is suspended by the operator");
    if (rec.state === "retired") throw err("INVALID_INPUT", "the publication is retired; reactivate it instead");
    if (rec.state === "published" && this.#ownershipCurrent(rec)) return this.#view(rec);
    if (!this.#ownershipCurrent(rec)) {
      await this.audit({ ...this.#auditBase(actor), action: "publication.publish", publicationId: rec.id, outcome: "denied", detail: { reason: "ownership not verified" } });
      throw err("FORBIDDEN", "ownership of the canonical origin is not verified; request and complete a challenge first", { ownership: rec.ownership?.status ?? "none" });
    }
    if (rec.state === "published") return this.#view(rec); // verification-expired, now verified again: nothing else to do
    if (rec.refresh.runId) return this.#view(rec);
    if (rec.source.type === "document") {
      const session = this.#session(rec, await this.#publisher(rec.publisherId));
      await this.#ensureProof(rec);
      let r;
      try {
        r = await this.#publishing.submitDocument(session, { adapter: rec.source.adapter, body: await this.#document(rec.source.documentId), url: rec.canonicalUrl, idempotencyKey: rec.source.hash });
        if (rec.tools) await this.#publishing.submitDocument(session, { adapter: "mcp-tools", body: await this.#document(rec.tools.documentId), url: rec.canonicalUrl, idempotencyKey: rec.tools.hash });
      } catch (e) {
        const message = e instanceof PublishingError && e.code === "FORBIDDEN" ? "the resource is registered by another publisher; an ownership transfer is required" : (e as Error).message;
        await this.#save(rec, { lastError: { at: this.#now().toISOString(), code: (e as { code?: string }).code ?? "ERROR", message } });
        await this.audit({ ...this.#auditBase(actor), action: "publication.publish", publicationId: rec.id, outcome: "failed", detail: { message } });
        throw e instanceof PublishingError ? err(e.code, message, e.details) : e;
      }
      return this.#finishPublish(actor, rec, r.resourceId);
    }
    const run = await this.#startRun(rec);
    const saved = await this.#save(rec, { refresh: { ...rec.refresh, runId: run.id, runStartedAt: this.#now().toISOString(), runPurpose: "publish" } });
    await this.audit({ ...this.#auditBase(actor), action: "publication.publish", publicationId: rec.id, outcome: "ok", detail: { runId: run.id, pending: true } });
    return this.#view(saved);
  }

  async #startRun(rec: PublicationRecord) {
    const seed = rec.protocol === "appport" ? { kind: "appport" as const, url: rec.origin } : { kind: "document" as const, url: rec.canonicalUrl, adapter: rec.source.adapter };
    // Bounded: this one document (AppPort discovery counts 3), no follow-ups.
    return this.#discovery.startRun({ seeds: [seed], visibility: visibilityOfScope(rec.scope), policy: { maxRequests: 4, perHostRequests: 4, maxHosts: 1, maxDepth: 0, followUps: [], maxAttempts: 3, sameOriginRedirects: true } });
  }

  async #finishPublish(actor: Actor, rec: PublicationRecord & { __version?: number }, resourceId: string): Promise<PublicationView> {
    const now = this.#now().toISOString();
    const fresh = (await this.#load(rec.id))!;
    const o = { ...fresh.ownership! };
    const withResource = { ...fresh, resourceId };
    o.verificationIds = [...(o.verificationIds ?? []), await this.#recordOwnership(withResource, o)].slice(-20);
    const saved = await this.#save(fresh, {
      state: "published",
      resourceId,
      ownership: o,
      publishedAt: fresh.publishedAt ?? now,
      ...(fresh.source.type === "url" ? { refresh: { ...fresh.refresh, runId: undefined, runStartedAt: undefined, runPurpose: undefined, nextAt: new Date(this.#now().getTime() + fresh.refresh.intervalMs).toISOString() } } : {}),
      lastError: undefined,
      stateReason: undefined,
    } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), publisherId: fresh.publisherId, action: "publication.published", publicationId: rec.id, resourceId, outcome: "ok", detail: { scope: rec.scope } });
    if (this.#verifier) {
      // A URL publication was just retrieved and evaluated: the next check follows the interval.
      // A submitted document is checked against its canonical URL now.
      const dueAt = fresh.source.type === "url" ? new Date(this.#now().getTime() + this.#verifier.limits.intervalMs).toISOString() : this.#now().toISOString();
      await this.#verifier.enroll(resourceId, this.#viewer(fresh), { by: "service:publication-worker", publisherId: fresh.publisherId, dueAt }).catch(() => undefined);
    }
    return this.#view(saved);
  }

  // ================================================================ change detection

  /** A publisher's explicit re-ingest request. Rate-limited per publication. */
  async requestRefresh(actor: Actor & { kind: "publisher" }, id: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.refresh");
    if (rec.source.type !== "url") throw err("INVALID_INPUT", "this publication is a submitted document; submit the changed document instead");
    if (rec.state !== "published") throw err("INVALID_INPUT", `only a published publication is refreshed (this one is ${this.#state(rec)})`);
    const now = this.#now();
    if (rec.refresh.requestedAt && now.getTime() - Date.parse(rec.refresh.requestedAt) < this.limits.manualRefreshSpacingMs) {
      throw err("FORBIDDEN", `a refresh was requested less than ${Math.round(this.limits.manualRefreshSpacingMs / 60_000)} minutes ago`, { rateLimited: true, retryAfterMs: this.limits.manualRefreshSpacingMs - (now.getTime() - Date.parse(rec.refresh.requestedAt)) });
    }
    const saved = await this.#save(rec, { refresh: { ...rec.refresh, requestedAt: now.toISOString(), nextAt: now.toISOString() } });
    await this.audit({ ...this.#auditBase(actor), action: "publication.refresh", publicationId: rec.id, outcome: "ok" });
    return this.#view(saved);
  }

  /**
   * One worker pass: settle finished runs, then start due refreshes within the budgets.
   * Idempotent; safe to run from several workers (a publication's record version decides).
   */
  async tick(): Promise<{ settled: number; started: number; revalidated: number; scanned: boolean }> {
    let settled = 0;
    let started = 0;
    // In-flight runs through the hash index (records from before Slice 8: one legacy read per process).
    const legacy = this.#legacyChecked ? [] : (await this.#all<PublicationRecord & { __version: number }>(PUBLICATIONS, [{ field: "state", in: ["draft", "pending-verification", "published"] }])).filter((r) => r.refresh.runId && !(r as { inFlight?: true }).inFlight);
    const inFlight = [...legacy, ...(await this.#all<PublicationRecord & { __version: number }>(PUBLICATIONS, [{ field: "inFlight", eq: true }]))];
    for (const r of inFlight) if (await this.#settle(r).catch(() => false)) settled++;
    this.#legacyChecked = true;
    const now = this.#now().toISOString();
    const before = await this.#watermark.read();
    // Nothing due: read no publication. The watermark is never later than the earliest due refresh.
    if (before && before.earliestDueAt > now) {
      const revalidated = await this.#revalidateIfDue().catch(() => 0);
      return { settled, started, revalidated, scanned: false };
    }
    const waiting = (await this.#all<PublicationRecord & { __version: number }>(PUBLICATIONS, [{ field: "state", eq: "published" }])).filter((r) => r.source.type === "url" && !r.refresh.runId && r.refresh.nextAt);
    const due = waiting.filter((r) => r.refresh.nextAt! <= now).sort((a, b) => (a.refresh.nextAt ?? "").localeCompare(b.refresh.nextAt ?? ""));
    const perPublisher = new Map<string, number>();
    const current = settled ? await this.#all<PublicationRecord & { __version: number }>(PUBLICATIONS, [{ field: "inFlight", eq: true }]) : inFlight.filter((r) => r.refresh.runId);
    for (const r of current) perPublisher.set(r.publisherId, (perPublisher.get(r.publisherId) ?? 0) + 1);
    const startedIds = new Set<string>();
    for (const r of due) {
      if (started >= this.limits.maxRefreshesPerPass) break;
      if ((perPublisher.get(r.publisherId) ?? 0) >= this.limits.maxConcurrentRefreshesPerPublisher) continue;
      try {
        const fresh = (await this.#load(r.id))!;
        if (fresh.refresh.runId) continue;
        const run = await this.#startRun(fresh);
        await this.#save(fresh, { refresh: { ...fresh.refresh, runId: run.id, runStartedAt: this.#now().toISOString(), runPurpose: "refresh" } });
        perPublisher.set(r.publisherId, (perPublisher.get(r.publisherId) ?? 0) + 1);
        started++;
        startedIds.add(r.id);
      } catch {
        /* another worker took it, or the record changed: the next pass decides */
      }
    }
    await this.#watermark.settle(before, waiting.filter((r) => !startedIds.has(r.id)).map((r) => r.refresh.nextAt!).sort()[0] ?? NEVER);
    const revalidated = await this.#revalidateIfDue().catch(() => 0);
    return { settled, started, revalidated, scanned: true };
  }

  #revalidatedAt = 0;
  /** Ownership revalidation reads published records; it is daily work, so a pass runs it at most once a minute. */
  async #revalidateIfDue(): Promise<number> {
    const t = this.#now().getTime();
    if (t - this.#revalidatedAt < 60_000) return 0;
    this.#revalidatedAt = t;
    return this.revalidate();
  }

  /** Settle a publication whose run completed: bind the observed resource, record the outcome, schedule the next refresh. */
  async #settle(rec: PublicationRecord & { __version: number }): Promise<boolean> {
    const runId = rec.refresh.runId!;
    const run = await this.#discovery.getRun(runId);
    if (!run) return false;
    if (run.status !== "completed" && !(await this.#discovery.completeIfSettled(runId))) return false;
    const tasks: DiscoveryTask[] = await this.#discovery.tasks(runId);
    const task = tasks[0];
    const at = this.#now().toISOString();
    const ok = !!task && (task.status === "succeeded" || task.status === "not-modified");
    const outcome = task?.outcome;
    const resourceId = ok ? (outcome?.resourceIds?.[0] ?? (rec.protocol === "appport" ? await this.#ledger.findByIdentifier(this.#viewer(rec), "service", { scheme: "appport-origin", value: rec.origin }) : undefined)) : undefined;
    const contentHash = outcome?.retrieval?.contentHash ?? outcome?.retrievals?.at(-1)?.contentHash;
    const purpose = rec.refresh.runPurpose ?? "refresh";
    const record = { id: nid("prf", rec.id, runId), publicationId: rec.id, publisherId: rec.publisherId, runId, purpose, startedAt: rec.refresh.runStartedAt, completedAt: at, taskStatus: task?.status ?? "missing", ...(contentHash ? { contentHash } : {}), ...(outcome?.lifecycle ? { lifecycle: outcome.lifecycle } : {}), ...(outcome?.error ? { error: outcome.error } : {}), ...(resourceId ? { resourceId } : {}) };
    await this.#db.collection(REFRESHES).insert(record as never, record.id).catch(() => {});

    // Independent verification of the same retrieval (no second request). A failure here is
    // recorded by the verifier itself; it never blocks the publication's own bookkeeping.
    const subject = resourceId ?? rec.resourceId;
    if (this.#verifier && subject) {
      await this.#verifier.evaluateRun(subject, rec.scope, runId, { trigger: `publication-${purpose}`, publisherId: rec.publisherId }).catch(() => undefined);
    }
    if (!ok || !resourceId) {
      // A failed retrieval is never a removal: the resource keeps its state; the failure is
      // recorded, and the next attempt backs off.
      const failures = rec.refresh.consecutiveFailures + 1;
      const backoff = Math.min(this.limits.maxRefreshBackoffMs, rec.refresh.intervalMs * 2 ** Math.min(failures, 10));
      const message = outcome?.error ? `${outcome.error.category}: ${outcome.error.message}` : `the document could not be read (task ${task?.status ?? "missing"})`;
      await this.#save(rec, {
        refresh: { ...rec.refresh, runId: undefined, runStartedAt: undefined, runPurpose: undefined, lastRunAt: at, lastOutcome: "failed", lastError: message, consecutiveFailures: failures, ...(purpose === "refresh" ? { nextAt: new Date(this.#now().getTime() + backoff).toISOString() } : {}) },
        lastError: { at, code: "RETRIEVAL_FAILED", message },
      } as Partial<PublicationRecord>);
      await this.audit({ actor: "service:publication-worker", publisherId: rec.publisherId, action: `publication.${purpose}`, publicationId: rec.id, outcome: "failed", detail: { runId, message } });
      return true;
    }
    if (purpose === "publish") {
      try {
        await this.#ensureProof(rec);
        await this.#ledger.register(resourceId, this.#viewer(rec), rec.publisherId, `publisher:${rec.publisherId}`, `publication ${rec.id}`);
      } catch (e) {
        const message = e instanceof LedgerError && e.code === "FORBIDDEN" ? "the resource Search observed at this URL is registered by another publisher; an ownership transfer is required" : (e as Error).message;
        await this.#save(rec, { refresh: { ...rec.refresh, runId: undefined, runStartedAt: undefined, runPurpose: undefined, lastRunAt: at }, lastError: { at, code: "FORBIDDEN", message } } as Partial<PublicationRecord>);
        await this.audit({ actor: "service:publication-worker", publisherId: rec.publisherId, action: "publication.publish", publicationId: rec.id, resourceId, outcome: "failed", detail: { message } });
        return true;
      }
      await this.#save(rec, { refresh: { ...rec.refresh, lastRunAt: at, lastOutcome: "changed", consecutiveFailures: 0, ...(contentHash ? { lastContentHash: contentHash } : {}) } });
      await this.#finishPublish({ kind: "operator", id: "service:publication-worker" }, { ...(await this.#load(rec.id))! }, resourceId);
      return true;
    }
    const changed = task.status === "succeeded" && contentHash !== rec.refresh.lastContentHash;
    await this.#save(rec, {
      refresh: { ...rec.refresh, runId: undefined, runStartedAt: undefined, runPurpose: undefined, lastRunAt: at, lastOutcome: changed ? "changed" : "unchanged", lastError: undefined, consecutiveFailures: 0, ...(contentHash ? { lastContentHash: contentHash } : {}), nextAt: new Date(this.#now().getTime() + rec.refresh.intervalMs).toISOString() },
      lastError: undefined,
    } as Partial<PublicationRecord>);
    await this.audit({ actor: "service:publication-worker", publisherId: rec.publisherId, action: "publication.refresh", publicationId: rec.id, resourceId, outcome: "ok", detail: { runId, changed, ...(outcome?.lifecycle ? { lifecycle: outcome.lifecycle } : {}) } });
    return true;
  }

  // ================================================================ lifecycle

  /** The capabilities currently advertised for the primary resource. */
  async #capabilityIds(rec: PublicationRecord): Promise<string[]> {
    if (!rec.resourceId) return [];
    const v = await this.#ledger.describe(rec.resourceId, this.#viewer(rec)).catch(() => null);
    if (!v) return [];
    const ids = new Set(v.relationships.outgoing.filter((r) => r.kind === "exposes" || r.kind === "implements").map((r) => r.to));
    for (const sk of [`publisher:${rec.publisherId}`, "crawler:appport-search"]) for (const x of (await advertisedBy(this.#ledger, this.#viewer(rec), { resourceType: v.resource.type, identifiers: v.identifiers as never }, sk).catch(() => ({ ids: new Set<string>() }))).ids) ids.add(x);
    return [...ids];
  }

  /** Publisher withdrawal. Distinct from unavailability: the resource and its capabilities are retired by the publisher, history kept. */
  async retire(actor: Actor & { kind: "publisher" }, id: string, reason?: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.retire");
    if (rec.state === "retired") return this.#view(rec);
    if (rec.state === "suspended") throw err("FORBIDDEN", "a suspended publication can only be changed by the operator");
    const why = `publisher withdrew${reason ? `: ${String(reason).slice(0, 300)}` : ""}`;
    const actorId = this.#actorId(actor);
    if (rec.resourceId) {
      const viewer = this.#viewer(rec);
      for (const cid of await this.#capabilityIds(rec)) await this.#ledger.retire(cid, viewer, actorId, why).catch(() => {});
      await this.#ledger.retire(rec.resourceId, viewer, actorId, why, { registrant: rec.publisherId }).catch((e) => {
        if (!(e instanceof LedgerError && e.code === "CONFLICT")) throw e;
      });
    }
    const saved = await this.#save(rec, { state: "retired", withdrawnAt: this.#now().toISOString(), stateReason: why, refresh: { ...rec.refresh, nextAt: undefined } } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), action: "publication.retire", publicationId: rec.id, ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), outcome: "ok", detail: { reason: why } });
    return this.#view(saved);
  }

  /** Undo a withdrawal. Same identities; needs current ownership. Only what this publisher retired is reactivated. */
  async reactivate(actor: Actor & { kind: "publisher" }, id: string, reason?: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.reactivate");
    if (rec.state !== "retired") throw err("INVALID_INPUT", `the publication is ${this.#state(rec)}, not retired`);
    if (!this.#ownershipCurrent(rec)) throw err("FORBIDDEN", "verify ownership again before reactivating");
    const actorId = this.#actorId(actor);
    const why = `publisher reactivated${reason ? `: ${String(reason).slice(0, 300)}` : ""}`;
    if (rec.resourceId) {
      const viewer = this.#viewer(rec);
      await this.#ledger.reactivate(rec.resourceId, viewer, actorId, why, { registrant: rec.publisherId }).catch((e) => {
        if (!(e instanceof LedgerError && e.code === "CONFLICT")) throw e;
      });
      for (const cid of await this.#capabilityIds(rec)) {
        const h = await this.#ledger.history(cid, viewer).catch(() => null);
        const last = h?.events.at(-1);
        if (last?.kind === "retired" && last.actor === actorId && last.reason?.startsWith("publisher withdrew")) await this.#ledger.reactivate(cid, viewer, actorId, why).catch(() => {});
      }
    }
    const saved = await this.#save(rec, { state: rec.resourceId ? "published" : "draft", withdrawnAt: undefined, stateReason: undefined, ...(rec.source.type === "url" ? { refresh: { ...rec.refresh, nextAt: this.#now().toISOString() } } : {}) } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), action: "publication.reactivate", publicationId: rec.id, ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), outcome: "ok" });
    return this.#view(saved);
  }

  /**
   * Change where the publication is visible. Before publication it is a setting. After, the
   * scope is part of the resource's identity: the resource is withdrawn from the old scope
   * (history stays there) and the publication returns to draft for publishing in the new one.
   */
  async setVisibility(actor: Actor & { kind: "publisher" }, id: string, scope: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.visibility");
    const scopes = publishScopes(actor.session.publisher);
    if (!scopes.includes(scope)) throw err("FORBIDDEN", `this publisher cannot publish into scope "${scope}"`, { allowed: scopes });
    if (scope === rec.scope) return this.#view(rec);
    if (rec.state === "suspended" || rec.refresh.runId) throw err("INVALID_INPUT", "the publication is suspended or being published; try again later");
    const newId = nid("pbl", rec.publisherId, scope, rec.canonicalUrl);
    if (await this.#load(newId)) throw err("INVALID_INPUT", "a publication for this URL already exists in that scope", { publicationId: newId });
    if (rec.resourceId && rec.state !== "retired") await this.retire(actor, id, `moved to scope ${scope}`);
    const moved = (await this.#load(id))!;
    // The new scope gets its own publication record; the old one stays (retired) as history.
    const now = this.#now().toISOString();
    const next: PublicationRecord = { ...strip<PublicationRecord>(moved), id: newId, scope, state: "draft", createdAt: now, updatedAt: now, refresh: { intervalMs: rec.refresh.intervalMs, consecutiveFailures: 0 } };
    delete next.resourceId;
    delete next.publishedAt;
    delete next.withdrawnAt;
    delete next.stateReason;
    delete next.lastError;
    delete next.transfer;
    await this.#save(next, {});
    await this.audit({ ...this.#auditBase(actor), action: "publication.visibility", publicationId: rec.id, outcome: "ok", detail: { from: rec.scope, to: scope, newPublicationId: newId, withdrawn: !!rec.resourceId } });
    return this.#view((await this.#load(newId))!);
  }

  // ================================================================ transfer

  async offerTransfer(actor: Actor & { kind: "publisher" }, id: string, toPublisherId: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "transfer.offer");
    if (toPublisherId === rec.publisherId) throw err("INVALID_INPUT", "the publication already belongs to that publisher");
    const to = await this.#publisher(String(toPublisherId)).catch(() => null);
    if (!to || to.status !== "active" || !publishScopes(to).includes(rec.scope)) throw err("INVALID_INPUT", "that publisher does not exist or cannot publish into this publication's scope");
    const now = this.#now();
    const saved = await this.#save(rec, { transfer: { toPublisherId: to.id, offeredAt: now.toISOString(), offeredBy: this.#actorId(actor), expiresAt: new Date(now.getTime() + this.limits.challengeTtlMs).toISOString() } });
    await this.audit({ ...this.#auditBase(actor), action: "transfer.offer", publicationId: rec.id, outcome: "ok", detail: { toPublisherId: to.id } });
    return this.#view(saved);
  }

  async acceptTransfer(actor: Actor & { kind: "publisher" }, id: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "transfer.accept", { transferee: true });
    if (rec.transfer?.toPublisherId !== actor.session.publisher.id) throw err("NOT_FOUND", "publication not found");
    const saved = await this.#save(rec, { transfer: { ...rec.transfer, acceptedAt: this.#now().toISOString() } });
    await this.audit({ ...this.#auditBase(actor), action: "transfer.accept", publicationId: rec.id, outcome: "ok", detail: { next: "prove ownership with a challenge to complete the transfer" } });
    return this.#view(saved);
  }

  /** The recipient proved ownership: move the registration, keep every earlier record. */
  async #completeTransfer(actor: Actor & { kind: "publisher" }, rec: PublicationRecord & { __version: number }, ownership: Ownership) {
    const from = rec.publisherId;
    const to = actor.session.publisher.id;
    const why = `transfer offered by ${rec.transfer!.offeredBy}, accepted and ownership proven by publisher:${to}`;
    if (rec.resourceId) {
      const viewer = this.#viewer(rec);
      await this.#ledger.transferRegistration(rec.resourceId, viewer, from, to, `publisher:${to}`, why).catch((e) => {
        if (!(e instanceof LedgerError && e.code === "CONFLICT")) throw e;
      });
      // The previous owner's ownership evidence ends here; the new owner's starts.
      const prev = rec.ownership;
      if (prev && prev.status === "verified") await this.#recordOwnership(rec, { ...prev, status: "revoked", checkedAt: ownership.checkedAt, reason: "ownership transferred", method: "operator" }, "failed");
      if (rec.state === "published") ownership.verificationIds.push(await this.#recordOwnership(rec, ownership));
    }
    const saved = await this.#save(rec, { publisherId: to, ownership, transfer: undefined } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), action: "transfer.complete", publicationId: rec.id, ...(rec.resourceId ? { resourceId: rec.resourceId } : {}), outcome: "ok", detail: { from, to } });
    await this.audit({ actor: `publisher:${to}`, publisherId: from, action: "transfer.complete", publicationId: rec.id, outcome: "ok", detail: { from, to } });
    return { outcome: "verified" as const, transferred: true, evidence: ownership.evidence ?? {}, publication: await this.#view(saved) };
  }

  // ================================================================ operator

  async suspend(actor: Actor & { kind: "operator" }, id: string, reason: string): Promise<PublicationView> {
    if (!reason?.trim()) throw err("INVALID_INPUT", "a reason is required");
    const rec = await this.#owned(actor, id, "publication.suspend");
    if (rec.resourceId) await this.#ledger.suspend(rec.resourceId, this.#viewer(rec), actor.id, reason).catch((e) => {
      if (!(e instanceof LedgerError && e.code === "CONFLICT")) throw e;
    });
    const saved = await this.#save(rec, { state: "suspended", stateReason: `suspended by the operator: ${reason}`, refresh: { ...rec.refresh, nextAt: undefined } } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), publisherId: rec.publisherId, action: "publication.suspend", publicationId: rec.id, outcome: "ok", detail: { reason } });
    return this.#view(saved);
  }

  async unsuspend(actor: Actor & { kind: "operator" }, id: string, reason: string): Promise<PublicationView> {
    const rec = await this.#owned(actor, id, "publication.unsuspend");
    if (rec.state !== "suspended") throw err("INVALID_INPUT", "the publication is not suspended");
    if (rec.resourceId) await this.#ledger.reactivate(rec.resourceId, this.#viewer(rec), actor.id, reason).catch(() => {});
    const saved = await this.#save(rec, { state: rec.resourceId ? "published" : "draft", stateReason: undefined, ...(rec.source.type === "url" && rec.resourceId ? { refresh: { ...rec.refresh, nextAt: this.#now().toISOString() } } : {}) } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), publisherId: rec.publisherId, action: "publication.unsuspend", publicationId: rec.id, outcome: "ok", detail: { reason } });
    return this.#view(saved);
  }

  /** Operator override of ownership (e.g. a dispute resolved out of band). Requires a reason; audited. */
  async forceTransfer(actor: Actor & { kind: "operator" }, id: string, toPublisherId: string, reason: string): Promise<PublicationView> {
    if (!reason?.trim()) throw err("INVALID_INPUT", "a reason is required");
    const rec = await this.#owned(actor, id, "transfer.force");
    const to = await this.#publisher(toPublisherId);
    if (rec.resourceId) {
      await this.#ledger.transferRegistration(rec.resourceId, this.#viewer(rec), rec.publisherId, to.id, actor.id, reason).catch((e) => {
        if (!(e instanceof LedgerError && e.code === "CONFLICT")) throw e;
      });
      if (rec.ownership?.status === "verified") await this.#recordOwnership(rec, { ...rec.ownership, status: "revoked", method: "operator", checkedAt: this.#now().toISOString(), reason: `operator transfer: ${reason}` }, "failed");
    }
    // The recipient holds the registration but has not proven ownership: it must, before the publication counts as verified again.
    const saved = await this.#save(rec, { publisherId: to.id, ownership: undefined, transfer: undefined } as Partial<PublicationRecord>);
    await this.audit({ ...this.#auditBase(actor), publisherId: rec.publisherId, action: "transfer.force", publicationId: rec.id, outcome: "ok", detail: { from: rec.publisherId, to: to.id, reason } });
    return this.#view(saved);
  }

  /** Operator view of every publication (bounded). */
  async listAll(limit = 500): Promise<PublicationView[]> {
    const recs = (await this.#all<PublicationRecord>(PUBLICATIONS, [])).slice(0, limit);
    return Promise.all(recs.map((r) => this.#view(r)));
  }

  // ================================================================ history

  /** Everything recorded about a publication: audit, registrations, lifecycle, observations, ownership evidence and refreshes. */
  async history(actor: Actor, id: string) {
    const rec = await this.#owned(actor, id, "publication.history");
    const viewer = this.#viewer(rec);
    const audit = (await this.#all<AuditEvent>(AUDIT, [{ field: "publicationId", eq: rec.id }])).map((a) => strip<AuditEvent>(a)).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    const refreshes = (await this.#all<Record<string, unknown> & { completedAt: string }>(REFRESHES, [{ field: "publicationId", eq: rec.id }])).map((r) => strip<Record<string, unknown> & { completedAt: string }>(r)).sort((a, b) => a.completedAt.localeCompare(b.completedAt));
    const challenges = (await this.#all<ChallengeRecord>(CHALLENGES, [{ field: "publicationId", eq: rec.id }])).map((c) => {
      const { token: _t, tokenDigest: _d, ...rest } = strip<ChallengeRecord>(c);
      return rest;
    });
    let ledger: Record<string, unknown> | undefined;
    if (rec.resourceId) {
      const h = await this.#ledger.history(rec.resourceId, viewer).catch(() => null);
      const v = await this.#ledger.describe(rec.resourceId, viewer).catch(() => null);
      const registrations = await this.#ledger.registrationHistory(rec.resourceId, viewer).catch(() => []);
      ledger = {
        resourceId: rec.resourceId,
        events: h?.events.map((e) => ({ kind: e.kind, from: e.from ?? null, to: e.to, actor: e.actor, at: e.at, reason: e.reason ?? null })) ?? [],
        observations: h?.observations.map((o) => ({ id: o.id, source: `${o.source.kind}:${o.source.id}`, adapter: o.source.adapter, observedAt: o.observedAt, basis: o.basis })) ?? [],
        registrations,
        ownership: v ? v.evidence.dimensions.ownership : null,
      };
    }
    return { publicationId: rec.id, audit, challenges, refreshes, ...(ledger ? { ledger } : {}) };
  }

  /** Audit events about one publisher (its own actions and actions on its publications). */
  async auditFor(publisherId: string, limit = 200): Promise<AuditEvent[]> {
    return (await this.#all<AuditEvent>(AUDIT, [{ field: "publisherId", eq: publisherId }])).map((a) => strip<AuditEvent>(a)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }
}

export interface PublicationView {
  id: string;
  publisherId: string;
  protocol: PublicationProtocol;
  canonicalUrl: string;
  origin: string;
  scope: string;
  source: { type: "url"; adapter: string } | { type: "document"; adapter: string; hash: string; bytes: number };
  tools?: { hash: string; bytes: number };
  endpoints: string[];
  state: PublicationState;
  stateReason?: string;
  resource?: { id: string; type: string; status: string; name?: string; labels: string[] };
  capabilities: { id: string; name: string; status: string }[];
  ownership: { status: "none" | "pending" | "verified" | "expired" | "failed" | "revoked"; method?: string; checkedAt?: string; expiresAt?: string; reason?: string; note: string };
  challenges: ReturnType<PublicationService["requestChallenge"]> extends Promise<infer C> ? C[] : never;
  refresh: { applies: boolean; intervalHours: number; inProgress: boolean; nextAt?: string; lastRunAt?: string; lastOutcome?: string; lastError?: string; consecutiveFailures: number };
  transfer?: { toPublisherId: string; offeredAt: string; expiresAt: string; acceptedAt?: string };
  lastError?: { at: string; code: string; message: string };
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  withdrawnAt?: string;
  next: string[];
}

export interface PreviewView {
  source: "submitted" | "retrieved";
  url: string;
  state?: string;
  retrieval?: { ok: boolean; status?: number; contentHash?: string; bytes?: number; category?: string; message?: string };
  resources: { type: string; identifiers: { scheme: string; value: string }[]; name?: unknown }[];
  capabilities: { name: string; version?: unknown; native?: unknown; hasInputSchema?: boolean }[];
  findings: Finding[];
  complete: boolean;
}

export { scopeKeyOf };
