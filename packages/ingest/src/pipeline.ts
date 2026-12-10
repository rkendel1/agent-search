import { createHash, randomBytes } from "node:crypto";
import { createServices, type JobService } from "@appport/services";
import { LedgerError, authorityKeys, scopeKeyOf, withinAuthority, type Authority, type IdentifierInput, type Network, type ObservationInput, type ResourceLedger, type ResourceType, type Viewer, type Visibility } from "@appport/search-core";
import { isRetryable, type Retriever, type RetrievalFailure, type RetrievalResult } from "@appport/search-retrieval";
import { APPPORT_ADAPTER, DOCUMENT_ADAPTERS, appportCapabilityRef, appportFromDiscovery, htmlAdapter, discoverAppPort, type AdapterOutput, type AppPortVerification, type DocumentContext, type Finding, type FollowUpRule } from "./adapters/index.js";
import { isAllowed, parseRobots, type RobotsPolicy } from "./robots.js";
import { advertisedBy, reconcileAdvertised, type ReconcileResult } from "./reconcile.js";

/**
 * The discovery pipeline.
 *
 * Seeds expand through fixed discovery rules into retrieval tasks. Each task is a durable
 * AppPort Services job; a task retrieves one document through the Retriever, parses it
 * with a pure adapter, and records the result through the ResourceLedger. Every step is
 * idempotent under retry and restart: observation, verification and task ids are
 * derived from the task id. A document cannot schedule work: adapters propose
 * follow-ups, and only approved rules within the run's budget become tasks.
 */

export const JOB_TYPE = "search.discovery.task";
const CRAWLER_ID = "appport-search";
const APPPORT_RETIRE_PREFIX = "appport:";
export const PRODUCT_TOKEN = "AppPortSearchBot";
/** Adapter identity of observations parsed from browser-rendered HTML. */
export const BROWSER_HTML_ADAPTER = { id: "browser-html", version: "0.1.0" } as const;

export interface DiscoveryPolicy {
  /** Retrievals per run (AppPort discovery counts 3). Hard maximum 1000. */
  maxRequests: number;
  maxHosts: number;
  perHostRequests: number;
  /** Seeds are depth 0. */
  maxDepth: number;
  maxRegistryPages: number;
  /** Follow-up rules this run may act on. */
  followUps: FollowUpRule[];
  /** Whether follow-ups may leave the origin of the document that proposed them. */
  crossOriginFollowUps: boolean;
  /** Keep original machine-readable descriptors (Agent Cards, OpenAPI, llms.txt) as evidence. */
  retainOriginals: boolean;
  /** Job attempts per task (retryable failures only). */
  maxAttempts: number;
  respectRobots: boolean;
  /**
   * Refuse redirects that leave the requested origin (`redirect-blocked`). Publication,
   * verification and federation runs set it: a redirect must never move the authority
   * behind what they check. Crawler runs may follow one; the content is then bound only to
   * the origin it actually came from, and the redirect is recorded.
   */
  sameOriginRedirects?: boolean;
}

export const DEFAULT_POLICY: DiscoveryPolicy = {
  maxRequests: 50,
  maxHosts: 10,
  perHostRequests: 20,
  maxDepth: 2,
  maxRegistryPages: 3,
  followUps: ["openapi-document", "mcp-registry-page", "a2a-card-legacy"],
  crossOriginFollowUps: false,
  retainOriginals: true,
  maxAttempts: 3,
  respectRobots: true,
};

export type Seed =
  /** Probe an origin with the machine-facing discovery rules. */
  | { kind: "origin"; url: string }
  /** Retrieve one explicitly supplied document with a named adapter. */
  | { kind: "document"; url: string; adapter: string }
  /** A page of the MCP Registry API. Follows nextCursor within maxRegistryPages. */
  | { kind: "mcp-registry"; url: string }
  /** AppPort's own public discovery of one origin, and nothing else (publications). */
  | { kind: "appport"; url: string };

export type TaskStatus = "pending" | "succeeded" | "not-modified" | "absent" | "failed" | "dead-letter" | "skipped";

export interface DiscoveryTask {
  id: string;
  runId: string;
  kind: "document" | "appport";
  url: string;
  host: string;
  adapter?: string;
  rule: string;
  depth: number;
  discoveredFrom?: string;
  /** Tried once if the primary URL is absent (e.g. the legacy Agent Card path). */
  fallbackUrl?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  outcome?: TaskOutcome;
}

export interface TaskOutcome {
  retrieval?: RetrievalSummary;
  retrievals?: RetrievalSummary[];
  adapter?: { id: string; version: string; status: AdapterOutput["status"] };
  protocol?: { name: string; version?: string };
  findings?: Finding[];
  observationIds?: string[];
  resourceIds?: string[];
  conflicts?: number;
  followUps?: { rule: string; url: string; accepted: boolean; reason?: string }[];
  error?: { category: string; message: string; status?: number; retryable: boolean };
  contentRef?: string;
  /** Capabilities retired or reactivated because a complete document stopped or resumed listing them. */
  lifecycle?: ReconcileResult;
}

export interface RetrievalSummary {
  url: string;
  finalUrl: string;
  ok: boolean;
  status?: number;
  category?: string;
  message?: string;
  mediaType?: string;
  contentHash?: string;
  bytes?: number;
  notModified?: boolean;
  redirects: number;
  /** Every hop, when there was one. */
  redirectChain?: { from: string; to: string; status: number }[];
  /** The content came from another origin than the one requested. */
  crossOriginRedirect?: boolean;
  remoteAddress?: string;
  retrievedAt: string;
  durationMs: number;
  adapter: string;
}

export interface DiscoveryRun {
  id: string;
  status: "running" | "completed";
  seeds: Seed[];
  policy: DiscoveryPolicy;
  visibility: Visibility;
  network: Network;
  jobTenant: string;
  createdAt: string;
  completedAt?: string;
  budget: { requests: number; hosts: Record<string, number> };
}

