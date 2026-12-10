import { defineServicesExtension, type createServices } from "@appport/services";
import { visibilityOfScope } from "@appport/search-core";

type Services = ReturnType<typeof createServices>;
type Db = Services["db"];
type VerifiedPrincipal = NonNullable<ReturnType<Services["identify"]>>;
type ServiceAuthorizer = NonNullable<Parameters<typeof createServices>[0]>["authorizer"] & object;
type AuthorizationRequest = Parameters<ServiceAuthorizer["authorize"]>[0];
type AuthorizationDecision = Awaited<ReturnType<ServiceAuthorizer["authorize"]>>;

/**
 * Who may do what.
 *
 * Authentication: AppPort Services API keys (random secrets, stored only as hashes,
 * shown once). Authorization: every Search operation is a Services capability
 * declared by the "search" extension and passes through `services.authorize`, which
 * asks the configured authorizer (AuthBoundry in a managed deployment). A standalone
 * instance uses the local policy below: an explicit grant per key, read on every
 * decision so a revocation applies immediately in every process.
 *
 * Services cannot carry extension capabilities in a key's own `restrictions` (they are
 * validated against the built-in service manifest), so the grant is Search's record.
 */

export const APPLICATION_ID = "dev.appport.search";
export const OPERATOR_ID = "operator:cli";
export const PERMISSIONS = ["search.read", "search.web", "search.ingest", "search.browse", "search.admin", "search.publish", "search.federate"] as const;
export type Permission = (typeof PERMISSIONS)[number];
/** Keys used from web pages may only read. */
/** A browser key is visible in page source: it may search (index, and the web when granted), nothing else. */
export const BROWSER_KEY_PERMISSIONS: readonly Permission[] = ["search.read", "search.web"];
/** A publisher key acts for one publisher: it may read the catalog and manage that publisher's publications, nothing else. */
export const PUBLISHER_KEY_PERMISSIONS: readonly Permission[] = ["search.read", "search.publish"];
/**
 * A federation key is issued to another Search installation (a peer): it may read this
 * installation's public federation feed and nothing else. It cannot search, publish or ingest.
 */
export const FEDERATION_KEY_PERMISSIONS: readonly Permission[] = ["search.federate"];

export const searchExtension = defineServicesExtension({
  id: "search",
  capabilities: [
    { name: "search.read", operation: "query", effect: "observation", resource: "searchindex" },
    // Web search spends the operator's provider quota and money: consequential, granted explicitly.
    { name: "search.web", operation: "web", effect: "consequential", resource: "searchindex" },
    { name: "search.ingest", operation: "ingest", effect: "consequential", resource: "searchindex" },
    { name: "search.browse", operation: "browse", effect: "consequential", resource: "searchindex" },
    { name: "search.admin", operation: "admin", effect: "consequential", resource: "searchindex" },
    // Managing one publisher's publications. The grant names the publisher; the decision checks it.
    { name: "search.publish", operation: "publish", effect: "consequential", resource: "searchindex" },
    // Reading the public federation feed (another installation pulling discovery records).
    { name: "search.federate", operation: "federate", effect: "observation", resource: "searchindex" },
  ],
});

const GRANTS = "search_grants";
const POLICY_VERSION = "search-local-1";

export interface Grant {
  /** The Services API key id (credential id). */
  id: string;
  name: string;
  keyPrefix: string;
  /** Who the key was issued to: free text the operator supplies, e.g. "web-frontend" or a team. */
  owner: string;
  tenant: string;
  permissions: Permission[];
  /** Visibility scopes the key may read and write: "public", "org:<id>". */
  scopes: string[];
  /** Browser origins allowed to use the key. Empty: not usable from a browser. */
  origins: string[];
  requestsPerMinute: number;
  /** A publisher key: the one publisher it acts for (search.publish is decided against it). */
  publisherId?: string;
  createdAt: string;
  revokedAt?: string;
  replacedBy?: string;
  replaces?: string;
}

export class AuthorityError extends Error {
  constructor(
    readonly code: "INVALID_ARGUMENT" | "NOT_FOUND",
    message: string,
  ) {
    super(message);
  }
}

function strip<T>(r: unknown): T {
  const { __version: _v, __versionToken: _t, ...rest } = r as Record<string, unknown>;
  return rest as T;
}

