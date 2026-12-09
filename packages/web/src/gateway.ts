import { createHash } from "node:crypto";
import { ProviderError, type ProviderHttp, type ProviderPage, type WebQuery, type WebSearchProvider } from "./contract.js";
import { abortError, boundedHttp } from "./http.js";

/**
 * Bounded, isolated calls to one provider.
 *
 * - timeout per attempt and an overall deadline; caller cancellation is honoured;
 * - retries only for errors marked retryable (network, timeout, 429, 5xx), at most
 *   `maxAttempts` in total, with exponential backoff and jitter; a 429 whose Retry-After
 *   is longer than `maxRetryWaitMs` is not retried;
 * - a local token bucket keeps us under the provider's rate limit, and a concurrency cap
 *   bounds in-flight requests; when both are saturated the call fails as `busy`;
 * - a circuit breaker opens after consecutive upstream failures and fails fast until a
 *   trial request succeeds;
 * - responses are cached only as the provider's terms allow (see TransientCache).
 *
 * Nothing here writes to durable storage. Provider output lives in memory for the length
 * of a request, plus the cache period the terms allow.
 */

export interface GatewayOptions {
  /** Per-attempt timeout. Default 8000 ms. */
  timeoutMs?: number;
  /** Total attempts, first included. Default 2. */
  maxAttempts?: number;
  /** Base backoff. Default 250 ms. */
  backoffMs?: number;
  /** Longest Retry-After we will wait for before retrying. Default 2000 ms. */
  maxRetryWaitMs?: number;
  /** Concurrent upstream requests. Default 4. */
  concurrency?: number;
  /** Requests per second we allow ourselves (should be below the plan's limit). Default 1. */
  ratePerSecond?: number;
  /** Bucket size for bursts. Default = ratePerSecond. */
  burst?: number;
  /** How long a call may wait for a token or a slot before failing as busy. Default 2000 ms. */
  maxQueueWaitMs?: number;
  /** Consecutive upstream failures that open the circuit. Default 5. */
  breakerThreshold?: number;
  /** How long the circuit stays open. Default 30 s. */
  breakerOpenMs?: number;
  /** Operator-configured price, for estimated cost in usage records. Not an invoice. */
  priceUsdPerRequest?: number;
  /** Maximum cache entries (when the terms allow caching). Default 1000. */
  cacheEntries?: number;
  http?: ProviderHttp;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export type GatewayOutcome =
  | { ok: true; page: ProviderPage; attempts: number; durationMs: number; cached: boolean }
  | { ok: false; error: ProviderError; attempts: number; durationMs: number };

export interface GatewayState {
  provider: string;
  circuit: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  openUntil?: string;
  inFlight: number;
  cacheEntries: number;
}

const BREAKER_CATEGORIES = new Set(["upstream-error", "network-error", "timeout", "invalid-response", "response-too-large"]);

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Responses kept in memory only, for at most the provider's permitted period, and keyed by
 * the caller's cache partition unless the terms allow sharing across customers.
 */
export class TransientCache {
  readonly #entries = new Map<string, { expires: number; page: ProviderPage }>();
  constructor(
    readonly ttlMs: number,
    readonly maxEntries: number,
    private readonly now: () => number,
  ) {}
  get size(): number {
    return this.#entries.size;
  }
  get(key: string): ProviderPage | undefined {
    if (this.ttlMs <= 0) return undefined;
    const e = this.#entries.get(key);
    if (!e) return undefined;
    if (e.expires <= this.now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return e.page;
  }
  set(key: string, page: ProviderPage): void {
    if (this.ttlMs <= 0) return;
    this.#entries.set(key, { expires: this.now() + this.ttlMs, page });
    while (this.#entries.size > this.maxEntries) this.#entries.delete(this.#entries.keys().next().value!);
  }
  /** Drop everything (provider removed, terms changed, deletion request). */
  clear(): void {
    this.#entries.clear();
  }
  /** Drop every entry containing a URL (deletion request for one page). */
  forgetUrl(url: string): number {
    let n = 0;
    for (const [k, e] of this.#entries) {
      if (e.page.results.some((r) => r.url === url || r.providerUrl === url)) {
        this.#entries.delete(k);
        n++;
      }
    }
    return n;
  }
}

export class ProviderGateway {
  readonly provider: WebSearchProvider;
  readonly cache: TransientCache;
  readonly #o: Required<Omit<GatewayOptions, "http" | "priceUsdPerRequest">> & { priceUsdPerRequest?: number };
  readonly #http: ProviderHttp;
  #tokens: number;
  #tokensAt: number;
  #inFlight = 0;
  #failures = 0;
  #openUntil = 0;
  #trialInFlight = false;

  constructor(provider: WebSearchProvider, options: GatewayOptions = {}) {
    this.provider = provider;
    const now = options.now ?? Date.now;
    this.#o = {
      timeoutMs: options.timeoutMs ?? 8000,
      maxAttempts: Math.max(1, Math.min(options.maxAttempts ?? 2, 4)),
      backoffMs: options.backoffMs ?? 250,
      maxRetryWaitMs: options.maxRetryWaitMs ?? 2000,
      concurrency: Math.max(1, options.concurrency ?? 4),
      ratePerSecond: options.ratePerSecond ?? 1,
      burst: options.burst ?? Math.max(1, options.ratePerSecond ?? 1),
      maxQueueWaitMs: options.maxQueueWaitMs ?? 2000,
      breakerThreshold: options.breakerThreshold ?? 5,
      breakerOpenMs: options.breakerOpenMs ?? 30_000,
      cacheEntries: options.cacheEntries ?? 1000,
      now,
      sleep: options.sleep ?? defaultSleep,
      random: options.random ?? Math.random,
      ...(options.priceUsdPerRequest !== undefined ? { priceUsdPerRequest: options.priceUsdPerRequest } : {}),
    };
    this.#http = options.http ?? boundedHttp();
    this.#tokens = this.#o.burst;
    this.#tokensAt = now();
    const terms = provider.descriptor.retention;
    this.cache = new TransientCache(Math.max(0, terms.cacheSeconds) * 1000, this.#o.cacheEntries, now);
  }

  state(): GatewayState {
    const now = this.#o.now();
    const circuit = this.#openUntil > now ? "open" : this.#failures >= this.#o.breakerThreshold ? "half-open" : "closed";
    return {
      provider: this.provider.descriptor.id,
      circuit,
      consecutiveFailures: this.#failures,
      ...(this.#openUntil > now ? { openUntil: new Date(this.#openUntil).toISOString() } : {}),
      inFlight: this.#inFlight,
      cacheEntries: this.cache.size,
    };
  }

  /** The cache key: the normalized query, plus the caller's partition unless sharing is allowed. */
  cacheKey(query: WebQuery, partition: string): string {
    const shared = this.provider.descriptor.retention.shareAcrossCustomers;
    const canonical = JSON.stringify([
      query.q.trim().replace(/\s+/g, " "),
      query.limit,
      query.offset ?? 0,
      query.country ?? "",
      query.language ?? "",
      [...(query.includeDomains ?? [])].sort(),
      [...(query.excludeDomains ?? [])].sort(),
      query.freshness ?? "",
      query.safeSearch ?? "",
    ]);
    return createHash("sha256").update(`${shared ? "*" : partition}\u0000${canonical}`).digest("hex");
  }

  async search(query: WebQuery, options: { partition: string; signal?: AbortSignal }): Promise<GatewayOutcome> {
    const started = this.#o.now();
    const elapsed = () => this.#o.now() - started;
    const key = this.cacheKey(query, options.partition);
    const hit = this.cache.get(key);
    if (hit) return { ok: true, page: { ...hit, usage: { requests: 0 } }, attempts: 0, durationMs: elapsed(), cached: true };

    let attempts = 0;
    let requests = 0;
    for (;;) {
      if (options.signal?.aborted) return { ok: false, error: abortError(options.signal), attempts, durationMs: elapsed() };
      const gate = this.#admit();
      if (gate) return { ok: false, error: gate, attempts, durationMs: elapsed() };
      const slot = await this.#acquire(options.signal);
      if (slot) return { ok: false, error: slot, attempts, durationMs: elapsed() };
      attempts++;
      requests++;
      const timeout = AbortSignal.timeout(this.#o.timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        const page = await this.provider.search(query, { http: this.#http, signal });
        this.#succeeded();
        const usage = { ...page.usage, requests };
        if (this.#o.priceUsdPerRequest !== undefined) usage.estimatedCostUsd = Math.round(requests * this.#o.priceUsdPerRequest * 1e6) / 1e6;
        const final = { ...page, usage };
        this.cache.set(key, final);
        return { ok: true, page: final, attempts, durationMs: elapsed(), cached: false };
      } catch (e) {
        const err = e instanceof ProviderError ? e : signal.aborted ? abortError(signal) : new ProviderError("invalid-response", `adapter failed: ${(e as Error)?.message?.slice(0, 200) ?? "unknown"}`);
        // Caller cancellation is not a provider failure.
        if (err.category !== "cancelled") this.#failed(err);
        const wait = this.#retryDelay(err, attempts);
        if (wait === undefined || options.signal?.aborted) return { ok: false, error: err, attempts, durationMs: elapsed() };
        try {
          await this.#o.sleep(wait, options.signal);
        } catch (abort) {
          return { ok: false, error: abort as ProviderError, attempts, durationMs: elapsed() };
        }
      } finally {
        this.#inFlight--;
      }
    }
  }

  #retryDelay(err: ProviderError, attempts: number): number | undefined {
    if (!err.retryable || attempts >= this.#o.maxAttempts) return undefined;
    if (this.#openUntil > this.#o.now()) return undefined;
    const after = err.options.retryAfterMs;
    if (after !== undefined) return after <= this.#o.maxRetryWaitMs ? after : undefined;
    const base = this.#o.backoffMs * 2 ** (attempts - 1);
    return Math.round(base + base * 0.5 * this.#o.random());
  }

  /** Circuit check. Half-open admits one trial request at a time. */
  #admit(): ProviderError | undefined {
    const now = this.#o.now();
    if (this.#openUntil > now) return new ProviderError("circuit-open", `${this.provider.descriptor.name} is failing; calls are paused until ${new Date(this.#openUntil).toISOString()}`, { retryAfterMs: this.#openUntil - now });
    if (this.#failures >= this.#o.breakerThreshold) {
      if (this.#trialInFlight) return new ProviderError("circuit-open", `${this.provider.descriptor.name} is recovering; one trial request is in progress`);
      this.#trialInFlight = true;
    }
    return undefined;
  }

  async #acquire(signal?: AbortSignal): Promise<ProviderError | undefined> {
    const deadline = this.#o.now() + this.#o.maxQueueWaitMs;
    for (;;) {
      this.#refill();
      if (this.#inFlight < this.#o.concurrency && this.#tokens >= 1) {
        this.#tokens -= 1;
        this.#inFlight++;
        return undefined;
      }
      const wait = this.#tokens >= 1 ? 25 : Math.ceil(((1 - this.#tokens) / this.#o.ratePerSecond) * 1000);
      if (this.#o.now() + wait > deadline) {
        this.#trialInFlight = false;
        return new ProviderError("busy", "this server's provider rate or concurrency limit is reached; try again shortly", { retryable: true, retryAfterMs: wait });
      }
      try {
        await this.#o.sleep(Math.min(wait, 250), signal);
      } catch (e) {
        this.#trialInFlight = false;
        return e as ProviderError;
      }
    }
  }

  #refill(): void {
    const now = this.#o.now();
    this.#tokens = Math.min(this.#o.burst, this.#tokens + ((now - this.#tokensAt) / 1000) * this.#o.ratePerSecond);
    this.#tokensAt = now;
  }

  #succeeded(): void {
    this.#failures = 0;
    this.#openUntil = 0;
    this.#trialInFlight = false;
  }

  #failed(err: ProviderError): void {
    const wasTrial = this.#trialInFlight;
    this.#trialInFlight = false;
    if (!BREAKER_CATEGORIES.has(err.category)) return;
    this.#failures++;
    if (wasTrial || this.#failures >= this.#o.breakerThreshold) this.#openUntil = this.#o.now() + this.#o.breakerOpenMs;
  }
}
