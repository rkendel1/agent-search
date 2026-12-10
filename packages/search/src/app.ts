import { combineAuthorizers, permissionAuthorizer } from "@appport/authorization";
import { createApplication, defineCapability } from "@appport/core";
import { AppPortError, errors, type JsonValue, type Principal, type Session } from "@appport/protocol";
import { fromJSONSchema } from "@appport/schema";
import type { BrowserRuntime, InspectResult, PageCapture } from "@appport/search-browser";
import { visibilityOfScope } from "@appport/search-core";
import { SearchError, type SearchApi } from "@appport/search-index";
import { DOCUMENT_ADAPTERS, summarizeRun, type DiscoveryService, type Seed } from "@appport/search-ingest";
import type { createServices } from "@appport/services";
import { APPLICATION_ID, type Grant, type KeyManager, type Permission } from "./authority.js";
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

export const VERSION = "0.1.0";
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
  },
};

function toAppPortError(e: unknown): AppPortError {
  if (AppPortError.is(e)) return e;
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
export const ERROR_STATUS: Readonly<Record<string, number>> = { "search.CURSOR_STALE": 409, "search.UNAVAILABLE": 503, "search.BUDGET_EXHAUSTED": 429 };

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
        await services.authorize(permission, principal, { type: "searchindex", id: name, attributes: { scope: grant.scopes.join(",") } });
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
  const originAllowed = !origin || auth.grant.origins.includes(origin);
  const sessionId = `ses_${crypto.randomUUID()}`;
  principals.set(sessionId, auth);
  const principal: Principal = { id: auth.grant.id, type: "application", displayName: auth.grant.name, attributes: { owner: auth.grant.owner, keyPrefix: auth.grant.keyPrefix } };
  return {
    principal,
    session: { id: sessionId, applicationId: APPLICATION_ID, createdAt: new Date().toISOString(), principal, permissions: originAllowed ? [...auth.grant.permissions] : [], attributes: { originAllowed } },
  };
}
