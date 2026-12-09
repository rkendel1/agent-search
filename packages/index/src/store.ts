import { randomBytes } from "node:crypto";
import type { ResourceLedger } from "@appport/search-core";
import { INDEX_FORMAT, projectResource, type IndexDoc } from "./projection.js";

/**
 * Durable, rebuildable projection of the ledger.
 *
 *   search_docs         one document per (generation, resource); tombstones for removals
 *   search_index_state  the active generation, format, projection cursor, rebuild status, writer lease
 *
 * Only the lease holder (the projector) writes. Readers load the active generation and
 * follow changes by `indexedAt`. Deleting every index record and rebuilding from the
 * ledger yields the same documents: the index is never authoritative.
 */

export const DOCS = "search_docs";
export const STATE = "search_index_state";
const STATE_ID = "state";
/** Changes are re-read this far back, so writes committed slightly out of order across processes are not missed. */
export const LOOKBACK_MS = 10_000;
const LEASE_MS = 30_000;

type Db = ResourceLedger["db"];

export interface StoredDoc extends IndexDoc {
  id: string;
  gen: number;
  indexedAt: string;
  deleted?: boolean;
}

export interface RebuildStatus {
  gen: number;
  state: "building" | "completed" | "failed";
  startedAt: string;
  completedAt?: string;
  resources: number;
  indexed: number;
  error?: string;
}

export interface IndexState {
  id: string;
  format: number;
  activeGen: number;
  /** Changes up to here (minus LOOKBACK_MS) are reflected in the active generation. */
  projectedThrough: string;
  updatedAt: string;
  rebuild?: RebuildStatus;
  lease?: { owner: string; expiresAt: string };
  lastError?: { at: string; message: string };
}

const docId = (gen: number, resourceId: string) => `d${gen}_${resourceId}`;
const strip = <T>(r: unknown): T => {
  const { __version: _v, __versionToken: _t, ...rest } = r as Record<string, unknown>;
  return rest as T;
};

export async function readState(db: Db): Promise<(IndexState & { __version?: number }) | null> {
  return (await db.collection(STATE).get(STATE_ID)) as (IndexState & { __version?: number }) | null;
}

export async function* docsOf(db: Db, gen: number, since?: string): AsyncGenerator<StoredDoc> {
  let cursor: string | undefined;
  for (;;) {
    const page = await db.query({
      collection: DOCS,
      where: [{ field: "gen", eq: gen }, ...(since ? [{ field: "indexedAt", gte: since }] : [])],
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    } as never);
    for (const r of page.records) yield strip<StoredDoc>(r);
    if (page.exhausted || !page.nextCursor) return;
    cursor = page.nextCursor;
  }
}

export interface ProjectorOptions {
  ledger: ResourceLedger;
  owner?: string;
  now?: () => Date;
  log?: (event: string, fields?: Record<string, unknown>) => void;
}

/** The single writer of the index. */
export class IndexProjector {
  readonly #ledger: ResourceLedger;
  readonly #db: Db;
  readonly #owner: string;
  readonly #now: () => Date;
  readonly #log: NonNullable<ProjectorOptions["log"]>;
  #rebuilding: Promise<RebuildStatus> | null = null;

  constructor(options: ProjectorOptions) {
    this.#ledger = options.ledger;
    this.#db = options.ledger.db;
    this.#owner = options.owner ?? `projector-${randomBytes(4).toString("hex")}`;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? (() => {});
  }

