import { randomBytes } from "node:crypto";
import type { ResourceLedger } from "@appport/search-core";

type Db = ResourceLedger["db"];

/**
 * Abuse controls and usage records.
 *
 * Rate limits are a token bucket per credential, held in this process's memory: with
 * several API processes each enforces its own limit (documented). Budgets that must
 * hold across processes and restarts (ingestion runs, browser inspections per hour)
 * are counted from the durable usage records. Usage records are an append-only log
 * of what each credential did; they are inputs a billing system could read later.
 * There is no billing here.
 */

export class RateLimiter {
  readonly #buckets = new Map<string, { tokens: number; at: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Take one token. Returns 0 when allowed, otherwise the milliseconds until one is available. */
  take(key: string, perMinute: number): number {
    const t = this.#now();
    const b = this.#buckets.get(key) ?? { tokens: perMinute, at: t };
    const refill = ((t - b.at) / 60_000) * perMinute;
    b.tokens = Math.min(perMinute, b.tokens + refill);
    b.at = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.#buckets.set(key, b);
      if (this.#buckets.size > 100_000) this.#buckets.delete(this.#buckets.keys().next().value!);
      return 0;
    }
    this.#buckets.set(key, b);
    return Math.ceil(((1 - b.tokens) / perMinute) * 60_000);
  }
}

export const USAGE = "usage_events";

export interface UsageEvent {
  id: string;
  at: string;
  credentialId: string;
  owner: string;
  tenant: string;
  capability: string;
  outcome: "ok" | "error" | "denied" | "rate-limited";
  errorCode?: string;
  /** Countable units: results returned, retrievals budgeted, browser milliseconds. */
  units: Record<string, number>;
  durationMs: number;
}

export class UsageRecorder {
  readonly #db: Db;
  readonly #now: () => Date;

  constructor(db: Db, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
  }

  async record(event: Omit<UsageEvent, "id" | "at">): Promise<void> {
    const at = this.#now();
    const id = `use_${at.getTime().toString(36)}${randomBytes(5).toString("hex")}`;
    await this.#db.collection(USAGE).insert({ id, at: at.toISOString(), ...event } as never, id, { requireAbsent: true });
  }

  /**
   * Retention: delete usage events recorded before `before`, at most `max` per call. Hourly
   * budgets read only the last hour, so any retention of a day or more leaves them unchanged.
   * Returns how many were deleted.
   */
  async prune(before: Date, max = 1000): Promise<number> {
    const page = (await this.#db.query({ collection: USAGE, where: [{ field: "at", lt: before.toISOString() }], limit: Math.max(1, Math.min(max, 5000)) } as never)) as unknown as { records: { id: string }[] };
    for (const r of page.records) await this.#db.collection(USAGE).delete(r.id);
    return page.records.length;
  }

  /** Successful uses of a capability by a credential since a time (bounded scan). */
  async count(credentialId: string, capability: string, since: Date): Promise<number> {
    let n = 0;
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await this.#db.query({
        collection: USAGE,
        where: [
          { field: "credentialId", eq: credentialId },
          { field: "capability", eq: capability },
          { field: "at", gte: since.toISOString() },
        ],
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      } as never);
      n += (page.records as unknown as UsageEvent[]).filter((e) => e.outcome === "ok").length;
      if (page.exhausted || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return n;
  }

  /** Usage per credential and capability over a window, for operators. */
  async summary(since: Date, limit = 10_000): Promise<{ credentialId: string; owner: string; capability: string; ok: number; denied: number; rateLimited: number; errors: number; units: Record<string, number> }[]> {
    const rows = new Map<string, { credentialId: string; owner: string; capability: string; ok: number; denied: number; rateLimited: number; errors: number; units: Record<string, number> }>();
    let cursor: string | undefined;
    let seen = 0;
    while (seen < limit) {
      const page = await this.#db.query({ collection: USAGE, where: [{ field: "at", gte: since.toISOString() }], limit: 1000, ...(cursor ? { cursor } : {}) } as never);
      for (const e of page.records as unknown as UsageEvent[]) {
        seen++;
        const k = `${e.credentialId}\u0000${e.capability}`;
        const r = rows.get(k) ?? { credentialId: e.credentialId, owner: e.owner, capability: e.capability, ok: 0, denied: 0, rateLimited: 0, errors: 0, units: {} };
        if (e.outcome === "ok") r.ok++;
        else if (e.outcome === "denied") r.denied++;
        else if (e.outcome === "rate-limited") r.rateLimited++;
        else r.errors++;
        for (const [u, v] of Object.entries(e.units ?? {})) r.units[u] = (r.units[u] ?? 0) + v;
        rows.set(k, r);
      }
      if (page.exhausted || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return [...rows.values()].sort((a, b) => a.credentialId.localeCompare(b.credentialId) || a.capability.localeCompare(b.capability));
  }
}