const RUNS = "discovery_runs";
const TASKS = "discovery_tasks";
const CACHE = "retrieval_state";
const DOCS = "source_documents";

const digest = (...parts: string[]) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
type Stored<T> = T & { __version?: number };

function summarize(r: RetrievalResult, adapter: string): RetrievalSummary {
  return {
    url: r.requestedUrl,
    finalUrl: r.url,
    ok: r.ok,
    ...(r.ok ? { status: r.status, contentHash: r.contentHash, bytes: r.bytes, notModified: r.notModified } : { category: r.category, message: r.message, ...(r.status ? { status: r.status } : {}) }),
    ...(r.ok && r.mediaType ? { mediaType: r.mediaType } : !r.ok && r.mediaType ? { mediaType: r.mediaType } : {}),
    redirects: r.redirects.length,
    ...(r.redirects.length ? { redirectChain: r.redirects.slice(0, 10).map((h) => ({ from: h.from, to: h.to, status: h.status })) } : {}),
    ...(r.redirects.length && originOf(r.requestedUrl) !== originOf(r.url) ? { crossOriginRedirect: true } : {}),
    ...(r.remoteAddress ? { remoteAddress: r.remoteAddress } : {}),
    retrievedAt: r.completedAt,
    durationMs: r.durationMs,
    adapter: `${r.adapter.id}@${r.adapter.version}`,
  };
}

class RetryableTaskError extends Error {}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** The authority of content retrieved from these URLs: their origins, never what the content says. */
export function retrievedAuthority(...urls: string[]): Authority {
  return { origins: [...new Set(urls.map(originOf).filter(Boolean))] };
}

/** The primary identifiers an authority can speak for (the rest never identify anything). */
function bind<T extends { identifiers: IdentifierInput[] }>(primary: T | undefined, authority: Authority): T | undefined {
  if (!primary) return undefined;
  const keys = authorityKeys(authority);
  const ids = primary.identifiers.filter((i) => withinAuthority(i, keys));
  return ids.length ? { ...primary, identifiers: ids } : undefined;
}

/** Retrieval refusals that come from destination policy rather than the remote site. */
const DESTINATION_REFUSALS = new Set(["invalid-url", "unsupported-scheme", "blocked-destination", "blocked-port", "network-mismatch", "network-unavailable"]);

interface CacheEntry {
  id: string;
  url: string;
  scopeKey: string;
  etag?: string;
  lastModified?: string;
  contentHash?: string;
  primary?: { resourceType: ResourceType; identifiers: IdentifierInput[] };
  updatedAt: string;
}

export type AppPortServices = ReturnType<typeof createServices>;

export interface DiscoveryServiceOptions {
  ledger: ResourceLedger;
  retriever: Retriever;
  now?: () => Date;
  /** Lifetime of an AppPort reference check before it reads "expired". Default 7 days. */
  appportVerificationTtlMs?: number;
  /**
   * AppPort Services on the ledger's FeltDB, configured by the host with its AuthBoundry
   * authorizer. Omitted: a local instance with `trustedLocalJobs` (development and tests only).
   */
  services?: AppPortServices;
  /**
   * The host identity that enqueues discovery jobs, branded through `services.identify`
   * for each run's job tenant. Required when `services` has an authorizer.
   */
  operator?: { principalId: string; principalType?: string };
}

export class DiscoveryService {
  readonly ledger: ResourceLedger;
  readonly services: AppPortServices;
  readonly #retriever: Retriever;
  readonly #now: () => Date;
  readonly #appportTtl: number | undefined;
  readonly #operator: DiscoveryServiceOptions["operator"];
  readonly #robots = new Map<string, Promise<RobotsPolicy>>();

  constructor(options: DiscoveryServiceOptions) {
    this.ledger = options.ledger;
    this.#retriever = options.retriever;
    this.#now = options.now ?? (() => new Date());
    this.#appportTtl = options.appportVerificationTtlMs;
    this.#operator = options.operator;
    this.services =
      options.services ??
      createServices({ db: this.ledger.db as never, application: "appport-search", trustedLocalJobs: true } as never);
    this.jobs.register(JOB_TYPE, async (job, execution?: { renewLease(): Promise<boolean> }) => {
      const payload = job.payload as { taskId: string };
      const lastAttempt = job.attemptCount + 1 >= job.maxAttempts;
      // A task can outlast one job lease (an AppPort probe is three bounded retrievals):
      // keep the lease while it runs. Without an authorizer (trusted local jobs) there is no lease to renew.
      const renew = execution ? setInterval(() => void execution.renewLease().catch(() => false), 10_000) : undefined;
      try {
        await this.executeTask(payload.taskId, { lastAttempt, attempt: job.attemptCount + 1 });
      } finally {
        if (renew) clearInterval(renew);
      }
    });
  }

  get jobs(): JobService {
    return this.services.jobs as unknown as JobService;
  }

