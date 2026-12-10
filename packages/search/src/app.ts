import { readFileSync } from "node:fs";
import { combineAuthorizers, permissionAuthorizer } from "@appport/authorization";
import { createApplication, defineCapability } from "@appport/core";
import { AppPortError, errors, type JsonValue, type Principal, type Session } from "@appport/protocol";
import { fromJSONSchema } from "@appport/schema";
import type { BrowserRuntime, InspectResult, PageCapture } from "@appport/search-browser";
import { LedgerError, visibilityOfScope, type ResourceLedger } from "@appport/search-core";
import { RANKING_BOUNDS, RANKING_SIGNALS, SearchError, viewerOf, type SearchApi } from "@appport/search-index";
import { DOCUMENT_ADAPTERS, FederationError, PublishingError, VerificationError, publishScopes, publisherSession, summarizeRun, type DiscoveryService, type FederationFeed, type FederationService, type PublicationService, type Seed, type VerificationService } from "@appport/search-ingest";
import type { createServices } from "@appport/services";
import { APPLICATION_ID, AuthorityError, FEDERATION_KEY_PERMISSIONS, OPERATOR_ID, PUBLISHER_KEY_PERMISSIONS, type Grant, type KeyManager, type Permission } from "./authority.js";
import type { SearchConfig } from "./config.js";
import type { RateLimiter, UsageRecorder } from "./limits.js";
import type { SearchProvider } from "./providers.js";
import type { ProviderGateway } from "@appport/search-web";
import type { Retriever } from "@appport/search-retrieval";
import { retrievePage } from "./retrieve.js";
import { runQuery, WEB_TYPE } from "./web.js";
import type { WebStatus } from "./runtime.js";

type Services = ReturnType<typeof createServices>;
type VerifiedPrincipal = NonNullable<ReturnType<Services["identify"]>>;

/** The installed package's version: read from its package.json, so it cannot drift from what npm published. */
export const VERSION: string = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const RUN_OWNERS = "search_run_owners";

/**
 * The AppPort application. Each Search operation is one capability; REST routes are a
 * thin mapping onto the same capabilities, so both surfaces share one authorization path:
 *
 *   API key -> Services principal -> session permissions (AppPort) -> rate limit
 *   -> services.authorize(permission, scope) (the policy decision point) -> handler
 *
 * Discovery is not authorization and authorization is not execution: these capabilities
 * describe and retrieve; none of them invokes a discovered endpoint.
 */

export interface Authenticated {
  principal: VerifiedPrincipal;
  grant: Grant;
}

/** Verified principals for live sessions, by session id. Bounded and short-lived. */
export class SessionPrincipals {
  readonly #map = new Map<string, { auth: Authenticated; expires: number }>();
  set(sessionId: string, auth: Authenticated): void {
    const now = Date.now();
    if (this.#map.size > 10_000) for (const [k, v] of this.#map) if (v.expires < now || this.#map.size > 10_000) this.#map.delete(k);
    this.#map.set(sessionId, { auth, expires: now + 5 * 60_000 });
  }
  get(sessionId: string | undefined): Authenticated | null {
    if (!sessionId) return null;
    const e = this.#map.get(sessionId);
    if (!e || e.expires < Date.now()) return null;
    return e.auth;
  }
}

export interface AppDeps {
  config: SearchConfig;
  api: SearchApi;
  discovery: DiscoveryService;
  ledger: ResourceLedger;
  publications: PublicationService;
  verification: VerificationService;
  /** Federation: this installation's export feed and its configured peers. */
  feed?: FederationFeed;
  federation?: FederationService;
  keys: KeyManager;
  services: Services;
  browser?: BrowserRuntime | undefined;
  usage: UsageRecorder;
  limiter: RateLimiter;
  providers: ReadonlyMap<string, SearchProvider>;
  principals: SessionPrincipals;
  /** General web search, when configured. */
  web?: ProviderGateway | undefined;
  webStatus?: WebStatus;
  retriever?: Retriever;
  requestRebuild: () => Promise<{ accepted: boolean; state: string }>;
  workerStatus: () => Promise<unknown>;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) =>
  fromJSONSchema({ type: "object", additionalProperties: false, properties, ...(required.length ? { required } : {}) } as never);
const anyObject = fromJSONSchema({ type: "object" } as never);
const strings = (max = 20) => ({ type: "array", items: { type: "string", maxLength: 200 }, maxItems: max });
const FILTERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    protocols: strings(),
    networks: strings(),
    status: strings(),
    labels: strings(),
    sourceKinds: strings(),
    availability: strings(),
    publisherClaimed: { type: "boolean" },
    requiresAuth: { type: "boolean" },
    effects: strings(),
    accepts: strings(),
    returns: strings(),
    capabilityKinds: strings(),
    providers: strings(),
    inputFields: strings(),
    outputFields: strings(),
    observedSince: { type: "string", maxLength: 40 },
    // "local" (recorded here) or "federated" (imported from a peer); and imports from given peers.
    origin: { type: "array", items: { type: "string", enum: ["local", "federated"] }, maxItems: 2 },
    peers: strings(),
  },
};

function toAppPortError(e: unknown): AppPortError {
  if (AppPortError.is(e)) return e;
  if (e instanceof PublishingError) {
    const details = e.details as JsonValue;
    if (e.details["conflict"]) return new AppPortError("CONFLICT", e.message, { details, retryable: true });
    if (e.details["rateLimited"]) return new AppPortError("RATE_LIMITED", e.message, { details, retryable: true });
    switch (e.code) {
      case "INVALID_INPUT":
        return errors.invalidInput(e.message, details);
      case "NOT_FOUND":
        return errors.notFound(e.message);
      case "FORBIDDEN":
        return errors.forbidden(e.message, details);
      case "CHALLENGE_FAILED":
        return new AppPortError("search.CHALLENGE_FAILED", e.message, { details });
      case "UNAUTHENTICATED":
        return errors.unauthorized(e.message);
    }
  }
  if (e instanceof FederationError) {
    const details = (e.details ?? {}) as JsonValue;
    switch (e.code) {
      case "NOT_FOUND":
        return errors.notFound(e.message);
      case "FORBIDDEN":
        return errors.forbidden(e.message);
      case "CONFLICT":
        return new AppPortError("CONFLICT", e.message, { details });
      case "federation.CURSOR_EXPIRED":
      case "federation.INVALID_CURSOR":
      case "federation.SIGNING_KEY_MISSING":
      case "federation.KEY_MISMATCH":
      case "federation.KEY_CUSTODY_FOREIGN":
      case "federation.KEY_CUSTODY_UNAVAILABLE":
        return new AppPortError(e.code, e.message, { details });
      default:
        return errors.invalidInput(e.message, details);
    }
  }
  if (e instanceof VerificationError) {
    const details = e.details as JsonValue;
    if (e.code === "NOT_FOUND") return errors.notFound(e.message);
    if (e.code === "FORBIDDEN") return errors.forbidden(e.message);
    if (e.code === "RATE_LIMITED") return new AppPortError("RATE_LIMITED", e.message, { details, retryable: true });
    return errors.invalidInput(e.message, details);
  }
  if (e instanceof LedgerError) {
    if (e.code === "NOT_FOUND") return errors.notFound(e.message);
    if (e.code === "FORBIDDEN") return errors.forbidden(e.message);
    if (e.code === "INVALID_INPUT") return errors.invalidInput(e.message);
    if (e.code === "CONFLICT") return new AppPortError("CONFLICT", e.message);
  }
  if (e instanceof AuthorityError) return e.code === "NOT_FOUND" ? errors.notFound(e.message) : errors.invalidInput(e.message);
  if (e instanceof SearchError) {
    const details = e.details as JsonValue;
    switch (e.code) {
      case "INVALID_ARGUMENT":
        return errors.invalidInput(e.message, details);
      case "NOT_FOUND":
        return errors.notFound(e.message);
      case "FORBIDDEN":
        return errors.forbidden(e.message);
      case "CURSOR_STALE":
        return new AppPortError("search.CURSOR_STALE", e.message, { details });
      case "UNAVAILABLE":
        return new AppPortError("search.UNAVAILABLE", e.message, { details, retryable: true });
      case "RATE_LIMITED":
        return new AppPortError("RATE_LIMITED", e.message, { details, retryable: true });
      default:
        return new AppPortError("INTERNAL_ERROR", "internal error");
    }
  }
  return new AppPortError("INTERNAL_ERROR", "internal error", { internal: e });
}

