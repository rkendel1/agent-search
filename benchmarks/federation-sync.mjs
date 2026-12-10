// Cost of federation on the receiving installation.
//   node benchmarks/federation-sync.mjs [--store memory|disk] [--large 1000]
// Peers are real HTTP servers on loopback (host names *.test resolve to 127.0.0.1) serving
// well-formed federation pages; records go through the receiver's full path: fetch, bounds,
// checkRecord, ledger observation under the peer's network, imports, cursor saves.
// Since Slice 10 these feeds are unsigned (version 1), received under an explicit legacy permit;
// benchmarks/federation-signing.mjs measures the signed path.
// Not included: the receiver's independent verification of each import (VerificationService
// enrollment), which runs later on its own schedule and is measured by publication-tick.mjs.
// Scenarios:
//   idle:   a worker pass when the federation watermark says no peer is due (no reads of peers).
//   noop:   one peer, cursor at the end of its feed: one info request + one empty page.
//   small:  one peer, 10 new records.
//   large:  one peer, N records in pages of 100, drained by worker passes (5 pages per sync; a peer
//           with more to read is due again at once); then a forced re-read of everything (cursor reset) where nothing changed.
//   mixed:  6 peers due in one pass: 4 serving 20 records, 1 answering 503, 1 refusing connections.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ResourceLedger } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { FederationService } from "@appport/search-ingest";

const { values } = parseArgs({ options: { store: { type: "string", default: "memory" }, large: { type: "string", default: "1000" } } });
const LARGE = Number(values.large);
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** One HTTP server; each peer is a host name with its own feed. */
const feeds = new Map(); // host -> { net, records, status? }
const server = createServer((req, res) => {
  const host = (req.headers.host ?? "").split(":")[0];
  const f = feeds.get(host);
  const u = new URL(req.url, "http://x");
  if (!f) return void res.writeHead(404).end();
  if (f.status) return void res.writeHead(f.status, { "content-type": "application/json" }).end("{}");
  const head = { protocol: "appport-search-federation", version: 1, network: { id: f.net, name: host }, epoch: "ep_1" };
  if (u.pathname === "/v1/federation") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...head, versions: [1] }));
  if (f.expireOnce && u.searchParams.get("cursor")) { f.expireOnce = false; return void res.writeHead(410, { "content-type": "application/json" }).end('{"error":{"code":"federation.CURSOR_EXPIRED"}}'); }
  const from = Number(u.searchParams.get("cursor") ?? "0");
  res.writeHead(200, { "content-type": "application/json" });
  const limit = Number(u.searchParams.get("limit") ?? "100");
  const page = f.records.slice(from, from + limit);
  res.end(JSON.stringify({ ...head, records: page, cursor: String(from + page.length), hasMore: from + page.length < f.records.length, servedAt: new Date().toISOString() }));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
// A port nothing listens on, for the peer that refuses connections.
const dead = await new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

function rec(net, i) {
  const id = `pbl_${net}_${i}`;
  const body = {
    kind: "publication", id, lifecycle: "active", network: { id: net, name: net },
    publisher: { id: `pub_${net}`, name: "Bench publisher", kind: "organization", ownership: { status: "verified", method: "dns" } },
    resource: { id: `res_${net}_${i}`, type: "agent", protocol: "a2a", canonicalUrl: `https://a${i}.${net}.example/.well-known/agent-card.json`, origin: `https://a${i}.${net}.example`, status: "active", claims: { name: `Agent ${i}`, description: `Benchmark agent ${i} that plans routes and answers questions` } },
    capabilities: [{ id: `res_${net}_${i}_s`, type: "capability", status: "active", claims: { name: `Skill ${i}` } }],
    verification: { availability: "available", labels: [] },
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  // The revision digests the record without updatedAt (Slice 10; see revisionMatches).
  const { updatedAt: _u, ...rev } = body;
  return { ...body, sequence: `2026-01-01T00:00:00.000Z~${id}`, revision: `sha256:${sha(JSON.stringify(rev))}` };
}

const dirs = [];
function receiver(limits = {}) {
  let path = "memory";
  if (values.store === "disk") { path = mkdtempSync(join(tmpdir(), "fed-bench-")); dirs.push(path); }
  const ledger = new ResourceLedger({ path, namespace: `b${Math.random().toString(36).slice(2)}` });
  const resolver = async (h) => { if (h.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }]; throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); };
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [port, dead], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  const fed = new FederationService({ ledger, retriever, env: (n) => (n === "BENCH_KEY" ? "k" : undefined), limits: { pageSize: 100, ...limits } });
  return { ledger, fed };
}
async function addPeer(fed, host, net, p = port) {
  const peer = await fed.addPeer({ name: host, baseUrl: `http://${host}:${p}`, networkId: net, credentialEnv: "BENCH_KEY", policy: { newPublications: "automatic", updates: "automatic", visible: true, legacyUnsigned: "permit" } }, "operator:bench");
  return fed.setEnabled(peer.id, true, "operator:bench");
}
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const time = async (fn) => { const t = performance.now(); const out = await fn(); return [performance.now() - t, out]; };
const results = { store: values.store, node: process.version };

