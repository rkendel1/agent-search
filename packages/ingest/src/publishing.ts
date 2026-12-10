import { createHash, randomBytes } from "node:crypto";
import {
  LedgerError,
  authorityKeys,
  withinAuthority,
  type IdentifierInput,
  type ObservationInput,
  type PublisherRecord,
  type RelationshipInput,
  type ResourceLedger,
  type ResourceType,
  type StatementInput,
  type Viewer,
  type Visibility,
} from "@appport/search-core";
import type { Retriever } from "@appport/search-retrieval";
import { DOCUMENT_ADAPTERS, type Finding } from "./adapters/index.js";
import { advertisedBy, reconcileAdvertised, type ReconcileResult } from "./reconcile.js";
import type { AppPortServices } from "./pipeline.js";

/**
 * Registered publishing.
 *
 * Authentication reuses AppPort Services API keys: each publisher is one Services tenant
 * (tenant id = publisher id), and a key authenticates as that tenant. Authorization of
 * key issuance and revocation is AuthBoundry's, through the host's Services instance.
 *
 * Ownership of a resource is the ledger's registration guard: the first publisher to
 * register a resource holds it, and no other publisher can register, update or retire it.
 * Publishing is a declaration. It never confers verification; ownership verification is a
 * separate, opt-in challenge that the publisher triggers.
 */

const ADAPTER = { id: "publish-api", version: "0.1.0" } as const;
const CHALLENGES = "ownership_challenges";
export const CHALLENGE_PATH = "/.well-known/appport-search-verification.txt";
const CHALLENGE_TTL_MS = 7 * 24 * 3600_000;
const OWNERSHIP_TTL_MS = 30 * 24 * 3600_000;

/** Types a publisher may register. Organizations and documents are only referenced. */
const REGISTRABLE: ReadonlySet<ResourceType> = new Set(["agent", "service", "api", "mcp_server", "capability", "dataset"] as ResourceType[]);
/** Identifier schemes whose value carries an origin that a challenge can prove control of. */
const ORIGIN_SCHEMES = new Set(["url", "a2a-agent-card", "mcp-endpoint", "openapi-document", "appport-origin", "api-endpoint", "capability-ref"]);
const SUBMITTABLE = new Set(["a2a-agent-card", "openapi", "mcp-server-json", "mcp-tools"]);

export class PublishingError extends Error {
  constructor(
    readonly code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "INVALID_INPUT" | "CHALLENGE_FAILED",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "PublishingError";
  }
}

/** An authenticated publisher. Obtain one only from `authenticate`. */
export interface PublisherSession {
  readonly publisher: PublisherRecord;
  readonly credentialId: string;
}

export interface RegisterInput {
  resourceType: ResourceType;
  identifiers: IdentifierInput[];
  statements?: StatementInput[];
  relationships?: RelationshipInput[];
  /** Interfaces (endpoints) the resource is reachable through. Declared, not verified. */
  interfaces?: { url: string; protocol: string; protocolVersion?: string }[];
  /** Capabilities the resource exposes, registered under the same publisher. */
  capabilities?: { key: string; name: string; description?: string; statements?: StatementInput[] }[];
  idempotencyKey?: string;
}

export interface PublishResult {
  resourceId: string;
  observationId: string;
  registered: boolean;
  capabilities: { key: string; resourceId?: string; error?: string }[];
  findings: Finding[];
}

const digest = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);

function forbidden(error: unknown): PublishingError | null {
  if (error instanceof LedgerError && error.code === "FORBIDDEN") return new PublishingError("FORBIDDEN", error.message);
  return null;
}

export class PublishingService {
  readonly #ledger: ResourceLedger;
  readonly #services: AppPortServices;
  readonly #retriever: Retriever;
  readonly #now: () => Date;

  constructor(options: { ledger: ResourceLedger; services: AppPortServices; retriever: Retriever; now?: () => Date }) {
    this.#ledger = options.ledger;
    this.#services = options.services;
    this.#retriever = options.retriever;
    this.#now = options.now ?? (() => new Date());
  }

