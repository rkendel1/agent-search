import type { ResourceLedger } from "@appport/search-core";

/**
 * A durable earliest-due watermark for one kind of scheduled work.
 *
 * A scheduler pass that finds nothing due should not read every scheduled record. The
 * watermark is a single record holding a time at or before the earliest due time of any
 * scheduled record:
 *  - a writer that schedules work at time T lowers the watermark to T when T is earlier;
 *  - a pass reads the watermark and scans only when it is due;
 *  - after its scan, the pass sets the watermark to the earliest due time it left behind,
 *    conditional on the version it read before the scan. If a writer lowered it during
 *    the scan, that write wins and the next pass scans again.
 *
 * The invariant "watermark <= earliest real due time" holds under concurrent writers and
 * workers, so no due work is skipped. A missing watermark (a store from before Slice 8)
 * reads as due, so the first pass scans and initializes it.
 *
 * This is not a scheduler: the work is still done by the existing passes and durable
 * discovery jobs. It only saves the reads when nothing is due.
 */

const COLLECTION = "scheduler_watermarks";
/** "Nothing scheduled". Any real time sorts before it. */
export const NEVER = "9999-12-31T23:59:59.999Z";

type Stored = { id: string; earliestDueAt: string; updatedAt: string; __version?: number };

function isPrecondition(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "PRECONDITION_FAILED" || code === "CONFLICT" || /precondition|version|exists/i.test((error as Error)?.message ?? "");
}

export class DueWatermark {
  readonly #ledger: ResourceLedger;
  readonly #id: string;
  readonly #now: () => Date;

  constructor(ledger: ResourceLedger, name: string, now: () => Date = () => new Date()) {
    this.#ledger = ledger;
    this.#id = name;
    this.#now = now;
  }

  get #collection() {
    return this.#ledger.db.collection(COLLECTION);
  }

  /** The stored watermark, or null when none was written yet. */
  async read(): Promise<{ earliestDueAt: string; version?: number } | null> {
    const r = (await this.#collection.get(this.#id)) as Stored | null;
    return r ? { earliestDueAt: r.earliestDueAt, ...(r.__version !== undefined ? { version: r.__version } : {}) } : null;
  }

  /** Whether a pass at `now` must scan. */
  async due(now: string): Promise<boolean> {
    const r = await this.read();
    return !r || r.earliestDueAt <= now;
  }

  /** Work was scheduled at `at`: lower the watermark if `at` is earlier. Never raises it. */
  async lower(at: string): Promise<void> {
    for (let attempt = 0; attempt < 16; attempt++) {
      const r = (await this.#collection.get(this.#id)) as Stored | null;
      if (r && r.earliestDueAt <= at) return;
      // No watermark yet: write "scan now" rather than `at`. Older records may be due earlier
      // than `at`, and a pass that is scanning concurrently must not settle over this write.
      const value = r ? at : "1970-01-01T00:00:00.000Z";
      try {
        await this.#ledger.db.transaction(async (tx) => {
          tx.collection(COLLECTION).set(this.#id, { id: this.#id, earliestDueAt: value, updatedAt: this.#now().toISOString() } as never, (r ? { ifVersion: r.__version } : { requireAbsent: true }) as never);
        });
        return;
      } catch (error) {
        if (!isPrecondition(error)) throw error;
      }
    }
    // Contended: drop the watermark so the next pass scans (always safe).
    await this.#collection.delete(this.#id).catch(() => undefined);
  }

  /**
   * After a scan that began with `before` (the result of `read()` taken before scanning),
   * record the earliest due time left. Conditional: a concurrent `lower` wins.
   */
  async settle(before: { version?: number } | null, earliestDueAt: string): Promise<boolean> {
    const next = { id: this.#id, earliestDueAt, updatedAt: this.#now().toISOString() };
    try {
      await this.#ledger.db.transaction(async (tx) => {
        tx.collection(COLLECTION).set(this.#id, next as never, (before?.version !== undefined ? { ifVersion: before.version } : { requireAbsent: true }) as never);
      });
      return true;
    } catch (error) {
      if (isPrecondition(error)) return false;
      throw error;
    }
  }
}