// noop and small (and idle): one peer.
{
  const { fed } = receiver();
  feeds.set("one.test", { net: "net_one", records: [] });
  const p = await addPeer(fed, "one.test", "net_one");
  await fed.sync(p.id);
  const noop = [];
  for (let k = 0; k < 7; k++) { const [ms, s] = await time(() => fed.sync(p.id)); if (s.outcome !== "ok" || s.counts.received) throw new Error(JSON.stringify(s)); noop.push(ms); }
  results.noop = { medianMs: +median(noop).toFixed(1), requests: 2 };
  feeds.get("one.test").records = Array.from({ length: 10 }, (_, i) => rec("net_one", i));
  const [ms, s] = await time(() => fed.sync(p.id));
  if (s.counts.applied !== 10) throw new Error(JSON.stringify(s));
  results.small = { records: 10, ms: +ms.toFixed(1), perRecordMs: +(ms / 10).toFixed(2) };
  await fed.tick(); // settles the watermark (the peer is next due in 15 minutes)
  const idle = [];
  for (let k = 0; k < 15; k++) { const [ms2, out] = await time(() => fed.tick()); if (out.scanned) throw new Error("idle pass scanned"); idle.push(ms2); }
  results.idle = { medianMs: +median(idle).toFixed(3), maxMs: +Math.max(...idle).toFixed(3) };
}

// large: N records, pages of 100, at most 5 pages per sync.
{
  const { fed } = receiver();
  feeds.set("large.test", { net: "net_large", records: Array.from({ length: LARGE }, (_, i) => rec("net_large", i)) });
  const p = await addPeer(fed, "large.test", "net_large");
  // Drained by worker passes, as in production: each pass syncs at most 5 pages, and a peer with
  // more to read is due again at once.
  const passes = [];
  const t = performance.now();
  for (let k = 0; k < 100; k++) {
    const [ms, out] = await time(() => fed.tick());
    if (!out.scanned) break;
    passes.push(+ms.toFixed(0));
    const [last] = await fed.syncs(p.id, 1);
    if (!last.more) break;
  }
  const total = performance.now() - t;
  const syncs = (await fed.syncs(p.id, 100)).reverse().map((s) => ({ pages: s.pages, applied: s.counts.applied, more: !!s.more }));
  if (syncs.reduce((a, s) => a + s.applied, 0) !== LARGE) throw new Error("not drained: " + JSON.stringify(syncs));
  // A forced full re-read where nothing changed: the peer answers 410 (expired cursor) once, the
  // receiver resets its cursor and reads the feed from the start; every record is recognised by revision.
  feeds.get("large.test").expireOnce = true;
  const reread = [];
  let unchanged = 0;
  const t2 = performance.now();
  for (let k = 0; k < 100 && unchanged < LARGE; k++) {
    const [ms, s] = await time(() => fed.sync(p.id));
    reread.push({ ms: +ms.toFixed(0), pages: s.pages, unchanged: s.counts.unchanged, applied: s.counts.applied, ...(s.cursorReset ? { cursorReset: s.cursorReset } : {}) });
    unchanged += s.counts.unchanged;
    if (s.counts.applied) throw new Error("re-read applied records: " + JSON.stringify(s));
  }
  const rereadMs = performance.now() - t2;
  results.large = { records: LARGE, pageSize: 100, pagesPerSync: 5, workerPasses: passes.length, passMs: passes, totalMs: +total.toFixed(0), perRecordMs: +(total / LARGE).toFixed(2), syncs, reread: { syncs: reread.length, totalMs: +rereadMs.toFixed(0), perRecordMs: +(rereadMs / LARGE).toFixed(2), perSync: reread } };
}

// mixed availability: 6 peers due in one pass.
{
  const { fed } = receiver();
  const ids = [];
  for (let i = 0; i < 4; i++) { feeds.set(`ok${i}.test`, { net: `net_ok${i}`, records: Array.from({ length: 20 }, (_, j) => rec(`net_ok${i}`, j)) }); ids.push((await addPeer(fed, `ok${i}.test`, `net_ok${i}`)).id); }
  feeds.set("busy.test", { net: "net_busy", records: [], status: 503 });
  ids.push((await addPeer(fed, "busy.test", "net_busy")).id);
  ids.push((await addPeer(fed, "down.test", "net_down", dead)).id);
  const [ms, out] = await time(() => fed.tick());
  const peers = await fed.listPeers();
  const [ms2, out2] = await time(() => fed.tick()); // immediately after: failed peers are backing off, nothing due
  results.mixed = { peers: 6, passMs: +ms.toFixed(0), synced: out.synced, states: Object.fromEntries(peers.map((p) => [p.name, p.status.state])), backoffMinutes: Object.fromEntries(peers.filter((p) => p.status.consecutiveFailures).map((p) => [p.name, Math.round((Date.parse(p.dueAt) - Date.now()) / 60000)])), nextPassMs: +ms2.toFixed(1), nextPassScanned: out2.scanned };
}

console.log(JSON.stringify(results, null, 2));
server.close();
for (const d of dirs) rmSync(d, { recursive: true, force: true });