  // ---------------------------------------------------------------- accounts

  /**
   * Host operation: create a publisher and its first API key. `operator` is the host
   * identity making the request; AuthBoundry decides whether it may create keys.
   * The secret is returned once and never stored in clear.
   */
  async enrollPublisher(input: { name: string; visibility?: Visibility; contact?: string; operator: { principalId: string; principalType?: string } }): Promise<{ publisher: PublisherRecord; apiKey: { id: string; secret: string } }> {
    const visibility = input.visibility ?? { scope: "public" };
    const publisher = await this.#ledger.createPublisher({ name: input.name, visibility, ...(input.contact ? { contact: input.contact } : {}) });
    const apiKey = await this.issueKey(publisher.id, input.operator);
    return { publisher: { ...publisher, accountRef: publisher.id }, apiKey };
  }

  /** Host operation: another key for a publisher (rotation is AppPort Services'). */
  async issueKey(publisherId: string, operator: { principalId: string; principalType?: string }): Promise<{ id: string; secret: string }> {
    const caller = this.#services.identify({ principalId: operator.principalId, principalType: operator.principalType ?? "operator", tenantId: publisherId });
    if (!caller) throw new PublishingError("UNAUTHENTICATED", "the operator identity was not accepted");
    const created = await this.#services.apiKeys.createApiKey({ name: `publisher ${publisherId}` }, caller);
    return { id: created.id, secret: created.secret };
  }

  /** Resolve an API key secret to a publisher session, or null. */
  async authenticate(secret: string): Promise<PublisherSession | null> {
    if (typeof secret !== "string" || !secret) return null;
    const principal = await this.#services.apiKeys.authenticateApiKey(secret);
    if (!principal?.credentialId) return null;
    const publisher = await this.#ledger.db.collection("publishers").get(principal.tenantId);
    if (!publisher) return null;
    const record = publisher as unknown as PublisherRecord;
    if (record.status !== "active") return null;
    const { __version: _v, __versionToken: _t, ...clean } = record as PublisherRecord & { __version?: unknown; __versionToken?: unknown };
    return Object.freeze({ publisher: clean as PublisherRecord, credentialId: principal.credentialId });
  }

