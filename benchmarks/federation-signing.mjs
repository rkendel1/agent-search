// Cost of Slice 10 signing and verification.
//   node benchmarks/federation-signing.mjs [--store memory|disk] [--large 1000]
// Serving side: records are signed per record at read time (Ed25519 over RFC 8785 bytes with a
// domain prefix), so this measures signRecord on real record shapes, per record and per page,
// repeated retrieval (nothing is cached), and concurrent readers on one event loop.
// Receiving side: a real FederationService syncing over HTTP on loopback from a feed served
// version 2 with an identity document, through its full path (trust gate, identity check,
// per-record verification, schema, revision, policy, ledger observation, provenance evidence).
// Baseline: the same records served unsigned (version 1) to a peer whose legacy policy permits it.
// Scenarios: sign/verify micro, signed vs legacy small sync, large signed feed, invalid
// signatures under load, rotation during sync (linked, auto-accepted / held for approval), idle.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ResourceLedger } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { FederationService, generateSigningKey, linkKey, signIdentity, signRecord, verifyRecord, signedDigest } from "@appport/search-ingest";

const { values } = parseArgs({ options: { store: { type: "string", default: "memory" }, large: { type: "string", default: "1000" } } });
const LARGE = Number(values.large);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const time = async (fn) => { const t = performance.now(); const out = await fn(); return [performance.now() - t, out]; };
const mb = (n) => +(n / 1048576).toFixed(1);
const results = { store: values.store, node: process.version, signing: "per record, Ed25519, RFC 8785 canonical bytes, domain-prefixed" };