  #caller(tenantId: string) {
    if (!this.#operator) return undefined;
    return this.services.identify({ principalId: this.#operator.principalId, principalType: this.#operator.principalType ?? "service", tenantId }) ?? undefined;
  }

  get #db() {
    return this.ledger.db;
  }

  // ------------------------------------------------------------ runs

  async startRun(input: { seeds: Seed[]; visibility?: Visibility; network?: Network; policy?: Partial<DiscoveryPolicy> }): Promise<DiscoveryRun> {
    if (!input.seeds.length) throw new Error("a run needs at least one seed");
    const policy: DiscoveryPolicy = { ...DEFAULT_POLICY, ...input.policy };
    policy.maxRequests = Math.min(policy.maxRequests, 1000);
    const network = input.network ?? "web";
    if (network !== "web") throw new Error(`discovery on network ${network} is not enabled`);
    const id = `run_${this.#now().getTime().toString(36)}${randomBytes(6).toString("hex")}`;
    const run: DiscoveryRun = {
      id,
      status: "running",
      seeds: input.seeds,
      policy,
      visibility: input.visibility ?? { scope: "public" },
      network,
      // One job tenant per run keeps each run's job set bounded (see docs: Services job listing limit).
      jobTenant: `search-${id}`,
      createdAt: this.#now().toISOString(),
      budget: { requests: 0, hosts: {} },
    };
    await this.#db.collection(RUNS).insert(run, id, { requireAbsent: true });
    for (const seed of input.seeds) {
      for (const t of this.#expandSeed(seed)) await this.#addTask(run.id, t);
    }
    return (await this.getRun(id))!;
  }

  #expandSeed(seed: Seed): Omit<DiscoveryTask, "id" | "runId" | "status" | "createdAt" | "updatedAt" | "attempts" | "host">[] {
    if (seed.kind === "document") {
      if (!DOCUMENT_ADAPTERS[seed.adapter]) throw new Error(`unknown adapter ${seed.adapter}`);
      return [{ kind: "document", url: seed.url, adapter: seed.adapter, rule: "seed:document", depth: 0 }];
    }
    if (seed.kind === "mcp-registry") return [{ kind: "document", url: seed.url, adapter: "mcp-registry", rule: "seed:mcp-registry", depth: 0 }];
    if (seed.kind === "appport") return [{ kind: "appport", url: new URL(seed.url).origin, rule: "seed:appport", depth: 0 }];
    const origin = new URL(seed.url).origin;
    return [
      { kind: "appport", url: origin, rule: "origin-probe:appport", depth: 0 },
      { kind: "document", url: `${origin}/.well-known/agent-card.json`, fallbackUrl: `${origin}/.well-known/agent.json`, adapter: "a2a-agent-card", rule: "origin-probe:a2a", depth: 0 },
      { kind: "document", url: `${origin}/.well-known/api-catalog`, adapter: "api-catalog", rule: "origin-probe:api-catalog", depth: 0 },
      { kind: "document", url: `${origin}/llms.txt`, adapter: "llms-txt", rule: "origin-probe:llms-txt", depth: 0 },
      { kind: "document", url: `${origin}/`, adapter: "html-page", rule: "origin-probe:homepage", depth: 0 },
    ];
  }

  /** Runs that still have work, oldest first (bounded). */
  async runningRuns(limit = 100): Promise<DiscoveryRun[]> {
    const page = await this.#db.query({ collection: RUNS, where: [{ field: "status", eq: "running" }], orderBy: [{ field: "createdAt", direction: "asc" }], limit: Math.min(limit, 1000) } as never);
    return (page.records as unknown as Stored<DiscoveryRun>[]).map(({ __version: _v, ...r }) => r as DiscoveryRun);
  }

  /** Mark a run completed once none of its tasks is pending. Returns whether it is completed. */
  async completeIfSettled(runId: string): Promise<boolean> {
    const run = await this.getRun(runId);
    if (!run) return false;
    if (run.status === "completed") return true;
    if ((await this.tasks(runId)).some((t) => t.status === "pending")) return false;
    await this.#db.collection(RUNS).update(runId, { status: "completed", completedAt: this.#now().toISOString() });
    return true;
  }

  /** Whether robots.txt allows retrieving a URL, under the same rules discovery tasks use (unreachable means no). */
  async robotsAllows(url: string): Promise<{ allowed: boolean; refused?: string }> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return { allowed: false, refused: "invalid-url" };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { allowed: false, refused: "unsupported-scheme" };
    const policy = await this.#robotsFor(u.origin);
    // robots.txt could not be fetched because the destination itself is refused: report that.
    if (policy.status === "unreachable" && policy.failure && DESTINATION_REFUSALS.has(policy.failure.category)) return { allowed: false, refused: policy.failure.category };
    return { allowed: isAllowed(policy, u.pathname + u.search) };
  }

  /**
   * Record a page rendered by the browser runtime. The rendered DOM is parsed by the HTML
   * adapter; every observation is attributed to the "browser-html" adapter so evidence
   * shows the content came from browser rendering, not HTTP retrieval. Idempotent per
   * rendered content.
   */
  async recordRendered(page: { finalUrl: string; renderedHtml: string; renderedHash: string; capturedAt: string }, options: { visibility?: Visibility } = {}): Promise<{ resourceIds: string[]; findings: Finding[] }> {
    const visibility = options.visibility ?? { scope: "public" };
    const body = new TextEncoder().encode(page.renderedHtml);
    const output = htmlAdapter.parse(body, {
      url: page.finalUrl,
      network: "web",
      visibility,
      observedAt: page.capturedAt,
      origin: { kind: "retrieved", sourceKind: "crawler", sourceId: CRAWLER_ID },
      content: { hash: page.renderedHash, mediaType: "text/html", bytes: body.byteLength },
      mediaType: "text/html",
    });
    const resourceIds = new Set<string>();
    if (output.status !== "parsed") return { resourceIds: [], findings: output.findings };
    for (const [i, o] of output.observations.entries()) {
      const input: ObservationInput = { ...o.input, source: { ...o.input.source, adapter: BROWSER_HTML_ADAPTER.id, adapterVersion: BROWSER_HTML_ADAPTER.version }, idempotencyKey: `rendered:${page.renderedHash}:${scopeKeyOf(visibility)}:${i}` };
      try {
        const r = await this.ledger.observe(input, { ...(o.requireExisting ? { requireExisting: true } : {}), authority: retrievedAuthority(page.finalUrl) });
        if (r.resourceId) resourceIds.add(r.resourceId);
      } catch (error) {
        if (!(error instanceof LedgerError && (error.code === "NOT_FOUND" || error.code === "INVALID_INPUT"))) throw error;
      }
    }
    return { resourceIds: [...resourceIds], findings: output.findings };
  }

