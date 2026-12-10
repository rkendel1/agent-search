import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createFeltDB } from "@feltdb/core";
import { createServices } from "@appport/services";
import { BrowserRuntime } from "@appport/search-browser";
import { ResourceLedger } from "@appport/search-core";
import { IndexProjector, IndexReader, SearchApi, readState } from "@appport/search-index";
import { DiscoveryService, FederationFeed, FederationService, FileKeyCustody, MemoryKeyCustody, readSignature, PublicationService, PublishingService, VerificationService } from "@appport/search-ingest";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { BRAVE_TERMS_VERSION, ProviderGateway, boundedHttp, braveProvider, type ProviderHttp, type WebSearchProvider } from "@appport/search-web";
import { KeyManager, OPERATOR_ID, APPLICATION_ID, localPolicyAuthorizer, searchExtension } from "./authority.js";
import type { SearchConfig } from "./config.js";
import { checkFileStorage } from "./storage-guard.js";
import { RateLimiter, UsageRecorder } from "./limits.js";
import { mcpRegistryProvider, type SearchProvider } from "./providers.js";

export type Log = (event: string, fields?: Record<string, unknown>) => void;

/** JSON lines on stderr. Callers never pass secrets; key ids and prefixes only. */
export function jsonLogger(level: SearchConfig["log"], stream: NodeJS.WritableStream = process.stderr): Log {
  if (level === "silent") return () => {};
  return (event, fields = {}) => {
    if (level !== "debug" && event.startsWith("debug.")) return;
    stream.write(JSON.stringify({ t: new Date().toISOString(), event, ...fields }) + "\n");
  };
}

const WORKERS = "search_workers";
const REQUESTS = "search_index_requests";

export interface RuntimeOptions {
  /** Replace the web retriever (tests use a fixture destination policy). */
  retriever?: Retriever;
  /** Replace the configured providers. */
  providers?: SearchProvider[];
  log?: Log;
  now?: () => Date;
  /** Replace the configured web search provider (tests use a fixture adapter or endpoint). */
  webProvider?: WebSearchProvider;
  /** Transport for the web provider (tests allow a loopback endpoint). */
  webHttp?: ProviderHttp;
  /** Publication limits (tests shorten intervals). */
  publicationLimits?: ConstructorParameters<typeof PublicationService>[0]["limits"];
  verificationLimits?: ConstructorParameters<typeof VerificationService>[0]["limits"];
  /** Federation limits (tests shorten intervals and the feed settle window). */
  federationLimits?: ConstructorParameters<typeof FederationService>[0]["limits"];
  /** Where peer credentials are read from (default: the process environment). */
  federationEnv?: (name: string) => string | undefined;
}

/** Why web search is or is not available, without revealing any credential. */
export interface WebStatus {
  enabled: boolean;
  provider?: string;
  reason?: string;
  terms?: { version: string; commercialUse: string; storage: string };
}

/** Build the web gateway from config: all of provider, credential and terms acknowledgement are required. */
function webGateway(config: SearchConfig, options: RuntimeOptions): { gateway?: ProviderGateway; status: WebStatus } {
  const w = config.web;
  const gatewayOptions = {
    timeoutMs: w.timeoutMs,
    ratePerSecond: w.ratePerSecond,
    concurrency: w.concurrency,
    ...(w.priceUsdPerRequest !== undefined ? { priceUsdPerRequest: w.priceUsdPerRequest } : {}),
    http: options.webHttp ?? boundedHttp(),
  };
  const describe = (p: WebSearchProvider, version: string): WebStatus => ({
    enabled: true,
    provider: p.descriptor.id,
    terms: { version, commercialUse: p.descriptor.retention.commercialUse, storage: p.descriptor.retention.durableStorage ? "durable" : "transient" },
  });
  if (options.webProvider) return { gateway: new ProviderGateway(options.webProvider, gatewayOptions), status: describe(options.webProvider, "test-provider") };
  if (!w.provider) return { status: { enabled: false, reason: "no web search provider is configured (APPPORT_SEARCH_WEB_PROVIDER)" } };
  if (w.termsAcknowledged !== BRAVE_TERMS_VERSION) {
    return { status: { enabled: false, provider: w.provider, reason: `the operator has not acknowledged the reviewed provider terms: set APPPORT_SEARCH_WEB_TERMS_ACK=${BRAVE_TERMS_VERSION} after reading docs/adr/0005-web-search-provider.md` } };
  }
  if (!w.apiKey) return { status: { enabled: false, provider: w.provider, reason: "no provider credential (APPPORT_SEARCH_BRAVE_API_KEY)" } };
  const provider = braveProvider({ apiKey: w.apiKey, ...(w.baseUrl ? { baseUrl: w.baseUrl } : {}) });
  return { gateway: new ProviderGateway(provider, gatewayOptions), status: describe(provider, BRAVE_TERMS_VERSION) };
}