/** The local policy decision point. Swap for an AuthBoundry client in a managed deployment. */
export function localPolicyAuthorizer(db: Db, options: { now?: () => Date } = {}): ServiceAuthorizer {
  const now = options.now ?? (() => new Date());
  let seq = 0;
  return {
    async authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
      const decide = (allowed: boolean, reason: string): AuthorizationDecision => ({
        decision_id: `local_${now().getTime().toString(36)}_${(seq++).toString(36)}`,
        allowed,
        capability: request.capability,
        tenant_id: request.tenant_id,
        application_id: request.application_id,
        subject: request.subject,
        resource: request.resource,
        reason,
        policy_version: POLICY_VERSION,
        evaluated_at: now().getTime(),
      });
      // The operator is the host itself (whoever controls the data directory or the process).
      if (request.subject.id === OPERATOR_ID && (request.context.verified_by === "host" || request.context.verified_by === "job")) return decide(true, "operator");
      const credential = request.context.credential_id;
      if (!credential || request.context.verified_by !== "api_key") return decide(false, "no_grant");
      const grant = (await db.collection(GRANTS).get(credential)) as Grant | null;
      if (!grant) return decide(false, "no_grant");
      if (grant.revokedAt) return decide(false, "revoked");
      if (grant.tenant !== request.tenant_id) return decide(false, "tenant_mismatch");
      if (!(grant.permissions as string[]).includes(request.capability)) return decide(false, "no_grant");
      // The resource names the scope acted on; it must be one the key holds.
      const scope = request.resource.attributes?.["scope"];
      if (scope !== undefined && !scope.split(",").every((s) => grant.scopes.includes(s))) return decide(false, "scope_not_granted");
      // A publishing decision is about one publisher: the key must have been issued for it.
      if (request.capability === "search.publish") {
        const publisher = request.resource.attributes?.["publisher"];
        if (!grant.publisherId || publisher !== grant.publisherId) return decide(false, "publisher_mismatch");
      }
      return decide(true, "grant");
    },
  };
}

export interface CreateKeyInput {
  name: string;
  owner: string;
  permissions: Permission[];
  scopes?: string[];
  origins?: string[];
  requestsPerMinute?: number;
  publisherId?: string;
}

export interface KeyView extends Grant {
  status: "active" | "expired" | "revoked";
  lastUsedAt?: string;
}

/** API keys and their grants. Every key operation is performed as the operator and authorized. */
export class KeyManager {
  readonly #services: Services;
  readonly #db: Db;
  readonly #tenant: string;
  readonly #defaultRate: number;
  readonly #now: () => Date;

  constructor(options: { services: Services; tenant: string; defaultRequestsPerMinute: number; now?: () => Date }) {
    this.#services = options.services;
    this.#db = options.services.db;
    this.#tenant = options.tenant;
    this.#defaultRate = options.defaultRequestsPerMinute;
    this.#now = options.now ?? (() => new Date());
  }

  get operator(): VerifiedPrincipal {
    const p = this.#services.identify({ principalId: OPERATOR_ID, principalType: "operator", tenantId: this.#tenant });
    if (!p) throw new Error("the operator identity could not be established");
    return p;
  }