/** Extension error codes and their HTTP statuses, for both REST and the AppPort HTTP binding. */
export const ERROR_STATUS: Readonly<Record<string, number>> = { "federation.SIGNING_KEY_MISSING": 503, "federation.KEY_MISMATCH": 503, "federation.KEY_CUSTODY_FOREIGN": 503, "federation.KEY_CUSTODY_UNAVAILABLE": 503, "federation.CURSOR_EXPIRED": 410, "federation.INVALID_CURSOR": 400, "search.CURSOR_STALE": 409, "search.UNAVAILABLE": 503, "search.BUDGET_EXHAUSTED": 429, "search.CHALLENGE_FAILED": 422 };

function pageView(p: PageCapture, includeHtml: boolean) {
  const { renderedHtml, screenshot, ...rest } = p;
  return {
    ...rest,
    ...(includeHtml ? { renderedHtml } : {}),
    ...(screenshot ? { screenshot: { mediaType: screenshot.mediaType, bytes: screenshot.bytes, hash: screenshot.hash, base64: Buffer.from(screenshot.data).toString("base64") } } : {}),
  };
}

export function createSearchApplication(deps: AppDeps) {
  const { api, discovery, services, usage, limiter, principals, config } = deps;

  /** Wrap a handler with authentication, rate limiting, the policy decision and usage recording. */
  const op =
    <I extends Record<string, unknown>>(name: string, permission: Permission, fn: (input: I, auth: Authenticated, ctx: { signal?: AbortSignal }) => Promise<{ output: unknown; units?: Record<string, number>; scopes?: string[] }>) =>
    async (input: I, ctx: { session?: Session; signal?: AbortSignal }) => {
      const auth = principals.get(ctx.session?.id);
      if (!auth) throw errors.unauthorized("an API key is required");
      const { grant, principal } = auth;
      const started = Date.now();
      const record = (outcome: "ok" | "error" | "denied" | "rate-limited", units: Record<string, number> = {}, errorCode?: string) =>
        usage
          .record({ credentialId: grant.id, owner: grant.owner, tenant: grant.tenant, capability: name, outcome, units, durationMs: Date.now() - started, ...(errorCode ? { errorCode } : {}) })
          .catch((e) => deps.log("usage.record-failed", { message: (e as Error).message }));
      const wait = limiter.take(grant.id, grant.requestsPerMinute);
      if (wait) {
        await record("rate-limited");
        throw new AppPortError("RATE_LIMITED", "rate limit exceeded for this key", { retryable: true, details: { retryAfterMs: wait } });
      }
      try {
        // The policy decision point, through AppPort Services (AuthBoundry in a managed deployment).
        // A publishing decision also names the publisher the key acts for (checked by the policy point).
        await services.authorize(permission, principal, { type: "searchindex", id: name, attributes: { scope: grant.scopes.join(","), ...(permission === "search.publish" ? { publisher: grant.publisherId ?? "" } : {}) } });
      } catch (e) {
        await record("denied", {}, (e as { code?: string }).code ?? "DENIED");
        throw errors.forbidden(`not permitted: ${permission}`);
      }
      try {
        const { output, units } = await fn(input, auth, { ...(ctx.signal ? { signal: ctx.signal } : {}) });
        await record("ok", units);
        return output;
      } catch (e) {
        const err = toAppPortError(e);
        await record("error", {}, err.code);
        if (err.code === "INTERNAL_ERROR") deps.log("capability.error", { capability: name, message: (e as Error)?.message?.slice(0, 300) });
        throw err;
      }
    };

  /** The scope a write targets: one the key holds, "public" by default. */
  const targetScope = (grant: Grant, requested: unknown): string => {
    const scope = requested === undefined ? (grant.scopes.includes("public") ? "public" : grant.scopes[0]!) : String(requested);
    if (!grant.scopes.includes(scope)) throw new SearchError("FORBIDDEN", `this key cannot write to scope "${scope}"`);
    return scope;
  };

  const capabilities = [
    defineCapability({
      name: "search.query",
      version: 1,
      description:
        'Search. sources: ["index"] (default) searches what this instance has recorded, with evidence; ["web"] asks the configured general web search provider (needs search.web) and returns transient, unverified provider results; ["index","web"] merges one page of each. types ["webpage"] alone selects the web source. Responses state which source each result came from and how each source fared.',
      effect: "observation",
      authorization: ["search.read"],
      input: obj({
        q: { type: "string", maxLength: 512 },
        types: strings(),
        filters: FILTERS,
        limit: { type: "integer", minimum: 1, maximum: 50 },
        cursor: { type: "string", maxLength: 2000 },
        sources: { type: "array", items: { type: "string", enum: ["index", "web"] }, minItems: 1, maxItems: 2 },
        web: {
          type: "object",
          additionalProperties: false,
          properties: {
            country: { type: "string", pattern: "^[A-Za-z]{2}$" },
            language: { type: "string", pattern: "^[A-Za-z]{2}$" },
            includeDomains: { type: "array", items: { type: "string", maxLength: 253, pattern: "^[A-Za-z0-9.-]+$" }, maxItems: 5 },
            excludeDomains: { type: "array", items: { type: "string", maxLength: 253, pattern: "^[A-Za-z0-9.-]+$" }, maxItems: 20 },
            freshness: { type: "string", enum: ["day", "week", "month", "year"] },
            safeSearch: { type: "string", enum: ["off", "moderate", "strict"] },
          },
        },
      }),
      output: anyObject,
      handler: op("search.query", "search.read", async (input, { grant, principal }, { signal }) =>
        runQuery(
          {
            api,
            web: deps.web,
            webUnavailableReason: deps.webStatus?.reason,
            usage,
            webQueriesPerHour: config.limits.webQueriesPerHour,
            authorizeWeb: () => services.authorize("search.web", principal, { type: "searchindex", id: "search.query.web", attributes: { scope: grant.scopes.join(",") } }).then(() => undefined),
            log: deps.log,
          },
          grant,
          input as never,
          signal,
        ),
      ),
    } as never),
    defineCapability({
      name: "search.discover",
      version: 1,
      description:
        "Find capabilities and resources for a stated need, across AppPort, A2A, MCP and OpenAPI. The intent is read deterministically (no model). Each result keeps its native protocol, version and id, explains its match field by field and states its evidence and staleness. Filters include protocols, capabilityKinds, requiresAuth, effects, accepts, returns, providers, inputFields, outputFields and observedSince.",
      effect: "observation",
      authorization: ["search.read"],
      input: obj({ intent: { type: "string", minLength: 1, maxLength: 512 }, types: strings(), filters: FILTERS, limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "string", maxLength: 2000 } }, ["intent"]),
      output: anyObject,
      handler: op("search.discover", "search.read", async (input, { grant }) => {
        const r = await api.discover(grant.scopes, input as never);
        return { output: r, units: { results: r.results.length } };
      }),
    } as never),
    defineCapability({
      name: "search.get",
      version: 1,
      description: "One resource with every current claim and its evidence in layers: indexed, retrieved, observed, claimed, publisher-claimed, verified.",
      effect: "observation",
      authorization: ["search.read"],
      input: obj({ id: { type: "string", minLength: 1, maxLength: 200 } }, ["id"]),
      output: anyObject,
      handler: op("search.get", "search.read", async (input, { grant }) => ({ output: await api.get(grant.scopes, input as never), units: { results: 1 } })),
    } as never),
    defineCapability({
      name: "search.capability",
      version: 1,
      description:
        "One capability, normalized: what it does (publisher text), who exposes it, its native identity (protocol, version, id, document), its stated contract with the source of each fact, conflicts between sources and contract history, requirements, what was and was not checked, what is unknown or stale, its lifecycle history (asOf for a past state) and its native integration path (AppPort, A2A, MCP or OpenAPI). Read-only: Search never contacts or invokes the capability and grants no authority.",
      effect: "observation",
      authorization: ["search.read"],
      input: obj({ id: { type: "string", minLength: 1, maxLength: 200 }, asOf: { type: "string", maxLength: 40 } }, ["id"]),
      output: anyObject,
      handler: op("search.capability", "search.read", async (input, { grant }) => ({ output: await api.capability(grant.scopes, input as never), units: { results: 1 } })),
    } as never),
    defineCapability({
      name: "search.related",
      version: 1,
      description: "Resources related to one resource (implements, exposes, describes, ...), limited to what the caller may see.",
      effect: "observation",
      authorization: ["search.read"],
      input: obj(
        { id: { type: "string", minLength: 1, maxLength: 200 }, relationship: { type: "string", maxLength: 50 }, direction: { type: "string", enum: ["outgoing", "incoming", "both"] }, limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "string", maxLength: 200 } },
        ["id"],
      ),
      output: anyObject,
      handler: op("search.related", "search.read", async (input, { grant }) => {
        const r = await api.related(grant.scopes, input as never);
        return { output: r, units: { results: r.related.length } };
      }),
    } as never),
    defineCapability({
      name: "search.ingest",
      version: 1,
      description: "Start a bounded discovery run: probe origins, retrieve named documents, or ask a configured provider. Runs in the worker; results reach search after indexing.",
      effect: "consequential",
      authorization: ["search.ingest"],
      input: obj({
        seeds: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["kind", "url"],
            properties: { kind: { type: "string", enum: ["origin", "document", "mcp-registry"] }, url: { type: "string", maxLength: 2000 }, adapter: { type: "string", maxLength: 50 } },
          },
        },
        provider: { type: "object", additionalProperties: false, required: ["id", "query"], properties: { id: { type: "string", maxLength: 50 }, query: { type: "string", minLength: 1, maxLength: 200 } } },
        visibility: { type: "string", maxLength: 200 },
      }),
      output: anyObject,
      handler: op("search.ingest", "search.ingest", async (input: { seeds?: Seed[]; provider?: { id: string; query: string }; visibility?: string }, { grant }) => {
        const scope = targetScope(grant, input.visibility);
        const seeds: Seed[] = [...(input.seeds ?? [])];
        if (input.provider) {
          const provider = deps.providers.get(input.provider.id);
          if (!provider) throw new SearchError("INVALID_ARGUMENT", `unknown provider "${input.provider.id}"`, { available: [...deps.providers.keys()] });
          seeds.push(...provider.seeds(input.provider.query));
        }
        if (!seeds.length) throw new SearchError("INVALID_ARGUMENT", "give seeds or a provider");
        for (const s of seeds) {
          let u: URL;
          try {
            u = new URL(s.url);
          } catch {
            throw new SearchError("INVALID_ARGUMENT", `invalid seed URL "${String(s.url).slice(0, 200)}"`);
          }
          if (u.protocol !== "https:" && u.protocol !== "http:") throw new SearchError("INVALID_ARGUMENT", "seed URLs must be http(s)");
          if (s.kind === "document" && !DOCUMENT_ADAPTERS[(s as { adapter: string }).adapter]) throw new SearchError("INVALID_ARGUMENT", `unknown adapter "${(s as { adapter?: string }).adapter}"`, { available: Object.keys(DOCUMENT_ADAPTERS) });
        }
        const hourAgo = new Date(Date.now() - 3_600_000);
        if ((await usage.count(grant.id, "search.ingest", hourAgo)) >= config.limits.ingestRunsPerHour) {
          throw new AppPortError("search.BUDGET_EXHAUSTED", `ingestion budget exhausted: ${config.limits.ingestRunsPerHour} runs per hour`, { retryable: true });
        }
        const run = await discovery.startRun({ seeds, visibility: visibilityOfScope(scope), policy: { maxRequests: config.limits.ingestMaxRequests } });
        await services.db.collection(RUN_OWNERS).insert({ id: run.id, credentialId: grant.id, owner: grant.owner, scope } as never, run.id, { requireAbsent: true });
        const tasks = await discovery.tasks(run.id);
        return { output: { run: { id: run.id, status: run.status, createdAt: run.createdAt, scope, seeds: run.seeds, budget: run.budget, policy: { maxRequests: run.policy.maxRequests, maxDepth: run.policy.maxDepth } }, tasks: summarizeRun(tasks) }, units: { runs: 1, budgetedRequests: run.policy.maxRequests } };
      }),
    } as never),
    defineCapability({
      name: "search.ingestion.status",
      version: 1,
      description: "Progress and outcomes of a discovery run started with this key: task counts, failures with reasons, and the resources recorded.",
      effect: "observation",
      authorization: ["search.ingest"],
      input: obj({ runId: { type: "string", minLength: 1, maxLength: 100 } }, ["runId"]),
      output: anyObject,
      handler: op("search.ingestion.status", "search.ingest", async (input: { runId: string }, { grant }) => {
        const owner = (await services.db.collection(RUN_OWNERS).get(input.runId)) as { credentialId: string; scope: string } | null;
        // Runs started by another key (or by the operator) are not visible: reported as not found.
        if (!owner || (owner.credentialId !== grant.id && owner.credentialId !== grant.replaces)) throw new SearchError("NOT_FOUND", "run not found");
        const run = await discovery.getRun(input.runId);
        if (!run) throw new SearchError("NOT_FOUND", "run not found");
        const tasks = await discovery.tasks(run.id);
        return {
          output: {
            run: { id: run.id, status: run.status, createdAt: run.createdAt, ...(run.completedAt ? { completedAt: run.completedAt } : {}), scope: owner.scope, budget: run.budget },
            tasks: summarizeRun(tasks),
            details: tasks.slice(0, 100).map((t) => ({ url: t.url, rule: t.rule, status: t.status, attempts: t.attempts, ...(t.outcome?.error ? { error: t.outcome.error } : {}), ...(t.outcome?.resourceIds ? { resourceIds: t.outcome.resourceIds } : {}) })),
            note: "Recorded resources become searchable after the worker indexes them (normally within a few seconds).",
          },
        };
      }),
    } as never),
    defineCapability({
      name: "search.status",
      version: 1,
      description: "Operational status: index generation and rebuild state, worker heartbeat, coverage, and 24-hour usage per key.",
      effect: "observation",
      authorization: ["search.admin"],
      input: obj({}),
      output: anyObject,
      handler: op("search.status", "search.admin", async (_input, { grant }) => {
        const status = await api.status();
        const coverage = await api.query(grant.scopes, { limit: 1 }).then((r) => r.coverage).catch(() => null);
        const web = deps.webStatus ? { ...deps.webStatus, ...(deps.web ? { gateway: deps.web.state(), retention: deps.web.provider.descriptor.retention } : {}) } : { enabled: false };
        return { output: { version: VERSION, index: status, coverage, worker: await deps.workerStatus(), usage24h: await usage.summary(new Date(Date.now() - 86_400_000)), web, browser: deps.browser ? { enabled: true, ...deps.browser.status(), interaction: deps.browser.interactionAllowed } : { enabled: false } } };
      }),
    } as never),
    defineCapability({
      name: "search.retrieve",
      version: 1,
      description:
        "Retrieve one public page over HTTP under Search's retrieval controls (public destinations only, redirects revalidated, size and time bounded, robots.txt respected) and extract its title, description and text. Use it to check what a web result actually says. Evidence of an HTTP retrieval, not of verification. Nothing is stored.",
      effect: "consequential",
      authorization: ["search.browse"],
      input: obj({ url: { type: "string", minLength: 1, maxLength: 2000 } }, ["url"]),
      output: anyObject,
      handler: op("search.retrieve", "search.browse", async (input: { url: string }, { grant }, { signal }) => {
        if (!deps.retriever) throw new SearchError("UNAVAILABLE", "retrieval is not configured");
        if ((await usage.count(grant.id, "search.retrieve", new Date(Date.now() - 3_600_000))) >= config.limits.retrievePerHour) {
          throw new AppPortError("search.BUDGET_EXHAUSTED", `retrieval budget exhausted: ${config.limits.retrievePerHour} per hour`, { retryable: true });
        }
        const out = await retrievePage(input.url, { retriever: deps.retriever, robotsAllows: (u) => discovery.robotsAllows(u) }, signal);
        return { output: out, units: { retrievals: 1, bytes: out.evidence.bytes ?? 0 } };
      }),
    } as never),
    defineCapability({
      name: "search.rebuild",
      version: 1,
      description: "Rebuild the index from the ledger. The current index keeps serving until the new one is complete.",
      effect: "consequential",
      authorization: ["search.admin"],
      input: obj({}),
      output: anyObject,
      handler: op("search.rebuild", "search.admin", async () => ({ output: await deps.requestRebuild() })),
    } as never),
  ];


  // ------------------------------------------------------------------ verification
  //
  // Reads use the caller's scopes like every other read: a private resource and its evidence
  // are invisible outside its scope (not found). A check can be requested by the registered
  // publisher of the resource (publisher key) or by the operator. No caller can write or edit
  // verification evidence: only Search's verifier records it, and only from its own retrievals.
  const verifier = deps.verification;
  const RID = { type: "string", minLength: 1, maxLength: 200 };
  const verificationRead = (name: string, description: string, input: ReturnType<typeof obj>, fn: (input: never, viewer: ReturnType<typeof viewerOf>) => Promise<unknown>) =>
    defineCapability({
      name,
      version: 1,
      description,
      effect: "observation",
      authorization: ["search.read"],
      input,
      output: anyObject,
      handler: op(name, "search.read", async (input, { grant }) => ({ output: await fn(input as never, viewerOf(grant.scopes)), units: { results: 1 } })),
    } as never);
  capabilities.push(
    verificationRead(
      "search.verification.get",
      "Independent verification of a resource (a capability is checked through the resource that exposes it): what Search can and cannot check for its protocol, the latest result of each check (passed, failed, inconclusive, unavailable, unverifiable or expired) with the last pass, its contract fingerprint, and the schedule. Ownership is reported separately. Verification never contacts the capability, invokes anything, or grants authority.",
      obj({ id: RID }, ["id"]),
      (i: { id: string }, viewer) => verifier.status(i.id, viewer),
    ),
    verificationRead(
      "search.verification.history",
      "Every verification record of a resource, newest first: result, method, verifier, start and completion time, expiry, correlation id, failure classification, observed contract and the evidence it rests on (run, task, observations, retained document). Records are never removed.",
      obj({ id: RID, limit: { type: "integer", minimum: 1, maximum: 500 }, dimension: { type: "string", enum: ["ownership", "endpoint", "protocol", "capability", "corroboration"] } }, ["id"]),
      (i: { id: string; limit?: number; dimension?: string }, viewer) => verifier.history(i.id, viewer, { ...(i.limit ? { limit: i.limit } : {}), ...(i.dimension ? { dimension: i.dimension } : {}) }),
    ),
    verificationRead(
      "search.verification.changes",
      "The contracts Search observed for a resource over time (fingerprint, stated version, first and last seen) and each change between them: items added, removed and changed.",
      obj({ id: RID }, ["id"]),
      (i: { id: string }, viewer) => verifier.changes(i.id, viewer),
    ),
    verificationRead(
      "search.verification.availability",
      "Whether Search could reach the resource's description at each check, with the current state. Unavailable is not withdrawn: only the publisher or an operator retires a resource.",
      obj({ id: RID, limit: { type: "integer", minimum: 1, maximum: 500 } }, ["id"]),
      (i: { id: string; limit?: number }, viewer) => verifier.availability(i.id, viewer, i.limit ? { limit: i.limit } : {}),
    ),
    verificationRead(
      "search.verification.relationships",
      "Evidence-backed relationships of a resource: Search's own associations (same-contract: identical contract fingerprint; shares-endpoint: same endpoint URL) with status (current, superseded, disputed), strength, evidence and first/last observed; weak duplicate candidates (shared hostname or name) for review; and relationships documents assert. Nothing is merged.",
      obj({ id: RID }, ["id"]),
      (i: { id: string }, viewer) => verifier.relationships(i.id, viewer),
    ),
    defineCapability({
      name: "search.verification.ranking",
      version: 1,
      description: "How evidence adjusts search scores: every signal, its factor and meaning, and the bounds. Ownership and registration are not signals.",
      effect: "observation",
      authorization: ["search.read"],
      input: obj({}),
      output: anyObject,
      handler: op("search.verification.ranking", "search.read", async () => ({ output: { signals: RANKING_SIGNALS, bounds: RANKING_BOUNDS, formula: "score = relevance (BM25 x share of terms matched) x clamp(product of signal factors)", notSignals: ["ownership verification", "publisher registration", "duplicate candidates", "any model output"], note: "A higher score does not mean a capability is safe, authorized or endorsed." } })),
    } as never),
    defineCapability({
      name: "search.verification.request",
      version: 1,
      description: "Publisher: ask Search to check one of your registered resources now (at most once per 10 minutes per resource). The check is queued and runs within the same budgets as scheduled checks; the result is recorded by Search. A publisher cannot write, edit or remove verification evidence.",
      effect: "consequential",
      authorization: ["search.publish"],
      input: obj({ id: RID, reason: { type: "string", maxLength: 300 } }, ["id"]),
      output: anyObject,
      handler: op("search.verification.request", "search.publish", async (input, { grant }) => {
        const i = input as { id: string; reason?: string };
        if (!grant.publisherId) throw new VerificationError("FORBIDDEN", "this key does not act for a publisher");
        const out = await verifier.request(i.id, viewerOf(grant.scopes), { requestedBy: `publisher:${grant.publisherId}`, publisherId: grant.publisherId, ...(i.reason ? { reason: i.reason } : {}) });
        await deps.publications.audit({ actor: `publisher:${grant.publisherId}`, credentialId: grant.id, publisherId: grant.publisherId, action: "verification.request", resourceId: i.id, outcome: "ok", detail: { queued: out.queued, protocol: out.protocol } });
        return { output: out };
      }),
    } as never),
    defineCapability({
      name: "search.admin.verification.request",
      version: 1,
      description: "Operator: check a resource now, enrolling it for scheduled verification if it is not enrolled. Same budgets and recording as scheduled checks.",
      effect: "consequential",
      authorization: ["search.admin"],
      input: obj({ id: RID, reason: { type: "string", maxLength: 300 } }, ["id"]),
      output: anyObject,
      handler: op("search.admin.verification.request", "search.admin", async (input, { grant }) => {
        const i = input as { id: string; reason?: string };
        return { output: await verifier.request(i.id, viewerOf(grant.scopes), { requestedBy: OPERATOR_ID, ...(i.reason ? { reason: i.reason } : {}) }) };
      }),
    } as never),
  );

  // ------------------------------------------------------------------ publishing
  //
  // A publisher key (search.read + search.publish, issued for one publisher) manages that
  // publisher's publications. Every operation passes the same policy point as the rest of
  // Search; the decision checks the key's publisher. Publishing records claims and evidence;
  // it grants no authority over the published capabilities and changes no ranking.
  const pubs = deps.publications;
  const session = async (grant: Grant) => {
    const s = grant.publisherId ? await publisherSession(deps.ledger, grant.publisherId, grant.id) : null;
    if (!s) throw new PublishingError("FORBIDDEN", "this key does not act for an active publisher");
    return { kind: "publisher" as const, session: s };
  };
  const ID = { type: "string", minLength: 1, maxLength: 100 };
  const REASON = { type: "string", maxLength: 300 };
  const publishCap = (name: string, description: string, input: ReturnType<typeof obj>, fn: (input: never, actor: Awaited<ReturnType<typeof session>>, grant: Grant) => Promise<unknown>, effect: "observation" | "consequential" = "consequential") =>
    defineCapability({
      name,
      version: 1,
      description,
      effect,
      authorization: ["search.publish"],
      input,
      output: anyObject,
      handler: op(name, "search.publish", async (input, { grant }) => ({ output: await fn(input as never, await session(grant), grant) })),
    } as never);
  const adminCap = (name: string, description: string, input: ReturnType<typeof obj>, fn: (input: never) => Promise<unknown>) =>
    defineCapability({ name, version: 1, description, effect: "consequential", authorization: ["search.admin"], input, output: anyObject, handler: op(name, "search.admin", async (input) => ({ output: await fn(input as never) })) } as never);
  const operator = { kind: "operator" as const, id: OPERATOR_ID };

  capabilities.push(
    publishCap("search.publisher.get", "This publisher: identity, the scopes it may publish into, its keys (no secrets) and recent audit events.", obj({}), async (_i, actor) => {
      const p = actor.session.publisher;
      const keys = (await deps.keys.list()).filter((k) => k.publisherId === p.id).map(({ tenant: _t, ...k }) => k);
      return { publisher: { id: p.id, name: p.name, kind: p.kind ?? "individual", ...(p.organizationId ? { organizationId: p.organizationId } : {}), status: p.status, createdAt: p.createdAt }, scopes: publishScopes(p), keys, audit: await pubs.auditFor(p.id, 50) };
    }, "observation"),
    publishCap("search.publisher.keys.create", "Issue another key for this publisher (search.read + search.publish, its scopes). The secret is shown once.", obj({ name: { type: "string", minLength: 1, maxLength: 100 } }, ["name"]), async (i: { name: string }, actor) => {
      const p = actor.session.publisher;
      const r = await deps.keys.create({ name: i.name, owner: `publisher:${p.id}`, permissions: [...PUBLISHER_KEY_PERMISSIONS], scopes: publishScopes(p), publisherId: p.id });
      await pubs.audit({ actor: `publisher:${p.id}`, credentialId: actor.session.credentialId, publisherId: p.id, action: "key.create", outcome: "ok", detail: { keyId: r.grant.id } });
      return { secret: r.secret, key: r.grant };
    }),
    publishCap("search.publisher.keys.rotate", "Replace one of this publisher's keys: a new secret; the old one stops working at once.", obj({ id: ID }, ["id"]), async (i: { id: string }, actor) => {
      const p = actor.session.publisher;
      const g = await deps.keys.grant(i.id);
      if (!g || g.publisherId !== p.id) throw new PublishingError("NOT_FOUND", "key not found");
      const r = await deps.keys.rotate(i.id);
      await pubs.audit({ actor: `publisher:${p.id}`, credentialId: actor.session.credentialId, publisherId: p.id, action: "key.rotate", outcome: "ok", detail: { keyId: i.id, replacedBy: r.grant.id } });
      return { secret: r.secret, key: r.grant, replaced: r.replaced };
    }),
    publishCap("search.publisher.keys.revoke", "Revoke one of this publisher's keys (it may be the key making the request).", obj({ id: ID }, ["id"]), async (i: { id: string }, actor) => {
      const p = actor.session.publisher;
      const g = await deps.keys.grant(i.id);
      if (!g || g.publisherId !== p.id) throw new PublishingError("NOT_FOUND", "key not found");
      const r = await deps.keys.revoke(i.id);
      await pubs.audit({ actor: `publisher:${p.id}`, credentialId: actor.session.credentialId, publisherId: p.id, action: "key.revoke", outcome: "ok", detail: { keyId: i.id } });
      const { tenant: _t, ...key } = r;
      return { key };
    }),
    publishCap(
      "search.publication.create",
      "Start a publication (a draft): the resource's protocol and canonical URL, and for A2A, OpenAPI or MCP optionally its native document. Nothing reaches the catalog until ownership is verified and it is published. Idempotent per URL and scope.",
      obj(
        {
          protocol: { type: "string", enum: ["appport", "a2a", "mcp", "openapi", "web"] },
          url: { type: "string", minLength: 1, maxLength: 2000 },
          document: { type: "string", maxLength: 1_100_000 },
          tools: { type: "string", maxLength: 1_100_000 },
          scope: { type: "string", maxLength: 200 },
          endpoints: strings(20),
          refreshIntervalHours: { type: "number", minimum: 1, maximum: 720 },
        },
        ["protocol", "url"],
      ),
      (i, actor) => pubs.create(actor, i),
    ),
    publishCap("search.publication.list", "This publisher's publications with their state, ownership, capabilities and next steps.", obj({}), async (_i, actor) => ({ publications: await pubs.list(actor) }), "observation"),
    publishCap("search.publication.get", "One publication: state, ownership evidence, open challenges with instructions, resource, capabilities, refresh status, last error and next steps.", obj({ id: ID }, ["id"]), (i: { id: string }, actor) => pubs.view(actor, i.id), "observation"),
    publishCap("search.publication.preview", "What publishing would record (resources, capabilities, findings), from the submitted document or a bounded retrieval of the URL. Writes nothing.", obj({ id: ID }, ["id"]), async (i: { id: string }, actor, grant) => {
      // A preview of a URL is a retrieval: the same hourly budget as search.retrieve.
      if ((await usage.count(grant.id, "search.publication.preview", new Date(Date.now() - 3_600_000))) >= config.limits.retrievePerHour) {
        throw new AppPortError("search.BUDGET_EXHAUSTED", `preview budget exhausted: ${config.limits.retrievePerHour} per hour`, { retryable: true });
      }
      return pubs.preview(actor, i.id);
    }, "observation"),
    publishCap("search.publication.document", "Replace the submitted native document (kind primary) or the MCP tool list (kind tools). A published publication records it at once as new publisher claims; earlier contracts stay in history.", obj({ id: ID, document: { type: "string", minLength: 1, maxLength: 1_100_000 }, kind: { type: "string", enum: ["primary", "tools"] } }, ["id", "document"]), (i: { id: string; document: string; kind?: "primary" | "tools" }, actor) => pubs.setDocument(actor, i.id, i)),
    publishCap("search.publication.challenge", "Issue an ownership challenge for the canonical origin: http (a token at /.well-known/appport-search-verification.txt, https only) or dns (a TXT record at _appport-search.<host>). Single use, bound to this publication, expires in 7 days.", obj({ id: ID, method: { type: "string", enum: ["http", "dns"] } }, ["id", "method"]), (i: { id: string; method: "http" | "dns" }, actor) => pubs.requestChallenge(actor, i.id, i.method)),
    publishCap("search.publication.verify", "Check a challenge now. Success records ownership of the origin for 30 days; failure records the reason and changes nothing else.", obj({ id: ID, challengeId: ID }, ["id", "challengeId"]), (i: { id: string; challengeId: string }, actor) => pubs.verifyChallenge(actor, i.id, i.challengeId)),
    publishCap("search.publication.publish", "Put a verified publication into the catalog. A submitted document is recorded at once; a URL is read by a bounded discovery run and completes when the worker settles it.", obj({ id: ID }, ["id"]), (i: { id: string }, actor) => pubs.publish(actor, i.id)),
    publishCap("search.publication.refresh", "Ask Search to read the URL again now (at most once per 10 minutes). Changes become new observations; nothing is removed on a failed or partial read.", obj({ id: ID }, ["id"]), (i: { id: string }, actor) => pubs.requestRefresh(actor, i.id)),
    publishCap("search.publication.retire", "Withdraw the publication: the resource and its capabilities are retired by the publisher (distinct from being unavailable). History stays readable.", obj({ id: ID, reason: REASON }, ["id"]), (i: { id: string; reason?: string }, actor) => pubs.retire(actor, i.id, i.reason)),
    publishCap("search.publication.reactivate", "Undo a withdrawal, keeping the same identities. Needs current ownership.", obj({ id: ID, reason: REASON }, ["id"]), (i: { id: string; reason?: string }, actor) => pubs.reactivate(actor, i.id, i.reason)),
    publishCap("search.publication.visibility", "Change the scope (public or the publisher's organization). After publication this withdraws it from the old scope and creates a draft in the new one.", obj({ id: ID, scope: { type: "string", minLength: 1, maxLength: 200 } }, ["id", "scope"]), (i: { id: string; scope: string }, actor) => pubs.setVisibility(actor, i.id, i.scope)),
    publishCap("search.publication.history", "Everything recorded: audit events, challenges (no tokens), refresh runs, registration and lifecycle history, observations and ownership evidence.", obj({ id: ID }, ["id"]), (i: { id: string }, actor) => pubs.history(actor, i.id), "observation"),
    publishCap("search.publication.transfer", "Offer the publication to another publisher. It completes when that publisher accepts and proves ownership of the origin.", obj({ id: ID, toPublisherId: ID }, ["id", "toPublisherId"]), (i: { id: string; toPublisherId: string }, actor) => pubs.offerTransfer(actor, i.id, i.toPublisherId)),
    publishCap("search.publication.accept", "Accept a transfer offered to this publisher; then request and verify a challenge to complete it.", obj({ id: ID }, ["id"]), (i: { id: string }, actor) => pubs.acceptTransfer(actor, i.id)),
    adminCap(
      "search.admin.publishers.create",
      "Operator: create a publisher identity and its first key (secret shown once).",
      obj({ name: { type: "string", minLength: 1, maxLength: 200 }, kind: { type: "string", enum: ["individual", "organization"] }, organizationId: { type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$" }, visibility: { type: "string", maxLength: 200 }, contact: { type: "string", maxLength: 200 } }, ["name"]),
      (i: { name: string; kind?: "individual" | "organization"; organizationId?: string; visibility?: string; contact?: string }) => createPublisher(deps, i),
    ),
    adminCap("search.admin.publishers.list", "Operator: every publication on this instance (bounded).", obj({}), async () => ({ publications: await pubs.listAll() })),
    adminCap(
      "search.admin.publication",
      "Operator actions on a publication: suspend, unsuspend, revoke-ownership, transfer (to a publisher, with a reason). Audited.",
      obj({ id: ID, action: { type: "string", enum: ["suspend", "unsuspend", "revoke-ownership", "transfer"] }, reason: { type: "string", minLength: 1, maxLength: 300 }, toPublisherId: ID }, ["id", "action", "reason"]),
      async (i: { id: string; action: string; reason: string; toPublisherId?: string }) => {
        if (i.action === "suspend") return pubs.suspend(operator, i.id, i.reason);
        if (i.action === "unsuspend") return pubs.unsuspend(operator, i.id, i.reason);
        if (i.action === "revoke-ownership") return pubs.revokeOwnership(operator, i.id, i.reason);
        if (!i.toPublisherId) throw new PublishingError("INVALID_INPUT", "toPublisherId is required for transfer");
        return pubs.forceTransfer(operator, i.id, i.toPublisherId, i.reason);
      },
    ),
  );

  // ------------------------------------------------------------------ federation
  //
  // Export: a federation key (search.federate only, public scope) reads this installation's
  // public publication feed. Operator: peers, sync, review. Nothing here executes, delegates or
  // grants anything; a peer's records are discovery claims recorded under the peer's network.
  if (deps.feed && deps.federation) {
    const feed = deps.feed;
    const fed = deps.federation;
    const federateCap = (name: string, description: string, input: ReturnType<typeof obj>, fn: (input: never) => Promise<unknown>) =>
      defineCapability({ name, version: 1, description, effect: "observation", authorization: ["search.federate"], input, output: anyObject, handler: op(name, "search.federate", async (i) => ({ output: await fn(i as never) })) } as never);
    const PEER = { type: "string", pattern: "^per_[a-f0-9]{16}$" };
    const POLICY = {
      type: "object",
      additionalProperties: false,
      properties: {
        newPublications: { type: "string", enum: ["ignore", "review", "automatic"] },
        updates: { type: "string", enum: ["review", "automatic"] },
        visible: { type: "boolean" },
        requireLocalVerification: { type: "boolean" },
        legacyUnsigned: { type: "string", enum: ["refuse", "quarantine", "permit"] },
        acceptLinkedRotations: { type: "boolean" },
      },
    };
    const FINGERPRINT = { type: "string", pattern: "^sha256:[a-f0-9]{64}$" };
    const KID = { type: "string", minLength: 1, maxLength: 100 };
    capabilities.push(
      federateCap("search.federation.info", "This network's identity, protocol versions and limits. Read-only.", obj({}), () => feed.info()),
      federateCap(
        "search.federation.changes",
        "One page of this network's public publications, changed after the cursor (from the start without one), oldest first. Each record has a revision digest (equal revisions are the same record); withdrawn publications appear as tombstones. An expired cursor (federation.CURSOR_EXPIRED) means read again from the start.",
        obj({ cursor: { type: "string", maxLength: 500 }, limit: { type: "integer", minimum: 1, maximum: 100 } }),
        (i: { cursor?: string; limit?: number }) => feed.changes(i),
      ),
      federateCap("search.federation.identity", "This network's signed identity document: its network id, current and previous public keys with their status, and rotation links. Public keys only. Verify it against a fingerprint obtained out of band; fetching it trusts nothing.", obj({}), () => feed.identity()),
      federateCap("search.federation.publication", "One exported publication by id. Anything not in the public feed is not found.", obj({ id: { type: "string", minLength: 1, maxLength: 100 } }, ["id"]), (i: { id: string }) => feed.publication(i.id)),
      adminCap("search.admin.federation.network", "Operator: this installation's network identity (give the id to a peer's operator out of band) and feed state.", obj({}), () => feed.info()),
      adminCap("search.admin.federation.signing.status", "Operator: this installation's signing identity: the public identity document, whether key custody holds the current key, and the key history. Private keys are never returned.", obj({}), () => feed.keyStatus()),
      adminCap("search.admin.federation.signing.rotate", "Operator: planned key rotation. A new key, linked from the current one by its signature; the old key is retired (its past signatures stay valid). Peers approve the new key, or accept linked rotations by policy.", obj({ confirm: { type: "boolean", const: true } }, ["confirm"]), async () => ({ identity: await feed.rotateKey(OPERATOR_ID) })),
      adminCap("search.admin.federation.signing.retire", "Operator: retire a previous key that is still marked active. Its past signatures stay valid.", obj({ kid: KID }, ["kid"]), async (i: { kid: string }) => ({ identity: await feed.retireKey(i.kid, OPERATOR_ID) })),
      adminCap("search.admin.federation.signing.compromise", "Operator, emergency: declare a key compromised. If it is the current key, a new key is created that the compromised key does not link to; every peer must approve its fingerprint out of band.", obj({ kid: KID, reason: { type: "string", maxLength: 300 }, confirm: { type: "boolean", const: true } }, ["kid", "confirm"]), async (i: { kid: string; reason?: string }) => ({ identity: await feed.declareCompromise(i.kid, OPERATOR_ID, i.reason) })),
      adminCap("search.admin.federation.signing.recover", "Operator: the current private key is lost (not disclosed). Creates an unlinked replacement and marks the old key lost; every peer must approve the new fingerprint out of band. Refused while the key is held.", obj({ reason: { type: "string", maxLength: 300 }, confirm: { type: "boolean", const: true } }, ["confirm"]), async (i: { reason?: string }) => ({ identity: await feed.recoverLostKey(OPERATOR_ID, i.reason) })),
      adminCap("search.admin.federation.keys.create", "Operator: issue a federation key for a peer installation (search.federate only, public scope). The secret is shown once; give it to the peer's operator.", obj({ name: { type: "string", minLength: 1, maxLength: 100 } }, ["name"]), async (i: { name: string }) => {
        const r = await deps.keys.create({ name: i.name, owner: `peer:${i.name.slice(0, 80)}`, permissions: [...FEDERATION_KEY_PERMISSIONS], scopes: ["public"] });
        return { secret: r.secret, key: r.grant };
      }),
      adminCap(
        "search.admin.peers.add",
        "Operator: register a peer installation, pinned to the network id its operator gave you. Added disabled, with the least permissive policy unless given; the credential is the name of an environment variable, never the key.",
        obj({ name: { type: "string", minLength: 1, maxLength: 100 }, baseUrl: { type: "string", minLength: 1, maxLength: 500 }, networkId: { type: "string", minLength: 1, maxLength: 80 }, credentialEnv: { type: "string", maxLength: 100 }, policy: POLICY, intervalMinutes: { type: "number", minimum: 1, maximum: 10080 }, enabled: { type: "boolean" }, fingerprint: FINGERPRINT }, ["name", "baseUrl", "networkId"]),
        async (i: { name: string; baseUrl: string; networkId: string; credentialEnv?: string; policy?: Record<string, unknown>; intervalMinutes?: number; enabled?: boolean; fingerprint?: string }) => {
          const p = await fed.addPeer({ name: i.name, baseUrl: i.baseUrl, networkId: i.networkId, ...(i.credentialEnv ? { credentialEnv: i.credentialEnv } : {}), ...(i.policy ? { policy: i.policy as never } : {}), ...(i.intervalMinutes ? { intervalMinutes: i.intervalMinutes } : {}), ...(i.fingerprint ? { fingerprint: i.fingerprint } : {}) }, OPERATOR_ID);
          return { peer: i.enabled ? await fed.setEnabled(p.id, true, OPERATOR_ID) : p };
        },
      ),
      adminCap("search.admin.peers.list", "Operator: every peer with its policy, status, last sync and cursor state.", obj({}), async () => ({ peers: await fed.listPeers() })),
      adminCap("search.admin.peers.get", "Operator: one peer, its configuration history and recent syncs.", obj({ id: PEER }, ["id"]), async (i: { id: string }) => ({ peer: await fed.getPeer(i.id), syncs: await fed.syncs(i.id, 10) })),
      adminCap(
        "search.admin.peers.update",
        "Operator: enable or disable a peer, change its policy, interval, base URL or credential variable. The network id cannot change.",
        obj({ id: PEER, enabled: { type: "boolean" }, policy: POLICY, baseUrl: { type: "string", maxLength: 500 }, credentialEnv: { type: ["string", "null"], maxLength: 100 }, intervalMinutes: { type: "number", minimum: 1, maximum: 10080 }, name: { type: "string", maxLength: 100 } }, ["id"]),
        async (i: { id: string; enabled?: boolean; policy?: Record<string, unknown>; baseUrl?: string; credentialEnv?: string | null; intervalMinutes?: number; name?: string }) => {
          const { id, enabled, ...rest } = i;
          let peer = Object.keys(rest).length ? await fed.updatePeer(id, rest as never, OPERATOR_ID) : await fed.getPeer(id);
          if (enabled !== undefined) peer = await fed.setEnabled(id, enabled, OPERATOR_ID);
          return { peer };
        },
      ),
      adminCap("search.admin.peers.sync", "Operator: sync a peer now (bounded pages; the cursor advances only after each page is recorded).", obj({ id: PEER }, ["id"]), async (i: { id: string }) => ({ sync: await fed.sync(i.id, "operator"), peer: await fed.getPeer(i.id) })),
      adminCap("search.admin.peers.syncs", "Operator: a peer's sync history, newest first.", obj({ id: PEER, limit: { type: "integer", minimum: 1, maximum: 500 } }, ["id"]), async (i: { id: string; limit?: number }) => ({ syncs: await fed.syncs(i.id, i.limit ?? 50) })),
      adminCap(
        "search.admin.peers.imports",
        "Operator: records received from peers: applied, pending-review, ignored or rejected (with the reason).",
        obj({ id: { type: "string", maxLength: 40 }, status: { type: "string", enum: ["applied", "pending-review", "ignored", "rejected"] }, limit: { type: "integer", minimum: 1, maximum: 1000 } }),
        async (i: { id?: string; status?: "applied" | "pending-review" | "ignored" | "rejected"; limit?: number }) => ({ imports: await fed.imports({ ...(i.id ? { peerId: i.id } : {}), ...(i.status ? { status: i.status } : {}), ...(i.limit ? { limit: i.limit } : {}) }) }),
      ),
      adminCap("search.admin.imports.review", "Operator: approve (record it) or reject a record held for review.", obj({ id: { type: "string", pattern: "^imp_[a-f0-9]{24}$" }, decision: { type: "string", enum: ["approve", "reject"] }, reason: { type: "string", maxLength: 300 } }, ["id", "decision"]), (i: { id: string; decision: "approve" | "reject"; reason?: string }) => fed.review(i.id, i.decision, OPERATOR_ID, i.reason)),
      adminCap(
        "search.admin.peers.trust",
        "Operator: a trust decision about a peer's signing keys. approve (by the fingerprint confirmed with the peer's operator out of band) | reject | suspend | resume | revoke (hide everything its keys signed) | compromise (a key, from a time). A signature never decides trust by itself.",
        obj({ id: PEER, action: { type: "string", enum: ["approve", "reject", "suspend", "resume", "revoke", "compromise"] }, fingerprint: FINGERPRINT, kid: KID, since: { type: "string", maxLength: 40 }, reason: { type: "string", maxLength: 300 } }, ["id", "action"]),
        async (i: { id: string; action: string; fingerprint?: string; kid?: string; since?: string; reason?: string }) => {
          switch (i.action) {
            case "approve":
              if (!i.fingerprint) throw new FederationError("INVALID_INPUT", "approve needs the fingerprint confirmed with the peer's operator");
              return { peer: await fed.approveKey(i.id, i.fingerprint, OPERATOR_ID) };
            case "reject":
              return { peer: await fed.rejectKey(i.id, OPERATOR_ID, i.reason) };
            case "suspend":
              return { peer: await fed.suspendTrust(i.id, OPERATOR_ID, i.reason) };
            case "resume":
              return { peer: await fed.resumeTrust(i.id, OPERATOR_ID) };
            case "revoke":
              return { peer: await fed.revokeTrust(i.id, OPERATOR_ID, i.reason) };
            default:
              if (!i.kid) throw new FederationError("INVALID_INPUT", "compromise needs the key id");
              return { peer: await fed.declarePeerKeyCompromised(i.id, i.kid, OPERATOR_ID, i.since) };
          }
        },
      ),
      adminCap("search.admin.peers.remove", "Operator: stop federating with a peer. Its configuration, history and the provenance of everything it introduced are kept; its imports are withheld from search.", obj({ id: PEER, reason: { type: "string", maxLength: 300 } }, ["id"]), (i: { id: string; reason?: string }) => fed.removePeer(i.id, OPERATOR_ID, i.reason)),
    );
  }

  if (deps.browser) {
    const browser = deps.browser;
    capabilities.push(
      defineCapability({
        name: "search.browse",
        version: 1,
        description:
          "Render one public page in an isolated browser whose every request goes through Search's retrieval controls. Read-only: no form submission, no non-GET requests, no page-initiated navigation. Page content is untrusted data. Optionally records the rendered page (needs search.ingest).",
        effect: "consequential",
        authorization: ["search.browse"],
        input: obj(
          {
            url: { type: "string", minLength: 1, maxLength: 2000 },
            interactions: {
              type: "object",
              additionalProperties: false,
              properties: {
                expand: { type: "boolean" },
                scroll: { type: "integer", minimum: 0, maximum: 10 },
                follow: { type: "object", additionalProperties: false, required: ["max"], properties: { max: { type: "integer", minimum: 0, maximum: 5 }, match: { type: "string", maxLength: 100 }, sameOrigin: { type: "boolean" } } },
                screenshot: { type: "boolean" },
              },
            },
            includeHtml: { type: "boolean" },
            record: { type: "boolean" },
            visibility: { type: "string", maxLength: 200 },
          },
          ["url"],
        ),
        output: anyObject,
        handler: op("search.browse", "search.browse", async (input: { url: string; interactions?: Record<string, unknown>; includeHtml?: boolean; record?: boolean; visibility?: string }, { grant, principal }) => {
          let scope: string | undefined;
          if (input.record) {
            scope = targetScope(grant, input.visibility);
            try {
              await services.authorize("search.ingest", principal, { type: "searchindex", id: "search.browse.record", attributes: { scope } });
            } catch {
              throw new SearchError("FORBIDDEN", "recording a rendered page needs search.ingest");
            }
          }
          if ((await usage.count(grant.id, "search.browse", new Date(Date.now() - 3_600_000))) >= config.limits.browsePerHour) {
            throw new AppPortError("search.BUDGET_EXHAUSTED", `browser budget exhausted: ${config.limits.browsePerHour} inspections per hour`, { retryable: true });
          }
          const result: InspectResult = await browser.inspect({ url: input.url, ...(input.interactions ? { interactions: input.interactions as never } : {}) });
          const recorded: string[] = [];
          if (result.ok && input.record && scope) {
            for (const p of result.pages) recorded.push(...(await discovery.recordRendered(p, { visibility: visibilityOfScope(scope) })).resourceIds);
          }
          const pages = result.pages.map((p) => pageView(p, !!input.includeHtml));
          const output = result.ok
            ? { ok: true, pages, evidence: result.evidence, recorded: [...new Set(recorded)] }
            : { ok: false, category: result.category, message: result.message, pages, evidence: result.evidence };
          return { output, units: { browserMs: result.evidence.durationMs, pages: result.pages.length, requests: result.evidence.requests.total } };
        }),
      } as never),
    );
  }

  const app = createApplication({
    application: {
      id: APPLICATION_ID,
      name: "AppPort Search",
      version: VERSION,
      description:
        "Self-hosted search over the agents, APIs, MCP servers, capabilities and documents this instance has discovered or had published to it. Results describe their sources and evidence; coverage is limited to what this instance has recorded.",
    },
    mode: "production",
    // Session permissions first (AppPort), then each handler asks the Services policy point.
    authorizer: combineAuthorizers([permissionAuthorizer()]),
    capabilities,
  } as never);
  return { app, capabilityNames: capabilities.map((c) => (c as unknown as { name: string }).name) };
}

/** Create a publisher identity and its first key. Used by the operator (CLI and admin API). */
export async function createPublisher(
  deps: { ledger: ResourceLedger; keys: KeyManager; publications: PublicationService },
  input: { name: string; kind?: "individual" | "organization"; organizationId?: string; visibility?: string; contact?: string },
) {
  const kind = input.kind ?? "individual";
  const visibility = input.visibility ?? "public";
  let v;
  try {
    v = visibilityOfScope(visibility);
  } catch {
    throw new PublishingError("INVALID_INPUT", `invalid visibility "${visibility}": use "public" or "org:<id>"`);
  }
  const publisher = await deps.ledger.createPublisher({ name: input.name.trim(), kind, visibility: v, ...(input.organizationId ? { organizationId: input.organizationId } : {}), ...(input.contact ? { contact: input.contact } : {}) });
  const key = await deps.keys.create({ name: `${input.name.trim().slice(0, 80)} publisher key`, owner: `publisher:${publisher.id}`, permissions: [...PUBLISHER_KEY_PERMISSIONS], scopes: publishScopes(publisher), publisherId: publisher.id });
  await deps.publications.audit({ actor: OPERATOR_ID, publisherId: publisher.id, action: "publisher.create", outcome: "ok", detail: { kind, keyId: key.grant.id } });
  return { publisher, scopes: publishScopes(publisher), secret: key.secret, key: key.grant };
}

/** Build the AppPort identity for a request carrying an API key. */
export async function identify(
  keys: KeyManager,
  principals: SessionPrincipals,
  request: { headers?: Readonly<Record<string, string | undefined>>; origin?: string },
): Promise<{ session: Session; principal: Principal } | undefined> {
  const h = request.headers ?? {};
  const bearer = /^Bearer\s+(.+)$/i.exec(h["authorization"] ?? "")?.[1]?.trim();
  const secret = bearer ?? h["x-api-key"]?.trim();
  if (!secret) return undefined;
  const auth = await keys.authenticate(secret);
  if (!auth) return undefined;
  const origin = request.origin ?? h["origin"];
  // A request from a web page carries its origin. Only keys issued for that origin may be used there.
  // A publisher key may also be used from this instance's own pages (the publisher dashboard at
  // /ui/publisher, where it is pasted and kept in memory, never embedded): a browser sets both
  // Origin and Host, so an Origin naming the Host is a same-origin request.
  let sameOrigin = false;
  try {
    sameOrigin = !!origin && !!h["host"] && new URL(origin).host === h["host"];
  } catch {
    sameOrigin = false;
  }
  // An operator key may likewise be used from /ui/federation, for the peer and import routes only
  // (the server sets the marker from the matched route; key issuing and other admin routes are excluded).
  const operatorPage = sameOrigin && h["x-appport-search-operator-page"] === "1" && auth.grant.permissions.includes("search.admin");
  const originAllowed = !origin || auth.grant.origins.includes(origin) || (!!auth.grant.publisherId && sameOrigin) || operatorPage;
  const sessionId = `ses_${crypto.randomUUID()}`;
  principals.set(sessionId, auth);
  const principal: Principal = { id: auth.grant.id, type: "application", displayName: auth.grant.name, attributes: { owner: auth.grant.owner, keyPrefix: auth.grant.keyPrefix } };
  return {
    principal,
    session: { id: sessionId, applicationId: APPLICATION_ID, createdAt: new Date().toISOString(), principal, permissions: originAllowed ? [...auth.grant.permissions] : [], attributes: { originAllowed } },
  };
}