  async getRun(id: string): Promise<DiscoveryRun | null> {
    const r = (await this.#db.collection(RUNS).get(id)) as Stored<DiscoveryRun> | null;
    if (!r) return null;
    const { __version: _v, __versionToken: _t, ...rest } = r as Stored<DiscoveryRun> & { __versionToken?: unknown };
    return rest as DiscoveryRun;
  }

  async tasks(runId: string): Promise<DiscoveryTask[]> {
    const out: DiscoveryTask[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.#db.query({ collection: TASKS, where: [{ field: "runId", eq: runId }], limit: 1000, ...(cursor ? { cursor } : {}) } as never);
      out.push(...(page.records as unknown as DiscoveryTask[]));
      if (page.exhausted || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  /** Reserve budget and create a task (idempotent by run, adapter and URL); enqueue its job. */
  async #addTask(
    runId: string,
    t: Omit<DiscoveryTask, "id" | "runId" | "status" | "createdAt" | "updatedAt" | "attempts" | "host">,
  ): Promise<{ accepted: boolean; reason?: string; taskId?: string }> {
    let host: string;
    try {
      const u = new URL(t.url);
      if (u.protocol !== "http:" && u.protocol !== "https:") return { accepted: false, reason: "not an http(s) URL" };
      host = u.host;
    } catch {
      return { accepted: false, reason: "invalid URL" };
    }
    const taskId = `tsk_${digest(runId, t.kind, t.adapter ?? "", t.url)}`;
    if (await this.#db.collection(TASKS).get(taskId)) return { accepted: false, reason: "already scheduled in this run", taskId };
    const cost = t.kind === "appport" ? 3 : 1;
    // Reserve budget with a guarded update of the run record.
    for (let attempt = 0; ; attempt++) {
      const run = (await this.#db.collection(RUNS).get(runId)) as Stored<DiscoveryRun> | null;
      if (!run) throw new Error(`run ${runId} not found`);
      const p = run.policy;
      if (t.depth > p.maxDepth) return { accepted: false, reason: `depth ${t.depth} exceeds ${p.maxDepth}` };
      if (run.budget.requests + cost > p.maxRequests) return { accepted: false, reason: "run request budget exhausted" };
      const hostCount = run.budget.hosts[host] ?? 0;
      if (hostCount === 0 && Object.keys(run.budget.hosts).length >= p.maxHosts) return { accepted: false, reason: "run host budget exhausted" };
      if (hostCount + cost > p.perHostRequests) return { accepted: false, reason: `per-host budget exhausted for ${host}` };
      const budget = { requests: run.budget.requests + cost, hosts: { ...run.budget.hosts, [host]: hostCount + cost } };
      const now = this.#now().toISOString();
      const task: DiscoveryTask = { ...t, id: taskId, runId, host, status: "pending", createdAt: now, updatedAt: now, attempts: 0 };
      try {
        await this.#db.transaction(async (tx) => {
          const { __version: _v, __versionToken: _t, ...stored } = run as Stored<DiscoveryRun> & { __versionToken?: unknown };
          tx.collection(RUNS).set(runId, { ...stored, budget }, { ifVersion: run.__version } as never);
          tx.collection(TASKS).set(taskId, task, { requireAbsent: true } as never);
        });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if ((code === "PRECONDITION_FAILED" || code === "CONFLICT") && attempt < 20) {
          if (await this.#db.collection(TASKS).get(taskId)) return { accepted: false, reason: "already scheduled in this run", taskId };
          continue;
        }
        throw error;
      }
      await this.jobs.enqueue({ tenantId: run.jobTenant, type: JOB_TYPE, payload: { taskId, runId, host }, maxAttempts: p.maxAttempts, idempotencyKey: taskId } as never, this.#caller(run.jobTenant) as never);
      return { accepted: true, taskId };
    }
  }

  async #settle(task: DiscoveryTask, status: TaskStatus, outcome: TaskOutcome, attempts: number): Promise<void> {
    await this.#db.collection(TASKS).update(task.id, { status, outcome, attempts, updatedAt: this.#now().toISOString() });
  }

  // ------------------------------------------------------------ execution

  async #robotsFor(origin: string): Promise<RobotsPolicy> {
    let p = this.#robots.get(origin);
    if (!p) {
      p = (async () => {
        const r = await this.#retriever.retrieve({ url: `${origin}/robots.txt`, network: "web", accept: ["text/plain", "text/*"], limits: { maxBytes: 512 * 1024 } });
        if (r.ok) return { status: "rules", rules: parseRobots(Buffer.from(r.body).toString("utf8"), PRODUCT_TOKEN) } satisfies RobotsPolicy;
        if (["not-found", "gone", "client-error", "unsupported-content-type"].includes(r.category)) return { status: "absent", rules: [] } satisfies RobotsPolicy;
        // RFC 9309: unreachable means disallow. Not cached, so a later attempt can read it.
        this.#robots.delete(origin);
        return { status: "unreachable", rules: [], failure: { category: r.category, message: r.message, retryable: isRetryable(r.category) } } satisfies RobotsPolicy;
      })();
      this.#robots.set(origin, p);
      // Bounded in-memory cache: robots.txt is re-read by later workers and runs.
      if (this.#robots.size > 1000) this.#robots.delete(this.#robots.keys().next().value!);
    }
    return p;
  }

  /**
   * Execute one task. Safe to call more than once: a settled task is left alone, and
   * every ledger write is keyed to the task.
   */
  async executeTask(taskId: string, info: { lastAttempt: boolean; attempt: number } = { lastAttempt: true, attempt: 1 }): Promise<void> {
    const task = (await this.#db.collection(TASKS).get(taskId)) as DiscoveryTask | null;
    if (!task || task.status !== "pending") return;
    const run = (await this.getRun(task.runId))!;
    const viewer: Viewer = { scopes: [run.visibility] };

    if (run.policy.respectRobots) {
      const origin = new URL(task.url).origin;
      const robots = await this.#robotsFor(origin);
      const u = new URL(task.url);
      const paths = task.kind === "appport" ? ["/.well-known/appport"] : [u.pathname + u.search];
      if (robots.status === "unreachable" && robots.failure) {
        const f = robots.failure;
        // The destination itself is refused by policy: that is the task's outcome, not a robots question.
        if (DESTINATION_REFUSALS.has(f.category)) {
          await this.#settle(task, "failed", { error: { category: f.category, message: `robots.txt: ${f.message}`, retryable: false } }, info.attempt);
          return;
        }
        if (f.retryable && !info.lastAttempt) throw new RetryableTaskError(`robots.txt ${f.category}: ${f.message}`);
      }
      if (!paths.every((p) => isAllowed(robots, p))) {
        await this.#settle(task, "skipped", { error: { category: robots.status === "unreachable" ? "robots-unreachable" : "robots-disallowed", message: robots.status === "unreachable" ? `robots.txt unreachable (${robots.failure?.category ?? "unknown"}); treated as disallow` : "robots.txt does not allow this retrieval", retryable: false } }, info.attempt);
        return;
      }
    }
    try {
      if (task.kind === "appport") await this.#executeAppPort(task, run, viewer, info);
      else await this.#executeDocument(task, run, viewer, info);
    } catch (error) {
      if (error instanceof RetryableTaskError) throw error;
      // An unexpected error (a bug, a store failure): retry it through the job, but if it is
      // the last attempt record it as dead-lettered with the evidence we have.
      if (info.lastAttempt) {
        await this.#settle(task, "dead-letter", { error: { category: "internal-error", message: (error as Error).message?.slice(0, 500) ?? String(error), retryable: false } }, info.attempt);
        return;
      }
      throw error;
    }
  }

  async #cacheEntry(run: DiscoveryRun, url: string): Promise<CacheEntry | null> {
    return (await this.#db.collection(CACHE).get(`rc_${digest(scopeKeyOf(run.visibility), url)}`)) as CacheEntry | null;
  }

  /** Record retrievability of a known resource. Never creates a resource. */
  async #recordRetrieval(
    task: DiscoveryTask,
    run: DiscoveryRun,
    primary: { resourceType: ResourceType; identifiers: IdentifierInput[] } | undefined,
    value: Record<string, unknown>,
    observedAt: string,
    authority: Authority = retrievedAuthority(task.url),
  ): Promise<string | undefined> {
    primary = bind(primary, authority);
    if (!primary?.identifiers.length) return undefined;
    const input: ObservationInput = {
      source: { kind: "crawler", id: CRAWLER_ID, adapter: "retrieval", adapterVersion: "0.1.0", originalId: task.url },
      network: run.network,
      visibility: run.visibility,
      resourceType: primary.resourceType,
      identifiers: primary.identifiers,
      basis: "observed",
      observedAt,
      statements: [{ predicate: "retrieval", value }],
      idempotencyKey: `${task.id}:retrieval`,
      discovery: { runId: run.id, taskId: task.id, rule: task.rule, depth: task.depth, ...(task.discoveredFrom ? { discoveredFrom: task.discoveredFrom } : {}) },
    };
    try {
      const r = await this.ledger.observe(input, { requireExisting: true, authority });
      return r.resourceId;
    } catch (error) {
      if (error instanceof LedgerError && error.code === "NOT_FOUND") return undefined;
      throw error;
    }
  }

  async #failRetrieval(task: DiscoveryTask, run: DiscoveryRun, r: RetrievalFailure, info: { lastAttempt: boolean; attempt: number }, extra: TaskOutcome = {}): Promise<void> {
    const retryable = isRetryable(r.category);
    if (retryable && !info.lastAttempt) throw new RetryableTaskError(`${r.category}: ${r.message}`);
    // Terminal, or retries exhausted: say so on the resource we already know, if any.
    const cached = await this.#cacheEntry(run, task.url);
    const resourceId = await this.#recordRetrieval(task, run, cached?.primary, { ok: false, url: task.url, category: r.category, ...(r.status ? { status: r.status } : {}) }, r.completedAt);
    await this.#settle(
      task,
      retryable ? "dead-letter" : r.category === "not-found" || r.category === "gone" ? "absent" : "failed",
      { ...extra, retrieval: summarize(r, task.adapter ?? "appport"), error: { category: r.category, message: r.message, ...(r.status ? { status: r.status } : {}), retryable }, ...(resourceId ? { resourceIds: [resourceId] } : {}) },
      info.attempt,
    );
  }

  async #storeOriginal(body: Uint8Array, hash: string, mediaType: string | undefined, url: string): Promise<string | undefined> {
    if (body.byteLength > 1024 * 1024) return undefined;
    const id = `doc_${hash.replace(/^sha256:/, "")}`;
    const existing = await this.#db.collection(DOCS).get(id);
    if (!existing) {
      try {
        await this.#db.collection(DOCS).insert(
          { id, hash, mediaType: mediaType ?? null, bytes: body.byteLength, firstUrl: url, firstSeenAt: this.#now().toISOString(), base64: Buffer.from(body).toString("base64") },
          id,
          { requireAbsent: true },
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
      }
    }
    return `evidence:${id}`;
  }

  /** The stored original document, if it was retained. */
  async originalDocument(ref: string): Promise<{ mediaType?: string; body: Uint8Array } | null> {
    const id = ref.replace(/^evidence:/, "");
    const rec = (await this.#db.collection(DOCS).get(id)) as { mediaType?: string; base64: string } | null;
    return rec ? { ...(rec.mediaType ? { mediaType: rec.mediaType } : {}), body: new Uint8Array(Buffer.from(rec.base64, "base64")) } : null;
  }

  async #executeDocument(task: DiscoveryTask, run: DiscoveryRun, viewer: Viewer, info: { lastAttempt: boolean; attempt: number }): Promise<void> {
    const adapter = DOCUMENT_ADAPTERS[task.adapter!]!;
    const cached = await this.#cacheEntry(run, task.url);
    const r = await this.#retriever.retrieve({
      url: task.url,
      network: run.network,
      accept: adapter.accept,
      ...(run.policy.sameOriginRedirects ? { limits: { sameOriginRedirects: true } } : {}),
      ...(cached?.etag || cached?.lastModified ? { conditional: { ...(cached.etag ? { etag: cached.etag } : {}), ...(cached.lastModified ? { lastModified: cached.lastModified } : {}) } } : {}),
    });
    if (!r.ok) {
      if ((r.category === "not-found" || r.category === "gone") && task.fallbackUrl && run.policy.followUps.includes("a2a-card-legacy")) {
        const fb = await this.#addTask(run.id, { kind: "document", url: task.fallbackUrl, adapter: task.adapter!, rule: "follow:a2a-card-legacy", depth: task.depth, discoveredFrom: task.url });
        return this.#failRetrieval(task, run, r, info, { followUps: [{ rule: "a2a-card-legacy", url: task.fallbackUrl, accepted: fb.accepted, ...(fb.reason ? { reason: fb.reason } : {}) }] });
      }
      return this.#failRetrieval(task, run, r, info);
    }
    if (r.notModified) {
      const resourceId = await this.#recordRetrieval(task, run, cached?.primary, { ok: true, url: task.url, status: 304, notModified: true, contentHash: cached?.contentHash, ...(r.url !== task.url ? { finalUrl: r.url } : {}) }, r.completedAt, retrievedAuthority(r.url));
      await this.#settle(task, "not-modified", { retrieval: summarize(r, adapter.id), ...(resourceId ? { resourceIds: [resourceId] } : {}) }, info.attempt);
      return;
    }

    const contentRef = adapter.retainOriginal && run.policy.retainOriginals ? await this.#storeOriginal(r.body, r.contentHash!, r.mediaType, r.url) : undefined;
    const context: DocumentContext = {
      url: r.url,
      network: run.network,
      visibility: run.visibility,
      observedAt: r.completedAt,
      origin: { kind: "retrieved", sourceKind: task.adapter === "mcp-registry" ? "directory" : "crawler", sourceId: task.adapter === "mcp-registry" ? `mcp-registry:${new URL(r.url).host}` : CRAWLER_ID },
      content: { hash: r.contentHash!, ...(r.mediaType ? { mediaType: r.mediaType } : {}), bytes: r.bytes, ...(contentRef ? { ref: contentRef } : {}) },
      discovery: { runId: run.id, taskId: task.id, rule: task.rule, depth: task.depth, ...(task.discoveredFrom ? { discoveredFrom: task.discoveredFrom } : {}) },
      ...(r.mediaType ? { mediaType: r.mediaType } : {}),
    };
    let output: AdapterOutput;
    try {
      output = adapter.parse(r.body, context);
    } catch (error) {
      output = { status: "invalid", observations: [], followUps: [], findings: [{ severity: "error", code: "adapter.exception", message: (error as Error).message.slice(0, 300) }] };
    }
    await this.#recordOutput(task, run, viewer, output, r, adapter, contentRef, cached, info, undefined, retrievedAuthority(r.url));
  }

