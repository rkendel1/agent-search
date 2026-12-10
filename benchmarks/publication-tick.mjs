// Cost of one scheduler pass as publications and verification schedules grow.
//   node benchmarks/publication-tick.mjs [--store memory|disk] [--n 100,500,2000]
// Publications are created as drafts with submitted documents and marked published with
// verified ownership directly in their records; each gets a verification schedule written
// directly. Nothing is due, so nothing is retrieved: this measures bookkeeping only.
//   gated: the normal pass; the earliest-due watermark says nothing is due, so no scan.
//   scan:  the watermark is forced to "due now" before each pass, so the pass scans every
//          record (what every Slice 7 pass did) and then re-settles the watermark.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SearchRuntime, initDataDir, loadConfig, createPublisher } from "@appport/search";
import { publisherSession, DueWatermark } from "@appport/search-ingest";

const { values } = parseArgs({ options: { store: { type: "string", default: "memory" }, n: { type: "string", default: "100,500,2000" } } });
const sizes = values.n.split(",").map(Number);
const doc = (i) => JSON.stringify({ openapi: "3.1.0", info: { title: `API ${i}`, version: "1" }, servers: [{ url: `https://api${i}.example/v1` }], paths: { "/x": { get: { operationId: `op${i}`, summary: "x", responses: { 200: { description: "ok" } } } } } });

for (const n of sizes) {
  const dir = mkdtempSync(join(tmpdir(), "pub-bench-"));
  initDataDir(dir);
  const config = loadConfig({}, { dataDir: dir });
  config.log = "silent";
  if (values.store === "memory") config.storage = "memory";
  const rt = await SearchRuntime.open(config, { log: () => {}, publicationLimits: { maxPublications: 100_000 } });
  const p = await createPublisher(rt, { name: "bench", kind: "individual" });
  const session = await publisherSession(rt.ledger, p.publisher.id, p.key.id);
  const actor = { kind: "publisher", session };
  let t = performance.now();
  for (let i = 0; i < n; i++) {
    const { publication } = await rt.publications.create(actor, { protocol: "openapi", url: `https://api${i}.example/openapi.json`, document: doc(i) });
    const rec = await rt.db.collection("publications").get(publication.id);
    const future = new Date(Date.now() + 20 * 86_400_000).toISOString();
    await rt.db.collection("publications").update(publication.id, { state: "published", dueAt: future, ownership: { status: "verified", method: "dns", publisherId: p.publisher.id, checkedAt: new Date().toISOString(), expiresAt: future, verificationIds: [] }, refresh: { ...rec.refresh, nextAt: future } });
    const url = `https://api${i}.example/openapi.json`;
    await rt.db.collection("verification_schedules").insert({ id: `vsc_bench${i}`, resourceId: `res_bench${i}`, scopeKey: "public", protocol: "openapi", url, host: `api${i}.example`, seed: { kind: "document", url, adapter: "openapi" }, enrolledBy: "bench", intervalMs: 86_400_000, dueAt: future, consecutiveFailures: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  const createMs = performance.now() - t;
  const marks = { pub: new DueWatermark(rt.ledger, "publication-refresh"), ver: new DueWatermark(rt.ledger, "verification") };
  const measure = async (fn, force) => {
    const passes = [];
    for (let k = 0; k < 7; k++) {
      if (force) await force();
      t = performance.now();
      const out = await fn();
      passes.push(performance.now() - t);
      // The measurement is only meaningful if the pass did what its label says.
      if (out.scanned !== Boolean(force) || out.started) throw new Error(`unexpected pass ${JSON.stringify(out)}`);
    }
    passes.sort((a, b) => a - b);
    return `${passes[3].toFixed(1)} ms (min ${passes[0].toFixed(1)}, max ${passes[6].toFixed(1)})`;
  };
  // Settle both watermarks once (the first pass after start scans).
  await rt.publications.tick();
  await rt.verification.tick();
  const r = {
    pubGated: await measure(() => rt.publications.tick()),
    pubScan: await measure(() => rt.publications.tick(), () => marks.pub.lower("1970-01-01T00:00:00.000Z")),
    verGated: await measure(() => rt.verification.tick()),
    verScan: await measure(() => rt.verification.tick(), () => marks.ver.lower("1970-01-01T00:00:00.000Z")),
  };
  console.log(`${values.store} n=${n}: create ${(createMs / n).toFixed(1)} ms/publication; publication tick gated ${r.pubGated}, scan ${r.pubScan}; verification tick gated ${r.verGated}, scan ${r.verScan}`);
  await rt.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