  #validate(input: CreateKeyInput): Required<Omit<CreateKeyInput, "publisherId">> & { publisherId?: string } {
    const name = String(input.name ?? "").trim();
    if (!name || name.length > 100) throw new AuthorityError("INVALID_ARGUMENT", "name is required (at most 100 characters)");
    const owner = String(input.owner ?? "").trim();
    if (!owner || owner.length > 200) throw new AuthorityError("INVALID_ARGUMENT", "owner is required (at most 200 characters)");
    const permissions = [...new Set(input.permissions)];
    if (!permissions.length || permissions.some((p) => !PERMISSIONS.includes(p))) throw new AuthorityError("INVALID_ARGUMENT", `permissions must be some of ${PERMISSIONS.join(", ")}`);
    const scopes = [...new Set(input.scopes ?? ["public"])];
    for (const s of scopes) {
      try {
        visibilityOfScope(s);
      } catch {
        throw new AuthorityError("INVALID_ARGUMENT", `invalid scope "${s}": use "public" or "org:<id>"`);
      }
    }
    const origins = [...new Set(input.origins ?? [])].map((o) => {
      let u: URL;
      try {
        u = new URL(o);
      } catch {
        throw new AuthorityError("INVALID_ARGUMENT", `invalid origin "${o}"`);
      }
      if ((u.protocol !== "https:" && u.protocol !== "http:") || u.origin !== o.replace(/\/+$/, "")) throw new AuthorityError("INVALID_ARGUMENT", `origin must be scheme://host[:port], got "${o}"`);
      return u.origin;
    });
    if (origins.length && permissions.some((p) => !BROWSER_KEY_PERMISSIONS.includes(p))) {
      throw new AuthorityError("INVALID_ARGUMENT", "a key usable from browsers (with origins) may only have search.read and search.web");
    }
    if (permissions.includes("search.federate")) {
      if (permissions.length !== 1) throw new AuthorityError("INVALID_ARGUMENT", "a federation key may only have search.federate");
      if (origins.length) throw new AuthorityError("INVALID_ARGUMENT", "a federation key cannot be used from a browser");
      if (scopes.length !== 1 || scopes[0] !== "public") throw new AuthorityError("INVALID_ARGUMENT", "a federation key reads the public scope only");
    }
    if (permissions.includes("search.publish") && !input.publisherId) throw new AuthorityError("INVALID_ARGUMENT", "search.publish is granted only on a publisher key (give publisherId)");
    if (input.publisherId !== undefined) {
      if (typeof input.publisherId !== "string" || !/^pub_[A-Za-z0-9_-]{1,80}$/.test(input.publisherId)) throw new AuthorityError("INVALID_ARGUMENT", "invalid publisherId");
      if (permissions.some((p) => !PUBLISHER_KEY_PERMISSIONS.includes(p))) throw new AuthorityError("INVALID_ARGUMENT", "a publisher key may only have search.read and search.publish");
      if (origins.length) throw new AuthorityError("INVALID_ARGUMENT", "a publisher key cannot be used from a browser");
    }
    const rate = input.requestsPerMinute ?? this.#defaultRate;
    if (!Number.isInteger(rate) || rate < 1 || rate > 100_000) throw new AuthorityError("INVALID_ARGUMENT", "requestsPerMinute must be an integer from 1 to 100000");
    return { name, owner, permissions, scopes, origins, requestsPerMinute: rate, ...(input.publisherId ? { publisherId: input.publisherId } : {}) };
  }

  /** Create a key. The secret is returned once and never stored. */
  async create(input: CreateKeyInput): Promise<{ secret: string; grant: Grant }> {
    const v = this.#validate(input);
    const key = await this.#services.apiKeys.createApiKey({ name: v.name }, this.operator);
    const grant: Grant = { id: key.id, name: v.name, keyPrefix: key.prefix, owner: v.owner, tenant: this.#tenant, permissions: v.permissions, scopes: v.scopes, origins: v.origins, requestsPerMinute: v.requestsPerMinute, ...(v.publisherId ? { publisherId: v.publisherId } : {}), createdAt: this.#now().toISOString() };
    await this.#db.collection(GRANTS).insert(grant as never, key.id, { requireAbsent: true });
    return { secret: key.secret, grant };
  }

  async grant(id: string): Promise<Grant | null> {
    const g = await this.#db.collection(GRANTS).get(id);
    return g ? strip<Grant>(g) : null;
  }

  async list(): Promise<KeyView[]> {
    const keys = await this.#services.apiKeys.listApiKeys(this.#tenant);
    const out: KeyView[] = [];
    for (const k of keys) {
      const g = await this.grant(k.id);
      if (!g) continue; // Not a Search key.
      out.push({ ...g, status: g.revokedAt ? "revoked" : k.status, ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}) });
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async revoke(id: string): Promise<KeyView> {
    const g = await this.grant(id);
    if (!g) throw new AuthorityError("NOT_FOUND", `no Search key ${id}`);
    await this.#services.apiKeys.revokeApiKey({ id }, this.operator);
    if (!g.revokedAt) await this.#db.collection(GRANTS).update(id, { revokedAt: this.#now().toISOString() } as never);
    return (await this.list()).find((k) => k.id === id) ?? { ...g, status: "revoked", revokedAt: this.#now().toISOString() };
  }

  /**
   * Replace a key: a new secret and credential id with the same grant; the old key stops
   * working at once. If the process dies between the two steps the new key has no grant
   * and is refused (fail closed); run rotate or create again.
   */
  async rotate(id: string): Promise<{ secret: string; grant: Grant; replaced: string }> {
    const g = await this.grant(id);
    if (!g) throw new AuthorityError("NOT_FOUND", `no Search key ${id}`);
    if (g.revokedAt) throw new AuthorityError("INVALID_ARGUMENT", "a revoked key cannot be rotated; create a new one");
    const rotated = await this.#services.apiKeys.rotateApiKey({ id, overlapSeconds: 0 }, this.operator);
    if (!rotated) throw new AuthorityError("NOT_FOUND", `no API key ${id}`);
    const at = this.#now().toISOString();
    const grant: Grant = { ...g, id: rotated.id, keyPrefix: rotated.prefix, createdAt: at, replaces: id };
    delete grant.revokedAt;
    delete grant.replacedBy;
    await this.#db.collection(GRANTS).insert(grant as never, rotated.id, { requireAbsent: true });
    await this.#db.collection(GRANTS).update(id, { revokedAt: at, replacedBy: rotated.id } as never);
    return { secret: rotated.secret, grant, replaced: id };
  }

  /** The principal and grant behind a secret, or null. Never throws for a bad secret. */
  async authenticate(secret: string): Promise<{ principal: VerifiedPrincipal; grant: Grant } | null> {
    if (typeof secret !== "string" || secret.length < 10 || secret.length > 300) return null;
    const principal = (await this.#services.apiKeys.authenticateApiKey(secret).catch(() => null)) as VerifiedPrincipal | null;
    if (!principal?.credentialId) return null;
    const grant = await this.grant(principal.credentialId);
    if (!grant || grant.revokedAt) return null;
    return { principal, grant };
  }
}