export class SearchRuntime {
  readonly config: SearchConfig;
  readonly db: ReturnType<typeof createFeltDB>;
  readonly ledger: ResourceLedger;
  readonly services: ReturnType<typeof createServices>;
  readonly keys: KeyManager;
  readonly retriever: Retriever;
  readonly discovery: DiscoveryService;
  readonly publishing: PublishingService;
  readonly publications: PublicationService;
  readonly verification: VerificationService;
  /** This installation's export feed and its configured peers. */
  readonly feed: FederationFeed;
  readonly federation: FederationService;
  readonly projector: IndexProjector;
  readonly reader: IndexReader;
  readonly api: SearchApi;
  readonly browser: BrowserRuntime | undefined;
  /** General web search, when configured. Provider output never reaches the ledger, index or usage records. */
  readonly web: ProviderGateway | undefined;
  readonly webStatus: WebStatus;
  readonly usage: UsageRecorder;
  readonly limiter = new RateLimiter();
  readonly providers: ReadonlyMap<string, SearchProvider>;
  readonly log: Log;
  readonly instanceId = `${process.pid}-${randomBytes(3).toString("hex")}`;

  private constructor(config: SearchConfig, options: RuntimeOptions) {
    this.config = config;
    this.log = options.log ?? jsonLogger(config.log);
    if (!config.verifierKey) throw new Error("no API-key verifier key: run `appport-search init` or set APPPORT_SEARCH_VERIFIER_KEY");
    if (config.storage === "memory") {
      this.log("storage.memory", { warning: "in-memory storage: keys, ledger, tasks and index are lost when this process exits. Not for production." });
      this.db = createFeltDB({ namespace: config.namespace, memory: true } as never);
    } else if (config.storage === "remote") {
      this.db = createFeltDB({ namespace: config.namespace, server: { url: config.feltdb!.url, ...(config.feltdb!.token ? { token: config.feltdb!.token } : {}) } } as never);
    } else {
      // Shared access: the API, the worker and CLI commands open the same files.
      checkFileStorage(join(config.dataDir, "feltdb"));
      this.db = createFeltDB({ namespace: config.namespace, path: join(config.dataDir, "feltdb"), access: "shared" } as never);
    }
    this.ledger = new ResourceLedger({ db: this.db as never, ...(options.now ? { now: options.now } : {}) });
    this.services = createServices({
      db: this.db as never,
      application: APPLICATION_ID,
      authorizer: localPolicyAuthorizer(this.db as never, options.now ? { now: options.now } : {}),
      extensions: [searchExtension],
      apiKeyVerifierKey: config.verifierKey,
    } as never);
    this.keys = new KeyManager({ services: this.services, tenant: config.tenant, defaultRequestsPerMinute: config.limits.requestsPerMinute, ...(options.now ? { now: options.now } : {}) });
    this.retriever = options.retriever ?? new Retriever([new WebNetworkAdapter(config.devLoopbackPorts.length ? { policy: new DestinationPolicy({ ports: [80, 443, ...config.devLoopbackPorts], allowCidrs: ["127.0.0.1/32", "::1/128"] }) } : {})]);
    if (config.devLoopbackPorts.length) this.log("retrieval.dev-loopback", { ports: config.devLoopbackPorts, warning: "loopback destinations are reachable; local development only" });
    this.discovery = new DiscoveryService({ ledger: this.ledger, retriever: this.retriever, services: this.services as never, operator: { principalId: OPERATOR_ID, principalType: "operator" }, ...(options.now ? { now: options.now } : {}) });
    this.publishing = new PublishingService({ ledger: this.ledger, services: this.services as never, retriever: this.retriever, ...(options.now ? { now: options.now } : {}) });
    const loopbackOrigins = new Set(config.devLoopbackPorts.flatMap((p) => [`http://127.0.0.1:${p}`, `http://localhost:${p}`, `http://[::1]:${p}`]));
    this.verification = new VerificationService({ ledger: this.ledger, discovery: this.discovery, ...(options.now ? { now: options.now } : {}), ...(options.verificationLimits ? { limits: options.verificationLimits } : {}) });
    this.feed = new FederationFeed({ ledger: this.ledger, custody: config.storage === "memory" ? new MemoryKeyCustody() : new FileKeyCustody(config.federationKeyFile ?? join(config.dataDir, "federation-keys.json")), ...(options.now ? { now: options.now } : {}), ...(options.federationLimits ? { limits: options.federationLimits } : {}), ...(config.networkName ? { networkName: config.networkName } : {}) });
    this.federation = new FederationService({
      ledger: this.ledger,
      retriever: this.retriever,
      verifier: this.verification,
      selfNetworkId: async () => (await this.feed.network()).networkId,
      ...(options.now ? { now: options.now } : {}),
      ...(options.federationLimits ? { limits: options.federationLimits } : {}),
      ...(options.federationEnv ? { env: options.federationEnv } : {}),
    });
    this.publications = new PublicationService({
      feed: this.feed,
      verifier: this.verification,
      ledger: this.ledger,
      publishing: this.publishing,
      discovery: this.discovery,
      retriever: this.retriever,
      ...(options.now ? { now: options.now } : {}),
      ...(options.publicationLimits ? { limits: options.publicationLimits } : {}),
      ...(config.dnsServers.length ? { dnsServers: config.dnsServers } : {}),
      // Plain-http ownership files only for the development loopback ports; everywhere else https.
      insecureOriginAllowed: (origin) => loopbackOrigins.has(origin),
    });
    this.projector = new IndexProjector({ ledger: this.ledger, owner: `projector-${this.instanceId}`, log: this.log, ...(options.now ? { now: options.now } : {}) });
    this.reader = new IndexReader(this.ledger, options.now ? { now: options.now } : {});
    this.api = new SearchApi({
      ledger: this.ledger,
      reader: this.reader,
      projector: this.projector,
      ...(options.now ? { now: options.now } : {}),
      federationPolicy: async () => {
        const p = await this.federation.readerPolicy();
        return { hidden: p.hidden, requireVerified: p.requireVerified, signature: (peerId: string, sig: { kid: string; receivedAt: string } | undefined) => readSignature(p.peers.get(peerId), sig) };
      },
      peerStatus: async (id) => {
        const p = await this.federation.getPeer(id).catch(() => null);
        return p ? { name: p.name, state: p.status.state, enabled: p.enabled, removed: !!p.removedAt, ...(p.status.lastSuccessAt ? { lastSuccessAt: p.status.lastSuccessAt } : {}), ...(p.status.lastAttemptAt ? { lastAttemptAt: p.status.lastAttemptAt } : {}) } : null;
      },
    });
    this.usage = new UsageRecorder(this.db as never, options.now);
    this.providers = new Map((options.providers ?? [mcpRegistryProvider()]).map((p) => [p.id, p]));
    this.browser = config.browser.enabled
      ? new BrowserRuntime({
          retriever: this.retriever,
          robots: (url) => this.discovery.robotsAllows(url),
          allowInteraction: config.browser.interaction,
          concurrency: config.browser.concurrency,
          log: this.log,
        })
      : undefined;
    const web = webGateway(config, options);
    this.web = web.gateway;
    this.webStatus = web.status;
    this.log(web.gateway ? "web.enabled" : "web.disabled", { ...(web.status.provider ? { provider: web.status.provider } : {}), ...(web.status.reason ? { reason: web.status.reason } : {}) });
  }