  /** Take or renew the writer lease. False if another live projector holds it. */
  async acquire(): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const state = await readState(this.#db);
      const now = this.#now();
      const lease = { owner: this.#owner, expiresAt: new Date(now.getTime() + LEASE_MS).toISOString() };
      if (state?.lease && state.lease.owner !== this.#owner && state.lease.expiresAt > now.toISOString()) return false;
      try {
        if (!state) {
          const fresh: IndexState = { id: STATE_ID, format: INDEX_FORMAT, activeGen: 0, projectedThrough: new Date(0).toISOString(), updatedAt: now.toISOString(), lease };
          await this.#db.collection(STATE).insert(fresh, STATE_ID, { requireAbsent: true });
        } else {
          await this.#db.transaction(async (tx) => {
            tx.collection(STATE).set(STATE_ID, { ...strip<IndexState>(state), lease }, { ifVersion: state.__version } as never);
          });
        }
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
      }
    }
    return false;
  }

  async release(): Promise<void> {
    const state = await readState(this.#db);
    if (state?.lease?.owner !== this.#owner) return;
    await this.#patchState({ lease: undefined });
  }

  async #patchState(changes: Partial<IndexState>): Promise<IndexState> {
    for (;;) {
      const state = await readState(this.#db);
      if (!state) throw new Error("index state missing");
      if (state.lease && state.lease.owner !== this.#owner && state.lease.expiresAt > this.#now().toISOString()) throw new Error("index writer lease lost");
      const next = { ...strip<IndexState>(state), ...changes, updatedAt: this.#now().toISOString() };
      for (const [k, v] of Object.entries(next)) if (v === undefined) delete (next as Record<string, unknown>)[k];
      try {
        await this.#db.transaction(async (tx) => {
          tx.collection(STATE).set(STATE_ID, next, { ifVersion: state.__version } as never);
        });
        return next;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
      }
    }
  }

  /** Project one resource into a generation. Returns what happened. */
  async #apply(gen: number, resourceId: string): Promise<"written" | "unchanged" | "removed" | "absent"> {
    const doc = await projectResource(this.#ledger, resourceId);
    const id = docId(gen, resourceId);
    const existing = (await this.#db.collection(DOCS).get(id)) as StoredDoc | null;
    const indexedAt = this.#now().toISOString();
    if (!doc) {
      if (!existing || existing.deleted) return "absent";
      await this.#db.collection(DOCS).insert({ id, gen, resourceId, scopeKey: existing.scopeKey, deleted: true, indexedAt } as never, id);
      return "removed";
    }
    if (existing && !existing.deleted && existing.hash === doc.hash) return "unchanged";
    await this.#db.collection(DOCS).insert({ ...doc, id, gen, indexedAt } as never, id);
    return "written";
  }

  /**
   * Apply ledger changes since the cursor to the active generation (and to a
   * generation being rebuilt). Idempotent: re-applying a change rewrites nothing.
   */
  async tick(): Promise<{ changes: number; written: number; removed: number; held: boolean }> {
    if (!(await this.acquire())) return { changes: 0, written: 0, removed: 0, held: false };
    const state = (await readState(this.#db))!;
    const current = state.activeGen > 0 && state.format === INDEX_FORMAT;
    if (!current && !this.#rebuilding) {
      // No usable generation yet (first start, or the projection format changed): build one.
      this.#log(state.activeGen === 0 ? "index.initial-build" : "index.format-mismatch", { stored: state.format, expected: INDEX_FORMAT });
      void this.rebuild().catch(() => {});
      return { changes: 0, written: 0, removed: 0, held: true };
    }
    const tickStart = this.#now();
    const since = new Date(Math.max(0, Date.parse(state.projectedThrough) - LOOKBACK_MS)).toISOString();
    const targets = new Set<number>();
    if (current) targets.add(state.activeGen);
    // Only the process that is rebuilding (it holds the lease) writes into the new generation.
    if (this.#rebuilding && state.rebuild?.state === "building") targets.add(state.rebuild.gen);
    if (targets.size === 0) return { changes: 0, written: 0, removed: 0, held: true };
    let changes = 0;
    let written = 0;
    let removed = 0;
    let cursor: string | undefined;
    const seen = new Set<string>();
    try {
      for (;;) {
        const page = await this.#ledger.changesSince(since, { limit: 500, ...(cursor ? { cursor } : {}) });
        for (const change of page.changes) {
          changes++;
          for (const resourceId of change.resourceIds) {
            if (seen.has(resourceId)) continue;
            seen.add(resourceId);
            // A change to a capability also changes its providers' documents, and vice versa.
            const affected = new Set([resourceId, ...(await this.#neighbours(resourceId))]);
            for (const id of affected) {
              for (const gen of targets) {
                const r = await this.#apply(gen, id);
                if (r === "written" && gen === state.activeGen) written++;
                if (r === "removed" && gen === state.activeGen) removed++;
              }
            }
          }
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      await this.#patchState({ projectedThrough: tickStart.toISOString(), lastError: undefined });
    } catch (error) {
      await this.#patchState({ lastError: { at: this.#now().toISOString(), message: (error as Error).message.slice(0, 500) } }).catch(() => {});
      throw error;
    }
    if (written || removed) this.#log("index.projected", { changes, written, removed, gen: state.activeGen });
    return { changes, written, removed, held: true };
  }

  async #neighbours(resourceId: string): Promise<string[]> {
    const scopeKey = await this.#ledger.scopeOf(resourceId);
    if (!scopeKey) return [];
    try {
      const view = await this.#ledger.describe(resourceId, { scopes: [scopeKey === "public" ? { scope: "public" } : { scope: "organization", organizationId: scopeKey.slice(4) }] });
      const ids = [...view.relationships.outgoing.map((r) => r.to), ...view.relationships.incoming.map((r) => r.from)];
      if (view.resource.id !== resourceId) ids.push(view.resource.id);
      return [...new Set(ids)].slice(0, 100);
    } catch {
      return [];
    }
  }

  /**
   * Rebuild a new generation from the ledger, then switch to it. Queries keep
   * using the current generation until the switch. Concurrent calls share one rebuild.
   */
  rebuild(): Promise<RebuildStatus> {
    this.#rebuilding ??= this.#rebuild().finally(() => {
      this.#rebuilding = null;
    });
    return this.#rebuilding;
  }

  async #rebuild(): Promise<RebuildStatus> {
    if (!(await this.acquire())) throw new Error("another projector holds the index writer lease");
    const state = (await readState(this.#db))!;
    // A generation left half-built by a process that died is garbage: remove it first.
    if (state.rebuild && state.rebuild.state !== "completed" && state.rebuild.gen !== state.activeGen) await this.#dropGeneration(state.rebuild.gen);
    const gen = Math.max(state.activeGen, state.rebuild?.gen ?? 0) + 1;
    const startedAt = this.#now().toISOString();
    let status: RebuildStatus = { gen, state: "building", startedAt, resources: 0, indexed: 0 };
    await this.#patchState({ rebuild: status });
    this.#log("index.rebuild.started", { gen });
    try {
      let cursor: string | undefined;
      for (;;) {
        const page = await this.#ledger.listResources({ limit: 500, ...(cursor ? { cursor } : {}) });
        for (const r of page.resources) {
          status.resources++;
          const result = await this.#apply(gen, r.id);
          if (result === "written" || result === "unchanged") status.indexed++;
        }
        await this.acquire();
        await this.#patchState({ rebuild: { ...status } });
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      // Changes that landed during the enumeration are replayed into the new generation by
      // tick() (it targets the building generation), so the cursor is not advanced here.
      await this.tick();
      const oldGen = (await readState(this.#db))!.activeGen;
      status = { ...status, state: "completed", completedAt: this.#now().toISOString() };
      await this.#patchState({ activeGen: gen, format: INDEX_FORMAT, rebuild: status });
      this.#log("index.rebuild.completed", { gen, resources: status.resources, indexed: status.indexed });
      await this.#dropGeneration(oldGen);
      return status;
    } catch (error) {
      status = { ...status, state: "failed", completedAt: this.#now().toISOString(), error: (error as Error).message.slice(0, 500) };
      await this.#patchState({ rebuild: status }).catch(() => {});
      await this.#dropGeneration(gen).catch(() => {});
      this.#log("index.rebuild.failed", { gen, error: status.error });
      throw error;
    }
  }

  async #dropGeneration(gen: number): Promise<void> {
    if (gen <= 0) return;
    const ids: string[] = [];
    for await (const d of docsOf(this.#db, gen)) ids.push(d.id);
    for (const id of ids) await this.#db.collection(DOCS).delete(id).catch(() => {});
  }
}