function body(net, i, extra = "") {
  const id = `pbl_${net}_${i}`;
  const b = {
    kind: "publication", id, lifecycle: "active", network: { id: net, name: net },
    publisher: { id: `pub_${net}`, name: "Bench publisher", kind: "organization", ownership: { status: "verified", method: "dns" } },
    resource: { id: `res_${net}_${i}`, type: "agent", protocol: "a2a", canonicalUrl: `https://a${i}.${net}.example/.well-known/agent-card.json`, origin: `https://a${i}.${net}.example`, status: "active", claims: { name: `Agent ${i}${extra}`, description: `Benchmark agent ${i} that plans routes and answers questions` } },
    capabilities: [{ id: `res_${net}_${i}_s`, type: "capability", status: "active", claims: { name: `Skill ${i}` } }],
    verification: { availability: "available", labels: [] },
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const { updatedAt: _u, ...rev } = b;
  return { ...b, sequence: `2026-01-01T00:00:00.000Z~${id}`, revision: `sha256:${sha(JSON.stringify(rev))}` };
}

// -------------------------------------------------------------------- micro: sign / verify
{
  const k = generateSigningKey();
  const recs = Array.from({ length: 2000 }, (_, i) => body("net_micro", i));
  const { sequence: _s, ...one } = recs[0];
  for (let i = 0; i < 200; i++) verifyRecord(signRecord(one, k.kid, k.privateKey), k.publicKey); // warm
  let t = performance.now();
  const signed = recs.map(({ sequence, ...r }) => ({ ...signRecord(r, k.kid, k.privateKey), sequence }));
  const signMs = performance.now() - t;
  t = performance.now();
  for (const r of signed) if (!verifyRecord(r, k.publicKey)) throw new Error("verify failed");
  const verifyMs = performance.now() - t;
  t = performance.now();
  for (const r of signed) signedDigest(r);
  const digestMs = performance.now() - t;
  const page = signed.slice(0, 100);
  const pageBytes = Buffer.byteLength(JSON.stringify(page));
  const unsignedBytes = Buffer.byteLength(JSON.stringify(recs.slice(0, 100)));
  // Repeated retrieval: each read of a page signs it again (no cache); concurrent readers share one event loop.
  const reads = [];
  for (let n = 0; n < 20; n++) { const [ms] = await time(async () => recs.slice(0, 100).map(({ sequence, ...r }) => signRecord(r, k.kid, k.privateKey))); reads.push(ms); }
  const [concMs] = await time(() => Promise.all(Array.from({ length: 10 }, async () => recs.slice(0, 100).map(({ sequence, ...r }) => signRecord(r, k.kid, k.privateKey)))));
  results.micro = {
    records: recs.length,
    signPerRecordUs: +((signMs / recs.length) * 1000).toFixed(1),
    verifyPerRecordUs: +((verifyMs / recs.length) * 1000).toFixed(1),
    digestPerRecordUs: +((digestMs / recs.length) * 1000).toFixed(1),
    page100: { signMedianMs: +median(reads).toFixed(2), bytesSigned: pageBytes, bytesUnsigned: unsignedBytes, overheadBytesPerRecord: Math.round((pageBytes - unsignedBytes) / 100) },
    concurrentReaders10xPage100Ms: +concMs.toFixed(1),
  };
}

// -------------------------------------------------------------------- receiver over HTTP
/** One HTTP server; each peer is a host name with its own feed and keys. */
const feeds = new Map();
const server = createServer((req, res) => {
  const host = (req.headers.host ?? "").split(":")[0];
  const f = feeds.get(host);
  const u = new URL(req.url, "http://x");
  if (!f) return void res.writeHead(404).end();
  const head = { protocol: "appport-search-federation", version: f.v2 ? 2 : 1, network: { id: f.net, name: host }, epoch: "ep_1" };
  const send = (j) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(j));
  if (u.pathname === "/v1/federation") return send({ ...head, versions: f.v2 ? [2, 1] : [1], ...(f.v2 ? { identity: f.identity(), signing: { algorithms: ["Ed25519"], state: "available" } } : {}) });
  const from = Number(u.searchParams.get("cursor") ?? "0");
  const limit = Number(u.searchParams.get("limit") ?? "100");
  f.onPage?.(from);
  const page = f.records.slice(from, from + limit).map((r) => (f.v2 ? f.sign(r) : r));
  send({ ...head, records: page, cursor: String(from + page.length), hasMore: from + page.length < f.records.length, servedAt: new Date().toISOString() });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

/** A signing peer: an identity document and per-record signing with its current key. */
function signingPeer(net, records) {
  const keys = [generateSigningKey()];
  const at = "2026-01-01T00:00:00.000Z";
  const entries = [{ kid: keys[0].kid, alg: "Ed25519", publicKey: keys[0].publicKey, fingerprint: keys[0].fingerprint, status: "active", activatedAt: at }];
  let seq = 1;
  const f = {
    net, records, v2: true, keys, entries,
    identity: () => signIdentity({ type: "appport-search-network-identity", v: 1, networkId: net, name: net, seq, issuedAt: at, algorithms: ["Ed25519"], currentKid: keys.at(-1).kid, keys: entries }, keys.at(-1)),
    sign: (r) => { const { sequence, ...rest } = r; return { ...signRecord(rest, keys.at(-1).kid, keys.at(-1).privateKey), sequence }; },
    rotate: () => {
      const n = generateSigningKey();
      const now = new Date().toISOString();
      entries.at(-1).status = "retired";
      entries.at(-1).retiredAt = now;
      entries.push({ kid: n.kid, alg: "Ed25519", publicKey: n.publicKey, fingerprint: n.fingerprint, status: "active", activatedAt: now, link: linkKey(net, keys.at(-1), n, now) });
      keys.push(n);
      seq++;
    },
  };
  return f;
}

const dirs = [];
function receiver() {
  let path = "memory";
  if (values.store === "disk") { path = mkdtempSync(join(tmpdir(), "fedsig-bench-")); dirs.push(path); }
  const ledger = new ResourceLedger({ path, namespace: `b${Math.random().toString(36).slice(2)}` });
  const resolver = async (h) => { if (h.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }]; throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); };
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  return new FederationService({ ledger, retriever, env: (n) => (n === "BENCH_KEY" ? "k" : undefined), limits: { pageSize: 100 } });
}
async function addPeer(fed, host, f, policy = {}) {
  const peer = await fed.addPeer({ name: host, baseUrl: `http://${host}:${port}`, networkId: f.net, credentialEnv: "BENCH_KEY", ...(f.v2 ? { fingerprint: f.keys[0].fingerprint } : {}), policy: { newPublications: "automatic", updates: "automatic", visible: true, ...(f.v2 ? {} : { legacyUnsigned: "permit" }), ...policy } }, "operator:bench");
  return fed.setEnabled(peer.id, true, "operator:bench");
}
async function drain(fed, id, max = 200) {
  const out = [];
  for (let k = 0; k < max; k++) {
    const [ms, s] = await time(() => fed.sync(id));
    out.push({ ms, s });
    if (s.outcome !== "ok" || !s.more) break;
  }
  return out;
}

// small: 10 records, signed (v2) vs unsigned under an explicit legacy permit (v1).
{
  const row = {};
  for (const v2 of [true, false]) {
    const fed = receiver();
    const host = v2 ? "signed.test" : "legacy.test";
    const recs = Array.from({ length: 10 }, (_, i) => body(`net_${v2 ? "s" : "l"}`, i));
    const f = v2 ? signingPeer("net_s", recs) : { net: "net_l", records: recs, v2: false };
    feeds.set(host, f);
    const p = await addPeer(fed, host, f);
    const [ms, s] = await time(() => fed.sync(p.id));
    if (s.counts.applied !== 10) throw new Error(JSON.stringify(s));
    const noop = [];
    for (let k = 0; k < 5; k++) noop.push((await time(() => fed.sync(p.id)))[0]);
    row[v2 ? "signed" : "legacyUnsigned"] = { ms: +ms.toFixed(1), perRecordMs: +(ms / 10).toFixed(2), noopMedianMs: +median(noop).toFixed(1) };
  }
  results.small = row;
}