  static async open(config: SearchConfig, options: RuntimeOptions = {}): Promise<SearchRuntime> {
    const rt = new SearchRuntime(config, options);
    // createServices needs no start step: services are live once constructed.
    return rt;
  }

  /** Ask for an index rebuild: run it here when this process can take the writer lease, else leave it for the worker. */
  async requestRebuild(): Promise<{ accepted: boolean; state: string }> {
    await this.db.collection(REQUESTS).insert({ id: "rebuild", requestedAt: new Date().toISOString() } as never, "rebuild").catch(() => {});
    return { accepted: true, state: "requested" };
  }

  /** Worker heartbeats, newest first. */
  async workerStatus(): Promise<{ workers: { id: string; at: string; startedAt: string; pid: number; stale: boolean }[]; healthy: boolean }> {
    const page = await this.db.query({ collection: WORKERS, limit: 100 } as never);
    const now = Date.now();
    const workers = (page.records as unknown as { id: string; at: string; startedAt: string; pid: number }[])
      .map(({ id, at, startedAt, pid }) => ({ id, at, startedAt, pid, stale: now - Date.parse(at) > 30_000 }))
      .sort((a, b) => b.at.localeCompare(a.at));
    return { workers, healthy: workers.some((w) => !w.stale) };
  }

  async readiness(): Promise<{ ready: boolean; checks: Record<string, { ok: boolean; detail?: string }> }> {
    const checks: Record<string, { ok: boolean; detail?: string }> = {};
    try {
      const state = await readState(this.db as never);
      checks["storage"] = { ok: true };
      checks["index"] = state && state.activeGen > 0 ? { ok: true, detail: `generation ${state.activeGen}` } : { ok: false, detail: state?.rebuild?.state === "building" ? "initial build in progress" : "not built yet (the worker builds it)" };
    } catch (e) {
      checks["storage"] = { ok: false, detail: (e as Error).message.slice(0, 200) };
    }
    if (checks["storage"]?.ok) {
      // Signing: "not-created" is fine (the key is made on first federation use); anything else
      // but "available" means this process cannot sign for its network.
      const st = await this.feed.signingState().catch((e: Error) => ({ state: "unavailable", detail: e.message }));
      checks["signing"] = st.state === "available" || st.state === "not-created" ? { ok: true, detail: st.state } : { ok: false, detail: `${st.state}: ${(st.detail ?? "").slice(0, 300)}` };
    }
    const w = await this.workerStatus().catch(() => ({ healthy: false, workers: [] }));
    checks["worker"] = w.healthy ? { ok: true } : { ok: false, detail: "no worker heartbeat in the last 30 s" };
    return { ready: Object.values(checks).every((c) => c.ok), checks };
  }