  async #recordOutput(
    task: DiscoveryTask,
    run: DiscoveryRun,
    viewer: Viewer,
    output: AdapterOutput & { verifications?: AppPortVerification[] },
    r: RetrievalResult & { ok: true },
    adapter: { id: string; version: string },
    contentRef: string | undefined,
    cached: CacheEntry | null,
    info: { attempt: number },
    retrievals: RetrievalResult[] | undefined,
    authority: Authority,
  ): Promise<void> {
    // Only what the content's authority can speak for identifies anything (see Authority).
    output.primary = bind(output.primary, authority);
    const observationIds: string[] = [];
    const resourceIds = new Set<string>();
    let conflicts = 0;
    if (output.status === "invalid") {
      // The descriptor is there but unusable: that is evidence about a known resource.
      const resourceId = await this.#recordRetrieval(task, run, cached?.primary, { ok: false, url: task.url, status: r.status, category: "invalid-document", contentHash: r.contentHash }, r.completedAt, authority);
      await this.#settle(
        task,
        "failed",
        {
          retrieval: summarize(r, adapter.id),
          adapter: { ...adapter, status: output.status },
          findings: output.findings,
          error: { category: "invalid-document", message: output.findings.filter((f) => f.severity === "error").map((f) => f.message).join("; ").slice(0, 500), retryable: false },
          ...(contentRef ? { contentRef } : {}),
          ...(resourceId ? { resourceIds: [resourceId] } : {}),
        },
        info.attempt,
      );
      return;
    }
    // A complete document decides which capabilities its source currently advertises. AppPort has
    // its own rule (#reconcileAppPortCapabilities), keyed to the verified manifest.
    const reconcile = output.status === "parsed" && output.complete === true && !!output.primary && adapter.id !== APPPORT_ADAPTER.id && output.observations[0];
    const sourceKey = reconcile ? `${output.observations[0]!.input.source.kind}:${output.observations[0]!.input.source.id}` : "";
    const before = reconcile ? (await advertisedBy(this.ledger, viewer, output.primary!, sourceKey)).ids : new Set<string>();
    for (const [i, obs] of output.observations.entries()) {
      try {
        const res = await this.ledger.observe({ ...obs.input, idempotencyKey: `${task.id}:${i}` }, { ...(obs.requireExisting ? { requireExisting: true } : {}), authority });
        observationIds.push(res.observationId);
        if (res.resourceId) resourceIds.add(res.resourceId);
        if (res.outcome === "conflict") conflicts++;
      } catch (error) {
        if (error instanceof LedgerError && (error.code === "NOT_FOUND" || error.code === "INVALID_INPUT")) {
          output.findings.push({ severity: "warning", code: `ledger.${error.code.toLowerCase()}`, message: error.message.slice(0, 300), path: `/observations/${i}` });
          continue;
        }
        throw error;
      }
    }
    const lifecycle = reconcile
      ? await reconcileAdvertised({ ledger: this.ledger, viewer, target: output.primary!, sourceKey, before, actor: sourceKey, document: task.url, at: r.completedAt })
      : undefined;
    for (const [i, v] of (output.verifications ?? []).entries()) {
      const id = await this.ledger.findByIdentifier(viewer, v.resourceType, v.identifiers[0]!);
      if (id) await this.ledger.recordVerification({ ...v.record, resourceId: id }, viewer, { idempotencyKey: `${task.id}:v${i}` });
    }
    const primary = output.primary ?? cached?.primary;
    const retrievalRes = await this.#recordRetrieval(
      task,
      run,
      primary,
      { ok: true, url: task.url, status: r.status, contentHash: r.contentHash, ...(r.url !== task.url ? { finalUrl: r.url, ...(originOf(r.url) !== originOf(task.url) ? { crossOriginRedirect: true } : {}) } : {}) },
      r.completedAt,
      authority,
    );
    if (retrievalRes) resourceIds.add(retrievalRes);

    // Follow-ups: only approved rules, within depth, origin and budget.
    const followUps: NonNullable<TaskOutcome["followUps"]> = [];
    for (const f of output.followUps) {
      const proposal = { rule: f.rule, url: f.url };
      if (!run.policy.followUps.includes(f.rule)) {
        followUps.push({ ...proposal, accepted: false, reason: "rule not enabled for this run" });
        continue;
      }
      if (!run.policy.crossOriginFollowUps && new URL(f.url).origin !== new URL(r.url).origin) {
        followUps.push({ ...proposal, accepted: false, reason: "cross-origin follow-ups are disabled" });
        continue;
      }
      if (f.rule === "mcp-registry-page") {
        const pages = (await this.tasks(run.id)).filter((t) => t.adapter === "mcp-registry").length;
        if (pages >= run.policy.maxRegistryPages) {
          followUps.push({ ...proposal, accepted: false, reason: "registry page limit reached" });
          continue;
        }
      }
      const adapterId = f.rule === "openapi-document" ? "openapi" : f.rule === "mcp-registry-page" ? "mcp-registry" : "a2a-agent-card";
      const added = await this.#addTask(run.id, { kind: "document", url: f.url, adapter: adapterId, rule: `follow:${f.rule}`, depth: f.rule === "mcp-registry-page" ? task.depth : task.depth + 1, discoveredFrom: r.url });
      followUps.push({ ...proposal, accepted: added.accepted, ...(added.reason ? { reason: added.reason } : {}) });
    }

    if (output.primary || r.headers.etag || r.headers.lastModified) {
      const id = `rc_${digest(scopeKeyOf(run.visibility), task.url)}`;
      const entry: CacheEntry = {
        id,
        url: task.url,
        scopeKey: scopeKeyOf(run.visibility),
        ...(r.headers.etag ? { etag: r.headers.etag } : {}),
        ...(r.headers.lastModified ? { lastModified: r.headers.lastModified } : {}),
        ...(r.contentHash ? { contentHash: r.contentHash } : {}),
        ...(primary ? { primary } : {}),
        updatedAt: this.#now().toISOString(),
      };
      await this.#db.collection(CACHE).insert(entry, id);
    }
    await this.#settle(
      task,
      output.status === "empty" && observationIds.length === 0 ? "absent" : "succeeded",
      {
        retrieval: summarize(r, adapter.id),
        ...(retrievals ? { retrievals: retrievals.map((x) => summarize(x, adapter.id)) } : {}),
        adapter: { ...adapter, status: output.status },
        ...(output.protocol ? { protocol: output.protocol } : {}),
        findings: output.findings,
        observationIds,
        resourceIds: [...resourceIds],
        ...(conflicts ? { conflicts } : {}),
        ...(lifecycle && (lifecycle.retired.length || lifecycle.reactivated.length || lifecycle.skipped.length) ? { lifecycle } : {}),
        followUps,
        ...(contentRef ? { contentRef } : {}),
      },
      info.attempt,
    );
  }

  async #executeAppPort(task: DiscoveryTask, run: DiscoveryRun, viewer: Viewer, info: { lastAttempt: boolean; attempt: number }): Promise<void> {
    const { result, retrievals, manifest } = await discoverAppPort(task.url, this.#retriever, run.network);
    const first = retrievals[0];
    const last = retrievals.at(-1);
    if (!first || !last) {
      await this.#settle(task, "failed", { error: { category: "appport.no-retrieval", message: result.reasons.join(", "), retryable: false } }, info.attempt);
      return;
    }
    // Not an AppPort application: the well-known document is absent.
    if (result.state === "unavailable" && result.failedAt === "discovery" && (result.status === 404 || result.status === 410)) {
      return this.#failRetrieval(task, run, { ...(last as RetrievalFailure), ok: false, category: "not-found", message: "no /.well-known/appport document", status: result.status }, info);
    }
    if (result.state === "unavailable") {
      const failure: RetrievalFailure = last.ok
        ? { ...last, ok: false, category: result.status && result.status >= 500 ? "server-error" : "client-error", message: result.reasons.join(", "), ...(result.status ? { status: result.status } : {}) } as unknown as RetrievalFailure
        : last;
      return this.#failRetrieval(task, run, failure, info);
    }
    const context: DocumentContext = {
      url: task.url,
      network: run.network,
      visibility: run.visibility,
      observedAt: last.completedAt,
      origin: { kind: "retrieved", sourceKind: "crawler", sourceId: CRAWLER_ID },
      discovery: { runId: run.id, taskId: task.id, rule: task.rule, depth: task.depth },
    };
    const output = appportFromDiscovery(result, context, { ...(manifest !== undefined ? { manifest } : {}), ...(this.#appportTtl !== undefined ? { verificationTtlMs: this.#appportTtl } : {}) });
    // What this origin published before this discovery, read before recording it.
    const before = result.state === "malformed" ? [] : await this.#publishedCapabilities(viewer, result.origin);
    const okRetrieval = (retrievals.find((x) => x.ok) ?? first) as RetrievalResult & { ok: true };
    // The application's authority is its origin, unless a retrieval was redirected elsewhere:
    // then only the origins the documents came from, and the origin's identity is not bound.
    const authority = retrievedAuthority(task.url, ...retrievals.map((x) => x.url));
    await this.#recordOutput(task, run, viewer, output, { ...okRetrieval, ok: true } as never, APPPORT_ADAPTER, undefined, await this.#cacheEntry(run, task.url), info, retrievals, authority.origins!.length === 1 ? authority : { origins: authority.origins!.filter((o) => o !== originOf(task.url)) });
    if (result.state !== "malformed" && result.origin) await this.#reconcileAppPortCapabilities(viewer, result, before, context.observedAt);
  }

  /** Ids of the capabilities an AppPort origin currently exposes, as the ledger records it. */
  async #publishedCapabilities(viewer: Viewer, origin: string | undefined): Promise<string[]> {
    if (!origin) return [];
    const serviceId = await this.ledger.findByIdentifier(viewer, "service", { scheme: "appport-origin", value: origin });
    if (!serviceId) return [];
    const view = await this.ledger.describe(serviceId, viewer);
    return view.relationships.outgoing.filter((r) => r.kind === "exposes").map((r) => r.to);
  }

  /**
   * The authoritative manifest decides what an AppPort application currently offers. A
   * capability it no longer publishes is retired (the ledger keeps every record of it); one
   * that comes back is reactivated, but only if this crawler retired it, never a resource a
   * publisher or an operator retired.
   */
  async #reconcileAppPortCapabilities(viewer: Viewer, result: Awaited<ReturnType<typeof discoverAppPort>>["result"], before: string[], at: string): Promise<void> {
    const current = new Set<string>();
    if (result.state !== "not-published") {
      for (const cap of result.capabilities) {
        const id = await this.ledger.findByIdentifier(viewer, "capability", { scheme: "capability-ref", value: appportCapabilityRef(result.origin!, cap.name, cap.version) });
        if (id) current.add(id);
      }
    }
    const reason = result.state === "not-published" ? "the application no longer publishes a public description" : "no longer in the application's published capabilities";
    for (const id of before) {
      if (current.has(id)) continue;
      const view = await this.ledger.describe(id, viewer).catch(() => null);
      if (view?.resource.status === "active") await this.ledger.retire(id, viewer, CRAWLER_ID, `${APPPORT_RETIRE_PREFIX} ${reason} (checked ${at})`);
    }
    for (const id of current) {
      const { events } = await this.ledger.history(id, viewer);
      const last = events.at(-1);
      if (last?.to === "retired" && last.actor === CRAWLER_ID && last.reason?.startsWith(APPPORT_RETIRE_PREFIX)) {
        await this.ledger.reactivate(id, viewer, CRAWLER_ID, `${APPPORT_RETIRE_PREFIX} published again (checked ${at})`);
      }
    }
  }
}

