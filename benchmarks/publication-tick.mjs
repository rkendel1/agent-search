// Cost of one publication-scheduler pass (PublicationService.tick) as publications grow.
//   node benchmarks/publication-tick.mjs [--store memory|disk] [--n 100,500,2000]
// Publications are created as drafts with submitted documents and marked published with
// verified ownership directly in their records (the pass reads them; nothing is retrieved
// because none is due). Measures the bookkeeping, not retrieval.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SearchRuntime, initDataDir, loadConfig, createPublisher } from "@appport/search";
import { publisherSession } from "@appport/search-ingest";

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
    await rt.db.collection("publications").update(publication.id, { state: "published", ownership: { status: "verified", method: "dns", publisherId: p.publisher.id, checkedAt: new Date().toISOString(), expiresAt: future, verificationIds: [] }, refresh: { ...rec.refresh } });
  }
  const createMs = performance.now() - t;
  const passes = [];
  for (let k = 0; k < 5; k++) {
    t = performance.now();
    await rt.publications.tick();
    passes.push(performance.now() - t);
  }
  passes.sort((a, b) => a - b);
  console.log(`${values.store} n=${n}: create ${(createMs / n).toFixed(1)} ms/publication; tick median ${passes[2].toFixed(1)} ms (min ${passes[0].toFixed(1)}, max ${passes[4].toFixed(1)})`);
  await rt.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(dir, { recursive: true, force: true });
}
