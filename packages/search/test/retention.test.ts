// Retention of operational history (release hardening, report section 8.1). Usage events and
// federation sync records older than limits.historyRetentionDays are deleted by the worker in
// bounded batches. Hourly budgets and the newest sync history are unaffected. Evidence is not
// touched by this path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchRuntime, SearchWorker, UsageRecorder, initDataDir, loadConfig } from "../src/index.js";
import { validateFileConfig } from "../src/config.js";

const DAY = 86_400_000;

async function open() {
  const dir = mkdtempSync(join(tmpdir(), "retention-"));
  initDataDir(dir);
  const config = loadConfig({ APPPORT_SEARCH_STORAGE: "memory" }, { dataDir: dir });
  config.log = "silent";
  const rt = await SearchRuntime.open(config, { log: () => {} });
  return { rt, dir, close: async () => (await rt.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("usage events older than the retention are pruned; the last hour, and so the hourly budgets, are kept", async () => {
  const { rt, close } = await open();
  try {
    assert.equal(rt.config.limits.historyRetentionDays, 7, "default");
    const now = new Date();
    const event = { credentialId: "key_1", owner: "o", tenant: "t", capability: "search.ingest", outcome: "ok", units: {}, durationMs: 1 } as never;
    const old = new UsageRecorder(rt.db, () => new Date(now.getTime() - 8 * DAY));
    for (let i = 0; i < 1500; i++) await old.record(event);
    const recent = new UsageRecorder(rt.db, () => new Date(now.getTime() - 6 * DAY));
    for (let i = 0; i < 3; i++) await recent.record(event);
    for (let i = 0; i < 4; i++) await rt.usage.record(event);
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const budgetBefore = await rt.usage.count("key_1", "search.ingest", hourAgo);

    const worker = new SearchWorker(rt, { pollMs: 1_000_000 });
    const out = await worker.prune(now);
    assert.equal(out.usage, 1500, "every expired event, across more than one batch");
    assert.equal(await rt.usage.count("key_1", "search.ingest", hourAgo), budgetBefore, "the hourly budget reads the same");
    assert.equal(budgetBefore, 4);
    assert.equal(await rt.usage.count("key_1", "search.ingest", new Date(now.getTime() - 7 * DAY)), 7, "events inside the retention remain");
    assert.deepEqual(await worker.prune(now), { usage: 0, syncs: 0 }, "a second pass has nothing to do");
  } finally {
    await close();
  }
});

test("peer sync history reads newest first beyond any read bound; old sync records are pruned", async () => {
  const { rt, close } = await open();
  try {
    const now = Date.now();
    const syncs = rt.db.collection("federation_syncs");
    // 2 600 syncs of one peer, one a minute, the newest a minute ago: more than the 2 000 the
    // history used to read before sorting.
    for (let i = 0; i < 2600; i++) {
      const startedAt = new Date(now - (2600 - i) * 60_000).toISOString();
      const id = `syn_${String(i).padStart(5, "0")}`;
      await syncs.insert({ id, peerId: "per_x", trigger: "worker", startedAt, finishedAt: startedAt, outcome: "ok", pages: 0, counts: {} } as never, id);
    }
    // And 5 of the same peer from 40 days ago.
    for (let i = 0; i < 5; i++) {
      const startedAt = new Date(now - 40 * DAY + i * 1000).toISOString();
      await syncs.insert({ id: `syn_old${i}`, peerId: "per_x", trigger: "worker", startedAt, finishedAt: startedAt, outcome: "failed", pages: 0, counts: {} } as never, `syn_old${i}`);
    }
    const newest = await rt.federation.syncs("per_x", 3);
    assert.deepEqual(newest.map((s) => s.id), ["syn_02599", "syn_02598", "syn_02597"], "the newest syncs, not the oldest");

    const out = await new SearchWorker(rt, { pollMs: 1_000_000 }).prune(new Date(now));
    assert.equal(out.syncs, 5, "only the records older than 7 days");
    assert.equal((await rt.federation.syncs("per_x", 500)).length, 500);
    assert.equal((await rt.federation.syncs("per_x", 1))[0]!.id, "syn_02599");
  } finally {
    await close();
  }
});

test("historyRetentionDays is validated: at least 1 day, at most 3650", () => {
  assert.doesNotThrow(() => validateFileConfig({ limits: { historyRetentionDays: 7 } }));
  assert.throws(() => validateFileConfig({ limits: { historyRetentionDays: 0 } }), /historyRetentionDays/);
  assert.throws(() => validateFileConfig({ limits: { historyRetentionDays: 4000 } }), /historyRetentionDays/);
  assert.throws(() => validateFileConfig({ limits: { historyRetentionDays: "30" } }), /historyRetentionDays/);
});