  #viewer(session: PublisherSession): Viewer {
    return { scopes: [session.publisher.visibility] };
  }

  #source(session: PublisherSession, originalId?: string) {
    return { kind: "publisher" as const, id: session.publisher.id, adapter: ADAPTER.id, adapterVersion: ADAPTER.version, ...(originalId ? { originalId } : {}) };
  }

  #require(session: PublisherSession | null | undefined): asserts session is PublisherSession {
    if (!session?.publisher?.id || !session.credentialId) throw new PublishingError("UNAUTHENTICATED", "an authenticated publisher is required");
  }

  // ---------------------------------------------------------------- publishing

  /** Register (or update) a resource the publisher declares, with its interfaces and capabilities. */
  async register(session: PublisherSession, input: RegisterInput): Promise<PublishResult> {
    this.#require(session);
    if (!REGISTRABLE.has(input.resourceType)) throw new PublishingError("INVALID_INPUT", `a publisher cannot register a ${input.resourceType}`);
    if (!input.identifiers?.length) throw new PublishingError("INVALID_INPUT", "at least one identifier is required");
    const now = this.#now().toISOString();
    const findings: Finding[] = [];
    const capabilityIds = (input.capabilities ?? []).slice(0, 200).map((c) => ({ cap: c, ids: [{ scheme: "publisher-ref", value: `${session.publisher.id}/${input.identifiers[0]!.scheme}/${input.identifiers[0]!.value}#${c.key}` }] as IdentifierInput[] }));
    const interfaces = (input.interfaces ?? []).slice(0, 50);
    const primary: ObservationInput = {
      source: this.#source(session),
      network: "web",
      visibility: session.publisher.visibility,
      resourceType: input.resourceType,
      identifiers: [...input.identifiers, ...interfaces.map((i) => ({ scheme: "api-endpoint" as const, value: i.url }))],
      basis: "declared",
      observedAt: now,
      statements: [...(input.statements ?? []), ...(interfaces.length ? [{ predicate: "interfaces", value: interfaces }] : [])],
      relationships: [...(input.relationships ?? []), ...capabilityIds.map(({ ids }) => ({ kind: "exposes" as const, target: { type: "capability" as ResourceType, identifiers: ids } }))],
      ...(input.idempotencyKey ? { idempotencyKey: `publish:${session.publisher.id}:${input.idempotencyKey}` } : {}),
    };
    let result;
    try {
      result = await this.#ledger.observe(primary, { registrant: session.publisher.id });
    } catch (error) {
      throw forbidden(error) ?? error;
    }
    if (!result.resourceId) {
      throw new PublishingError("INVALID_INPUT", "the identifiers match more than one existing resource; nothing was registered", { conflictCandidates: result.conflictCandidates, observationId: result.observationId });
    }
    const capabilities: PublishResult["capabilities"] = [];
    for (const { cap, ids } of capabilityIds) {
      try {
        const r = await this.#ledger.observe(
          {
            source: this.#source(session),
            network: "web",
            visibility: session.publisher.visibility,
            resourceType: "capability",
            identifiers: ids,
            basis: "declared",
            observedAt: now,
            statements: [{ predicate: "name", value: cap.name }, ...(cap.description ? [{ predicate: "description", value: cap.description }] : []), ...(cap.statements ?? [])],
            ...(input.idempotencyKey ? { idempotencyKey: `publish:${session.publisher.id}:${input.idempotencyKey}:${cap.key}` } : {}),
          },
          { registrant: session.publisher.id },
        );
        capabilities.push({ key: cap.key, ...(r.resourceId ? { resourceId: r.resourceId } : { error: "identity conflict" }) });
      } catch (error) {
        const f = forbidden(error);
        if (!f) throw error;
        capabilities.push({ key: cap.key, error: f.message });
      }
    }
    return { resourceId: result.resourceId, observationId: result.observationId, registered: result.registered ?? false, capabilities, findings };
  }

  /**
   * Submit a machine-readable description (Agent Card, OpenAPI, MCP server.json). It is
   * parsed by the same adapter the crawler uses and recorded as the publisher's declaration.
   * The submitted body is not fetched from anywhere and nothing it names is contacted.
   */
  async submitDocument(session: PublisherSession, input: { adapter: string; body: Uint8Array | string; url?: string; idempotencyKey?: string }): Promise<PublishResult & { status: string; lifecycle?: ReconcileResult }> {
    this.#require(session);
    if (!SUBMITTABLE.has(input.adapter)) throw new PublishingError("INVALID_INPUT", `documents of type ${input.adapter} cannot be submitted`);
    const adapter = DOCUMENT_ADAPTERS[input.adapter]!;
    const body = typeof input.body === "string" ? new TextEncoder().encode(input.body) : input.body;
    if (body.byteLength > 1024 * 1024) throw new PublishingError("INVALID_INPUT", "documents are limited to 1 MiB");
    const hash = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const output = adapter.parse(body, {
      ...(input.url ? { url: input.url } : {}),
      network: "web",
      visibility: session.publisher.visibility,
      observedAt: this.#now().toISOString(),
      origin: { kind: "submitted", publisherId: session.publisher.id },
      content: { hash, bytes: body.byteLength },
    });
    if (output.status !== "parsed" || !output.observations.length) {
      throw new PublishingError("INVALID_INPUT", "the document is not valid", { findings: output.findings });
    }
    const findings = [...output.findings];
    // A complete document replaces what this publisher's documents advertised for the resource.
    const sourceKey = `publisher:${session.publisher.id}`;
    const viewer = this.#viewer(session);
    // The document speaks for its URL's origin (proven before publishing, by the publication
    // service) and for the publisher's own references; nothing it declares beyond that
    // identifies anything.
    const authority = { ...(input.url ? { origins: [new URL(input.url).origin] } : {}), publisherId: session.publisher.id };
    const keys = authorityKeys(authority);
    if (output.primary) {
      const ids = output.primary.identifiers.filter((i) => withinAuthority(i, keys));
      output.primary = ids.length ? { ...output.primary, identifiers: ids } : undefined;
    }
    const target = output.complete === true ? output.primary : undefined;
    const before = target ? (await advertisedBy(this.#ledger, viewer, target, sourceKey)).ids : new Set<string>();
    let primaryResult: { resourceId: string; observationId: string; registered: boolean } | undefined;
    const capabilities: PublishResult["capabilities"] = [];
    for (const [i, obs] of output.observations.entries()) {
      const registrable = REGISTRABLE.has(obs.input.resourceType);
      try {
        const r = await this.#ledger.observe(
          { ...obs.input, ...(input.idempotencyKey ? { idempotencyKey: `submit:${session.publisher.id}:${input.idempotencyKey}:${i}` } : {}) },
          { ...(registrable ? { registrant: session.publisher.id } : {}), ...(obs.requireExisting ? { requireExisting: true } : {}), authority },
        );
        if (i === 0) {
          if (!r.resourceId) throw new PublishingError("INVALID_INPUT", "the document's identifiers match more than one existing resource", { conflictCandidates: r.conflictCandidates });
          primaryResult = { resourceId: r.resourceId, observationId: r.observationId, registered: r.registered ?? false };
        } else if (obs.input.resourceType === "capability") {
          capabilities.push({ key: obs.input.identifiers[0]!.value, ...(r.resourceId ? { resourceId: r.resourceId } : { error: "identity conflict" }) });
        }
      } catch (error) {
        if (i === 0 && obs.requireExisting && error instanceof LedgerError && error.code === "NOT_FOUND") {
          throw new PublishingError("NOT_FOUND", "the document describes a resource Search does not know yet; publish or register it first (for MCP tools: the server's server.json)");
        }
        if (i === 0 && obs.requireExisting && error instanceof LedgerError && error.code === "NOT_FOUND") {
          throw new PublishingError("NOT_FOUND", "the document describes a resource Search does not know yet; publish or register it first (for MCP tools: the server's server.json)");
        }
        if (error instanceof LedgerError && error.code === "INVALID_INPUT" && i > 0) {
          findings.push({ severity: "warning", code: "publish.outside-authority", message: error.message.slice(0, 300), path: `/observations/${i}` });
          continue;
        }
        if (error instanceof LedgerError && error.code === "INVALID_INPUT" && i === 0) {
          throw new PublishingError("INVALID_INPUT", `the document does not identify a resource at its own origin: ${error.message.slice(0, 300)}`);
        }
        const f = forbidden(error);
        if (!f) throw error;
        // The primary resource belongs to another publisher: nothing was written.
        if (i === 0) throw f;
        findings.push({ severity: "warning", code: "publish.forbidden", message: f.message, path: `/observations/${i}` });
      }
    }
    const lifecycle = target
      ? await reconcileAdvertised({ ledger: this.#ledger, viewer, target, sourceKey, before, actor: sourceKey, registrant: session.publisher.id, document: input.url ?? `a submitted ${input.adapter} document`, at: this.#now().toISOString() })
      : undefined;
    return { ...primaryResult!, capabilities, findings, status: output.status, ...(lifecycle && (lifecycle.retired.length || lifecycle.reactivated.length || lifecycle.skipped.length) ? { lifecycle } : {}) };
  }

  /** Change what the publisher declares about a resource it registered. */
  async update(session: PublisherSession, resourceId: string, change: { statements?: StatementInput[]; retracts?: string[]; relationships?: RelationshipInput[] }): Promise<{ observationId: string }> {
    this.#require(session);
    const viewer = this.#viewer(session);
    const registration = await this.#ledger.getRegistration(resourceId, viewer).catch(() => null);
    if (!registration) throw new PublishingError("NOT_FOUND", "resource not found or not registered");
    if (registration.publisherId !== session.publisher.id) throw new PublishingError("FORBIDDEN", "the resource is registered by another publisher");
    const view = await this.#ledger.describe(registration.resourceId, viewer);
    const strong = view.identifiers.filter((i) => i.scheme !== "hostname" && i.scheme !== "name");
    try {
      const r = await this.#ledger.observe(
        {
          source: this.#source(session),
          network: view.resource.network,
          visibility: session.publisher.visibility,
          resourceType: view.resource.type,
          identifiers: strong,
          basis: "declared",
          observedAt: this.#now().toISOString(),
          ...(change.statements ? { statements: change.statements } : {}),
          ...(change.retracts ? { retracts: change.retracts } : {}),
          ...(change.relationships ? { relationships: change.relationships } : {}),
        },
        { registrant: session.publisher.id, requireExisting: true },
      );
      return { observationId: r.observationId };
    } catch (error) {
      throw forbidden(error) ?? error;
    }
  }

  /** Retire a resource the publisher registered. History is kept; the resource can be reactivated. */
  async retire(session: PublisherSession, resourceId: string, reason?: string): Promise<void> {
    this.#require(session);
    try {
      await this.#ledger.retire(resourceId, this.#viewer(session), `publisher:${session.publisher.id}`, reason, { registrant: session.publisher.id });
    } catch (error) {
      throw forbidden(error) ?? error;
    }
  }

  async reactivate(session: PublisherSession, resourceId: string, reason?: string): Promise<void> {
    this.#require(session);
    try {
      await this.#ledger.reactivate(resourceId, this.#viewer(session), `publisher:${session.publisher.id}`, reason, { registrant: session.publisher.id });
    } catch (error) {
      throw forbidden(error) ?? error;
    }
  }

  // ---------------------------------------------------------------- opt-in ownership verification

  /**
   * Start an ownership challenge for one origin of a registered resource. The publisher
   * proves control by serving the token at CHALLENGE_PATH on that origin.
   */
  async requestOwnershipChallenge(session: PublisherSession, resourceId: string, origin: string): Promise<{ challengeId: string; url: string; token: string; expiresAt: string }> {
    this.#require(session);
    const viewer = this.#viewer(session);
    const registration = await this.#ledger.getRegistration(resourceId, viewer).catch(() => null);
    if (!registration || registration.publisherId !== session.publisher.id) throw new PublishingError("FORBIDDEN", "only the registrant can request an ownership challenge");
    const view = await this.#ledger.describe(registration.resourceId, viewer);
    let wanted: string;
    try {
      wanted = new URL(origin).origin;
    } catch {
      throw new PublishingError("INVALID_INPUT", "origin is not a URL");
    }
    const origins = new Set(view.identifiers.filter((i) => ORIGIN_SCHEMES.has(i.scheme)).map((i) => new URL(i.value.split("#")[0]!).origin));
    if (!origins.has(wanted)) throw new PublishingError("INVALID_INPUT", "the origin is not one of the resource's identifiers", { origins: [...origins] });
    const token = randomBytes(24).toString("base64url");
    const now = this.#now();
    const challengeId = `chl_${digest(registration.resourceId, session.publisher.id, wanted, token)}`;
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
    await this.#ledger.db.collection(CHALLENGES).insert(
      { id: challengeId, resourceId: registration.resourceId, publisherId: session.publisher.id, origin: wanted, tokenDigest: digest(token), createdAt: now.toISOString(), expiresAt, status: "pending" },
      challengeId,
      { requireAbsent: true },
    );
    return { challengeId, url: `${wanted}${CHALLENGE_PATH}`, token, expiresAt };
  }

  /**
   * Start an ownership challenge for an origin, before anything is registered there. Registering
   * a resource at an origin needs a current proof (the ledger's identity boundary), so this is
   * the first step for a library publisher; `requestOwnershipChallenge` remains for resources
   * already registered.
   */
  async requestOriginChallenge(session: PublisherSession, origin: string): Promise<{ challengeId: string; url: string; token: string; expiresAt: string }> {
    this.#require(session);
    let wanted: string;
    try {
      const u = new URL(origin);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
      wanted = u.origin;
    } catch {
      throw new PublishingError("INVALID_INPUT", "origin must be an http(s) URL");
    }
    const token = randomBytes(24).toString("base64url");
    const now = this.#now();
    const challengeId = `chl_${digest(session.publisher.id, wanted, token)}`;
    const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
    await this.#ledger.db.collection(CHALLENGES).insert({ id: challengeId, publisherId: session.publisher.id, origin: wanted, tokenDigest: digest(token), createdAt: now.toISOString(), expiresAt, status: "pending" }, challengeId, { requireAbsent: true });
    return { challengeId, url: `${wanted}${CHALLENGE_PATH}`, token, expiresAt };
  }

  /**
   * Check a challenge. The well-known file is retrieved through the Retriever (destination
   * policy, no redirects off-origin, size limits). Success records an ownership verification
   * whose target is the publisher; failure records a failed verification. Either way it is
   * evidence, never an automatic consequence of publishing.
   */
  async verifyOwnership(session: PublisherSession, challengeId: string, token: string): Promise<{ outcome: "verified" | "failed"; reason?: string }> {
    this.#require(session);
    const challenge = (await this.#ledger.db.collection(CHALLENGES).get(challengeId)) as {
      resourceId?: string;
      publisherId: string;
      origin: string;
      tokenDigest: string;
      expiresAt: string;
      status: string;
    } | null;
    if (!challenge || challenge.publisherId !== session.publisher.id) throw new PublishingError("NOT_FOUND", "challenge not found");
    if (challenge.status !== "pending") throw new PublishingError("INVALID_INPUT", `challenge is ${challenge.status}`);
    if (digest(token) !== challenge.tokenDigest) throw new PublishingError("INVALID_INPUT", "token does not match the challenge");
    const now = this.#now();
    if (now.toISOString() > challenge.expiresAt) throw new PublishingError("CHALLENGE_FAILED", "challenge expired");

    const url = `${challenge.origin}${CHALLENGE_PATH}`;
    const r = await this.#retriever.retrieve({ url, network: "web", accept: ["text/plain"], limits: { maxBytes: 4096, sameOriginRedirects: true } });
    const expected = `appport-search-verification=${token}`;
    const lines = r.ok ? Buffer.from(r.body).toString("utf8").split(/\r?\n/).map((l) => l.trim()) : [];
    const verified = r.ok && lines.includes(expected);
    const reason = verified ? undefined : r.ok ? "token not found in the file" : `${r.category}: ${r.message}`;
    const checkedAt = now.toISOString();
    await this.#ledger.recordOriginProof({
      publisherId: session.publisher.id,
      origin: challenge.origin,
      status: verified ? "verified" : "failed",
      method: "http-well-known-token",
      checkedAt,
      ...(verified ? { expiresAt: new Date(now.getTime() + OWNERSHIP_TTL_MS).toISOString() } : {}),
      recordedBy: "ownership-challenge",
      evidence: { url, challengeId, ok: r.ok },
      ...(reason ? { reason } : {}),
    });
    if (challenge.resourceId) await this.#ledger.recordVerification(
      {
        resourceId: challenge.resourceId,
        dimension: "ownership",
        target: `publisher:${session.publisher.id}`,
        outcome: verified ? "verified" : "failed",
        method: "http-well-known-token",
        verifier: { kind: "protocol-probe", id: "appport-search", adapter: "ownership-challenge", adapterVersion: ADAPTER.version, originalId: url },
        checkedAt: now.toISOString(),
        ...(verified ? { expiresAt: new Date(now.getTime() + OWNERSHIP_TTL_MS).toISOString() } : {}),
        evidence: {
          kind: "http-retrieval",
          data: { url, ok: r.ok, ...(r.ok ? { status: r.status, contentHash: r.contentHash } : { category: r.category, ...(r.status ? { status: r.status } : {}) }), remoteAddress: r.remoteAddress, challengeId },
        },
      },
      this.#viewer(session),
      { idempotencyKey: `${challengeId}:${now.toISOString()}` },
    );
    if (verified) await this.#ledger.db.collection(CHALLENGES).update(challengeId, { status: "verified" });
    return { outcome: verified ? "verified" : "failed", ...(reason ? { reason } : {}) };
  }
}