// large: N signed records drained in syncs of at most 5 pages; then a full re-read where nothing changed.
{
  const fed = receiver();
  const f = signingPeer("net_large", Array.from({ length: LARGE }, (_, i) => body("net_large", i)));
  feeds.set("large.test", f);
  const p = await addPeer(fed, "large.test", f);
  const m0 = process.memoryUsage();
  const t = performance.now();
  const syncs = await drain(fed, p.id);
  const total = performance.now() - t;
  const applied = syncs.reduce((a, x) => a + x.s.counts.applied, 0);
  if (applied !== LARGE) throw new Error(`applied ${applied}`);
  const m1 = process.memoryUsage();
  results.large = { records: LARGE, syncs: syncs.length, totalMs: +total.toFixed(0), perRecordMs: +(total / LARGE).toFixed(2), maxSyncMs: +Math.max(...syncs.map((x) => x.ms)).toFixed(0), rssMb: { before: mb(m0.rss), after: mb(m1.rss) }, heapUsedMb: { before: mb(m0.heapUsed), after: mb(m1.heapUsed) } };
}

// invalid signatures under load: every record's content altered after signing; all rejected, none applied.
{
  const fed = receiver();
  const n = Math.min(LARGE, 500);
  const f = signingPeer("net_bad", Array.from({ length: n }, (_, i) => body("net_bad", i)));
  const sign = f.sign;
  f.sign = (r) => { const s = sign(r); s.resource = { ...s.resource, claims: { ...s.resource.claims, description: "altered after signing" } }; return s; };
  feeds.set("bad.test", f);
  const p = await addPeer(fed, "bad.test", f);
  const t = performance.now();
  const syncs = await drain(fed, p.id);
  const ms = performance.now() - t;
  const rejected = syncs.reduce((a, x) => a + x.s.counts.rejected, 0);
  const applied = syncs.reduce((a, x) => a + x.s.counts.applied, 0);
  if (rejected !== n || applied) throw new Error(`rejected ${rejected} applied ${applied}`);
  results.invalidUnderLoad = { records: n, rejected, applied, totalMs: +ms.toFixed(0), perRecordMs: +(ms / n).toFixed(2), rssMbAfter: mb(process.memoryUsage().rss) };
}

// rotation during sync: the peer rotates (linked) after the second page.
{
  const row = {};
  for (const accept of [true, false]) {
    const fed = receiver();
    const host = accept ? "rot-auto.test" : "rot-held.test";
    const f = signingPeer(`net_rot${accept ? "a" : "h"}`, Array.from({ length: 500 }, (_, i) => body(`net_rot${accept ? "a" : "h"}`, i)));
    let rotated = false;
    f.onPage = (from) => { if (from >= 200 && !rotated) { rotated = true; f.rotate(); } };
    feeds.set(host, f);
    const p = await addPeer(fed, host, f, { acceptLinkedRotations: accept });
    const t = performance.now();
    const syncs = await drain(fed, p.id);
    const again = accept ? [] : await drain(fed, p.id, 3);
    const ms = performance.now() - t;
    const peer = await fed.getPeer(p.id);
    if (!accept && peer.trust.candidate) {
      // The operator approves the linked key; the rest of the feed is read under it.
      await fed.approveKey(p.id, peer.trust.candidate.fingerprint, "operator:bench");
      again.push(...(await drain(fed, p.id)));
    }
    const all = [...syncs, ...again];
    row[accept ? "linkedAutoAccepted" : "heldForApproval"] = {
      totalMs: +ms.toFixed(0),
      applied: all.reduce((n, x) => n + x.s.counts.applied, 0),
      rejected: all.reduce((n, x) => n + x.s.counts.rejected, 0),
      identityRechecked: all.some((x) => x.s.identityRechecked),
      trust: (await fed.getPeer(p.id)).trust.state,
      outcomes: all.map((x) => x.s.outcome + (x.s.error ? `:${x.s.error.state}` : "")),
      keys: (await fed.getPeer(p.id)).trust.keys.map((k) => k.status),
    };
  }
  results.rotationDuringSync = row;
}

// idle: a worker pass when no peer is due.
{
  const fed = receiver();
  const f = signingPeer("net_idle", [body("net_idle", 0)]);
  feeds.set("idle.test", f);
  const p = await addPeer(fed, "idle.test", f);
  await fed.sync(p.id);
  await fed.tick();
  const idle = [];
  for (let k = 0; k < 15; k++) { const [ms, out] = await time(() => fed.tick()); if (out.scanned) throw new Error("idle pass scanned"); idle.push(ms); }
  results.idle = { medianMs: +median(idle).toFixed(3), maxMs: +Math.max(...idle).toFixed(3) };
}

results.memory = { rssMb: mb(process.memoryUsage().rss), heapUsedMb: mb(process.memoryUsage().heapUsed) };
console.log(JSON.stringify(results, null, 2));
server.close();
for (const d of dirs) rmSync(d, { recursive: true, force: true });