  async close(): Promise<void> {
    await this.browser?.close();
    await this.projector.release().catch(() => {});
    await (this.services as unknown as { close?: () => Promise<void> }).close?.().catch(() => {});
    await (this.db as unknown as { close?: () => Promise<void> }).close?.().catch(() => {});
  }
}

/**
 * The durable worker: runs discovery jobs (AppPort Services owns the queue, leases and
 * retry backoff), keeps the index projection current, honours rebuild requests, and
 * writes a heartbeat. Any number may run: job leases and the index writer lease keep
 * work single-owner.
 */
/**
 * Operational-history retention: a pass every 5 minutes per worker, each deleting at most
 * PRUNE_BATCHES x PRUNE_BATCH records of each kind (120 000 an hour), so one tick stays bounded.
 */
const PRUNE_INTERVAL_MS = 5 * 60_000;
const PRUNE_BATCH = 1000;
const PRUNE_BATCHES = 10;

export class SearchWorker {
  readonly #rt: SearchRuntime;
  readonly #id: string;
  readonly #concurrency: number;
  readonly #pollMs: number;
  #running = false;
  #loop: Promise<void> | null = null;
  #wake: (() => void) | null = null;
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #busyHosts = new Set<string>();
  readonly #startedAt = new Date().toISOString();
  #prunedAt = 0;

  constructor(rt: SearchRuntime, options: { concurrency?: number; pollMs?: number } = {}) {
    this.#rt = rt;
    this.#id = `worker-${rt.instanceId}`;
    this.#concurrency = options.concurrency ?? rt.config.worker.concurrency;
    this.#pollMs = options.pollMs ?? rt.config.worker.pollMs;
  }

  get id(): string {
    return this.#id;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#rt.log("worker.started", { worker: this.#id, concurrency: this.#concurrency });
    this.#loop = this.#run();
  }