/**
 * Drives due discovery jobs with bounded concurrency and one in-flight retrieval per
 * host. AppPort Services owns the durable queue, leases and retry backoff; this loop
 * only decides what to run next.
 */
export class DiscoveryWorker {
  readonly #service: DiscoveryService;
  readonly #concurrency: number;
  readonly #id: string;
  #active = 0;
  readonly #busyHosts = new Set<string>();

  constructor(service: DiscoveryService, options: { concurrency?: number; workerId?: string } = {}) {
    this.#service = service;
    this.#concurrency = options.concurrency ?? 4;
    this.#id = options.workerId ?? `worker-${randomBytes(4).toString("hex")}`;
  }

  /** Run until every task of the run is settled, or the deadline passes. Returns the final tasks. */
  async drain(runId: string, options: { timeoutMs?: number; pollMs?: number } = {}): Promise<DiscoveryTask[]> {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    const run = await this.#service.getRun(runId);
    if (!run) throw new Error(`run ${runId} not found`);
    const inflight = new Set<Promise<void>>();
    for (;;) {
      const due = await this.#service.jobs.listDueJobs(run.jobTenant);
      for (const job of due) {
        if (this.#active >= this.#concurrency) break;
        const host = (job.payload as { host?: string }).host ?? "";
        if (this.#busyHosts.has(host)) continue;
        this.#busyHosts.add(host);
        this.#active++;
        const p = this.#service.jobs
          .executeJob(run.jobTenant, job.id, this.#id)
          .then(() => undefined)
          .finally(() => {
            this.#active--;
            this.#busyHosts.delete(host);
            inflight.delete(p);
          });
        inflight.add(p);
      }
      const tasks = await this.#service.tasks(runId);
      if (tasks.every((t) => t.status !== "pending") && inflight.size === 0) {
        await this.#complete(runId);
        return tasks;
      }
      if (Date.now() > deadline) {
        await Promise.allSettled([...inflight]);
        return this.#service.tasks(runId);
      }
      if (inflight.size) await Promise.race([...inflight, new Promise((r) => setTimeout(r, options.pollMs ?? 200))]);
      else await new Promise((r) => setTimeout(r, options.pollMs ?? 200));
    }
  }

  async #complete(runId: string): Promise<void> {
    await this.#service.completeIfSettled(runId);
  }
}

/** Count tasks by status. */
export function summarizeRun(tasks: DiscoveryTask[]): Record<TaskStatus, number> {
  const out = { pending: 0, succeeded: 0, "not-modified": 0, absent: 0, failed: 0, "dead-letter": 0, skipped: 0 } as Record<TaskStatus, number>;
  for (const t of tasks) out[t.status]++;
  return out;
}