  /** Stop taking work, let running jobs finish (bounded), release the index lease. */
  async stop(timeoutMs = 20_000): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    this.#wake?.();
    await this.#loop;
    await Promise.race([Promise.allSettled([...this.#inflight]), new Promise((r) => setTimeout(r, timeoutMs))]);
    await this.#rt.projector.release().catch(() => {});
    await this.#rt.db.collection(WORKERS).delete(this.#id).catch(() => {});
    this.#rt.log("worker.stopped", { worker: this.#id, unfinished: this.#inflight.size });
  }

  /** One pass: heartbeat, rebuild requests, jobs, index projection. Exposed for tests. */
  async tick(): Promise<void> {
    const rt = this.#rt;
    const now = new Date().toISOString();
    await rt.db.collection(WORKERS).insert({ id: this.#id, at: now, startedAt: this.#startedAt, pid: process.pid } as never, this.#id);
    const request = await rt.db.collection(REQUESTS).get("rebuild");
    if (request && (await rt.projector.acquire())) {
      await rt.db.collection(REQUESTS).delete("rebuild");
      void rt.projector.rebuild().catch((e) => rt.log("index.rebuild.error", { message: (e as Error).message }));
    }
    for (const run of await rt.discovery.runningRuns(50)) {
      const due = await rt.discovery.jobs.listDueJobs(run.jobTenant);
      for (const job of due) {
        if (this.#inflight.size >= this.#concurrency || !this.#running) break;
        const host = (job.payload as { host?: string }).host ?? "";
        if (this.#busyHosts.has(host)) continue;
        this.#busyHosts.add(host);
        const p = rt.discovery.jobs
          .executeJob(run.jobTenant, job.id, this.#id)
          .catch((e) => rt.log("worker.job-error", { job: job.id, message: (e as Error).message.slice(0, 300) }))
          .finally(() => {
            this.#busyHosts.delete(host);
            this.#inflight.delete(p);
            this.#wake?.();
          });
        this.#inflight.add(p);
      }
      if (!due.length && (await rt.discovery.completeIfSettled(run.id))) rt.log("discovery.run.completed", { run: run.id });
    }
    try {
      const p = await rt.publications.tick();
      if (p.settled || p.started || p.revalidated) rt.log("publications.tick", p);
    } catch (e) {
      rt.log("publications.tick-error", { message: (e as Error).message.slice(0, 300) });
    }
    try {
      const v = await rt.verification.tick();
      if (v.settled || v.started) rt.log("verification.tick", v);
    } catch (e) {
      rt.log("verification.tick-error", { message: (e as Error).message.slice(0, 300) });
    }
    try {
      const f = await rt.federation.tick();
      if (f.synced) rt.log("federation.tick", f);
    } catch (e) {
      rt.log("federation.tick-error", { message: (e as Error).message.slice(0, 300) });
    }
    try {
      await rt.projector.tick();
    } catch (e) {
      rt.log("index.projection.error", { message: (e as Error).message.slice(0, 300) });
    }
    if (Date.now() - this.#prunedAt >= PRUNE_INTERVAL_MS) {
      this.#prunedAt = Date.now();
      await this.prune().catch((e) => rt.log("retention.error", { message: (e as Error).message.slice(0, 300) }));
    }
  }

  /**
   * Retention of operational history (`limits.historyRetentionDays`): usage events and federation
   * sync records older than that are deleted, at most PRUNE_BATCHES x PRUNE_BATCH of each per
   * call. A larger backlog drains over successive passes. Exposed for tests.
   */
  async prune(now = new Date()): Promise<{ usage: number; syncs: number }> {
    const before = new Date(now.getTime() - this.#rt.config.limits.historyRetentionDays * 86_400_000);
    const drain = async (one: () => Promise<number>) => {
      let n = 0;
      for (let b = 0; b < PRUNE_BATCHES; b++) {
        const d = await one();
        n += d;
        if (d < PRUNE_BATCH) break;
      }
      return n;
    };
    const usage = await drain(() => this.#rt.usage.prune(before, PRUNE_BATCH));
    const syncs = await drain(() => this.#rt.federation.pruneSyncs(before, PRUNE_BATCH));
    if (usage || syncs) this.#rt.log("retention.pruned", { usage, syncs, before: before.toISOString() });
    return { usage, syncs };
  }

  async #run(): Promise<void> {
    while (this.#running) {
      try {
        await this.tick();
      } catch (e) {
        this.#rt.log("worker.tick-error", { message: (e as Error).message.slice(0, 300) });
      }
      if (!this.#running) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, this.#pollMs);
        this.#wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.#wake = null;
    }
  }
}
