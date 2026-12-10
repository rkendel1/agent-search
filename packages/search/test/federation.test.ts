import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readState } from "@appport/search-index";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";

/**
 * Slice 9, end to end with two independently running installations:
 *
 *   A: a separate operating-system process started with the `appport-search start` CLI, on its
 *      own data directory, port, runtime and worker. It is only ever reached over HTTP.
 *   B: a second SearchRuntime with its own data directory, HTTP server and worker.
 *
 * They share nothing but the network. A publisher publishes on A; B's operator registers A as
 * a peer, pinned to the network id A's operator gave out, with a federation key A issued.
 * Everything B learns about A comes through A's federation feed over HTTP.
 */

const spec = (name: string) => readFileSync(new URL(`../../../ingest/test/fixtures/spec/${name}`, import.meta.url), "utf8");
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
const WELL_KNOWN = "/.well-known/appport-search-verification.txt";

/** A fixture origin: serves files, logs every request (method, path, credentials). */
function origin() {
  const files = new Map<string, { type: string; body: string }>();
  const requests: { method: string; path: string; authorization: boolean; cookie: boolean }[] = [];
  const server: Server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", path: req.url ?? "", authorization: Boolean(req.headers.authorization), cookie: Boolean(req.headers.cookie) });
    const f = files.get(req.url ?? "");
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": f.type });
    res.end(f.body);
  });
  return { files, requests, server, port: 0, url(path: string) { return `http://127.0.0.1:${this.port}${path}`; } };
}

const D = origin(); // Alice's origin, published on A
const E = origin(); // Carol's origin, published on B
let aPort = 0;
let aDir = "";
let aProc: ChildProcess | null = null;
let aLog = "";
const aUrl = () => `http://127.0.0.1:${aPort}`;
let aAdmin = "";
let aNet = "";
let aFedKey = "";
let aFingerprint = "";

let bDir = "";
let offsetB = 0;
const nowB = () => new Date(Date.now() + offsetB);
let rtB: SearchRuntime;
let httpB: HttpServer;
let workerB: SearchWorker;
let bAdmin = "";
let bReader = "";
const secrets: string[] = [];

async function call(base: string, method: "GET" | "POST", path: string, key: string | null, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const ok = async (base: string, method: "GET" | "POST", path: string, key: string, body?: unknown) => {
  const r = await call(base, method, path, key, body);
  assert.equal(r.status, 200, `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};
const A = (m: "GET" | "POST", p: string, k: string, b?: unknown) => ok(aUrl(), m, p, k, b);
const B = (m: "GET" | "POST", p: string, k: string, b?: unknown) => ok(httpB.url, m, p, k, b);

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string | (() => string), ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === "function" ? what() : what}\n--- A's log (tail) ---\n${aLog.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function cliA(...args: string[]): Promise<string> {
  const { stdout } = await run(process.execPath, [CLI, ...args, "--data-dir", aDir], { env: { ...process.env, APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D.port}`, APPPORT_SEARCH_NETWORK_NAME: "Installation A", APPPORT_SEARCH_LOG: "silent" } });
  return stdout;
}

async function startA(): Promise<void> {
  aLog = "";
  aProc = spawn(process.execPath, [CLI, "start", "--data-dir", aDir, "--port", String(aPort)], { env: { ...process.env, APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D.port}`, APPPORT_SEARCH_NETWORK_NAME: "Installation A", APPPORT_SEARCH_LOG: "info" }, stdio: ["ignore", "pipe", "pipe"] });
  aProc.stdout!.on("data", (c) => (aLog += c));
  aProc.stderr!.on("data", (c) => (aLog += c));
  await until(async () => (await fetch(`${aUrl()}/healthz`).then((r) => r.ok).catch(() => false)) || undefined, "A to listen");
}

async function stopA(): Promise<void> {
  if (!aProc) return;
  const p = aProc;
  aProc = null;
  const exited = new Promise((r) => p.once("exit", r));
  p.kill("SIGTERM");
  await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
  if (p.exitCode === null) p.kill("SIGKILL");
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function settledB(): Promise<void> {
  const since = nowB().toISOString();
  await until(async () => ((await readState(rtB.ledger.db))?.projectedThrough ?? "") > since, "B's projection");
  await rtB.reader.refresh();
}

const card = (base: string, name: string, extra: any[] = []) => {
  const c = JSON.parse(spec("a2a-1.0-sample-agent-card.json").replaceAll("https://georoute-agent.example.com/a2a", base + "/a2a"));
  c.name = name;
  c.skills = [...c.skills, ...extra];
  return JSON.stringify(c);
};

async function publishOn(base: string, admin: string, o: ReturnType<typeof origin>, input: { protocol: string; url: string }, publisherName: string) {
  const p = await ok(base, "POST", "/v1/admin/publishers", admin, { name: publisherName });
  secrets.push(p.secret);
  const c = await ok(base, "POST", "/v1/publications", p.secret, input);
  const id = c.publication.id;
  const ch = await ok(base, "POST", `/v1/publications/${id}/challenges`, p.secret, { method: "http" });
  o.files.set(WELL_KNOWN, { type: "text/plain", body: `${ch.instructions.content}\n` });
  const v = await ok(base, "POST", `/v1/publications/${id}/challenges/${ch.id}/verify`, p.secret);
  assert.equal(v.outcome, "verified", JSON.stringify(v));
  await ok(base, "POST", `/v1/publications/${id}/publish`, p.secret);
  const pub = await until(async () => {
    const r = (await call(base, "GET", `/v1/publications/${id}`, p.secret)).json;
    return r?.state === "published" && !r.refresh.inProgress && r.resource ? r : undefined;
  }, `${input.url} published`);
  return { publisherId: p.publisher.id as string, key: p.secret as string, publicationId: id as string, resourceId: pub.resource.id as string, view: pub };
}

let peerId = "";
let alice: Awaited<ReturnType<typeof publishOn>>;
let aliceApi: Awaited<ReturnType<typeof publishOn>>;
let carol: Awaited<ReturnType<typeof publishOn>>;
let importAgent = "";
let importApi = "";

before(async () => {
  for (const o of [D, E]) {
    await new Promise<void>((r) => o.server.listen(0, "127.0.0.1", r));
    o.port = (o.server.address() as AddressInfo).port;
  }
  D.files.set("/.well-known/agent-card.json", { type: "application/json", body: card(D.url(""), "Route Planner") });
  D.files.set("/openapi.json", { type: "application/json", body: JSON.stringify({ openapi: "3.1.0", info: { title: "Tide Tables API", version: "1.0.0" }, servers: [{ url: D.url("/api") }], paths: { "/tides": { get: { operationId: "getTides", summary: "Tide times for a harbour", responses: { "200": { description: "ok" } } } } } }) });
  E.files.set("/.well-known/agent-card.json", { type: "application/json", body: card(E.url(""), "Harbour Pilot Booking") });

  // Installation A: its own process and data directory.
  aPort = await freePort();
  aDir = mkdtempSync(join(tmpdir(), "appport-search-A-"));
  await cliA("init", "--no-key", "--port", String(aPort));
  aAdmin = JSON.parse(await cliA("key", "create", "--name", "a-admin", "--permissions", "search.read,search.admin", "--json")).secret;
  secrets.push(aAdmin);
  await startA();

  // Installation B: a separate runtime, data directory, HTTP server and worker.
  bDir = mkdtempSync(join(tmpdir(), "appport-search-B-"));
  initDataDir(bDir);
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D.port},${E.port},${aPort}`, APPPORT_SEARCH_NETWORK_NAME: "Installation B" }, { dataDir: bDir });
  config.log = "silent";
  rtB = await SearchRuntime.open(config, { log: () => {}, now: nowB, federationEnv: (n) => (n === "PEER_A_KEY" ? aFedKey : undefined), federationLimits: { settleMs: 0 } });
  httpB = await startHttp(rtB, { port: 0 });
  workerB = new SearchWorker(rtB, { pollMs: 100 });
  workerB.start();
  const k = async (input: Parameters<SearchRuntime["keys"]["create"]>[0]) => {
    const { secret } = await rtB.keys.create(input);
    secrets.push(secret);
    return secret;
  };
  bAdmin = await k({ name: "b-admin", owner: "ops", permissions: ["search.read", "search.admin"] });
  bReader = await k({ name: "b-reader", owner: "app", permissions: ["search.read"] });
  await rtB.projector.rebuild();
});

after(async () => {
  await stopA();
  await httpB?.close().catch(() => {});
  await workerB?.stop().catch(() => {});
  await rtB?.close().catch(() => {});
  D.server.close();
  E.server.close();
  for (const d of [aDir, bDir]) if (d) rmSync(d, { recursive: true, force: true });
});

/** Sync now. Polls the service directly: polling over REST would spend the admin key's rate limit. */
const syncB = async (): Promise<any> => rtB.federation.sync(peerId, "operator");
/**
 * Sync until `pred` holds over the syncs so far. Paced: A rate-limits the federation key like any
 * other key (two requests per sync), and a record A just changed is served once it settles.
 */
async function syncUntil(pred: (all: any[]) => boolean, what: string): Promise<any[]> {
  // B's own worker also syncs the peer on schedule (enabling it makes it due at once), so the
  // condition is checked over every sync of the peer since this step began, whoever started it.
  const since = new Date(Date.now() - 1000).toISOString();
  let all: any[] = [];
  return until(async () => {
    await syncB();
    all = (await rtB.federation.syncs(peerId, 500)).filter((x) => x.startedAt >= since).reverse();
    if (pred(all)) return all;
    await new Promise((r) => setTimeout(r, 1500));
    return undefined;
  }, () => `${what} (${all.length} syncs; last: ${JSON.stringify(all.slice(-2))})`, 60_000);
}
const total = (all: any[], k: string) => all.reduce((n, x) => n + (x.counts?.[k] ?? 0), 0);

test("1-3: A publishes; B registers A as a pinned peer with a key A issued; B syncs over HTTP", async () => {
  alice = await publishOn(aUrl(), aAdmin, D, { protocol: "a2a", url: D.url("/.well-known/agent-card.json") }, "Alice Routes");
  aliceApi = await publishOn(aUrl(), aAdmin, D, { protocol: "openapi", url: D.url("/openapi.json") }, "Alice APIs");

  // A's operator gives out the network id and a federation key, out of band.
  const info = JSON.parse(await cliA("federation", "info", "--json"));
  aNet = info.network.id;
  assert.match(aNet, /^net_/);
  assert.equal(info.network.name, "Installation A");
  // Slice 10: with the network id, A's operator gives out its signing key's fingerprint.
  aFingerprint = info.identity.keys.find((k: any) => k.kid === info.identity.currentKid).fingerprint;
  assert.match(aFingerprint, /^sha256:[a-f0-9]{64}$/);
  const fk = JSON.parse(await cliA("federation", "key", "create", "--name", "installation-b", "--json"));
  aFedKey = fk.secret;
  secrets.push(aFedKey);
  assert.deepEqual(fk.key.permissions, ["search.federate"]);
  assert.deepEqual(fk.key.scopes, ["public"]);

  // The federation key reads the feed and nothing else on A.
  assert.equal((await call(aUrl(), "GET", "/v1/federation", aFedKey)).status, 200);
  assert.equal((await call(aUrl(), "POST", "/v1/search", aFedKey, { q: "route" })).status, 403);
  assert.equal((await call(aUrl(), "GET", "/v1/federation", null)).status, 401);
  assert.equal((await call(aUrl(), "GET", "/v1/federation", aAdmin)).status, 403, "the operator's admin key is not a federation key");

  // B registers A: disabled and least permissive by default.
  const added = await B("POST", "/v1/admin/peers", bAdmin, { name: "Installation A", baseUrl: aUrl(), networkId: aNet, credentialEnv: "PEER_A_KEY", fingerprint: aFingerprint });
  peerId = added.peer.id;
  assert.equal(added.peer.enabled, false);
  assert.deepEqual(added.peer.policy, { newPublications: "review", updates: "review", visible: false, requireLocalVerification: true, legacyUnsigned: "refuse", acceptLinkedRotations: false });
  assert.ok(!JSON.stringify(added).includes(aFedKey), "the key is never stored or returned");
  assert.equal((await B("POST", `/v1/admin/peers/${peerId}/sync`, bAdmin)).sync.outcome, "skipped", "a disabled peer is not synced");

  // Default policy: enabled, new publications are held for review, nothing is imported.
  await B("POST", `/v1/admin/peers/${peerId}`, bAdmin, { enabled: true });
  const syncs = await syncUntil((all) => total(all, "held") >= 2, "both publications held for review");
  const held = syncs.at(-1);
  assert.equal(held.outcome, "ok");
  assert.equal(total(syncs, "applied"), 0);
  const pending = (await B("GET", `/v1/admin/peers/${peerId}/imports?status=pending-review`, bAdmin)).imports;
  assert.equal(pending.length, 2);
  assert.ok(pending.every((i: any) => !i.resourceId), "a held record is not in B's ledger");

  // The operator approves one and then switches the peer to automatic for the rest of the test.
  const agentImport = pending.find((i: any) => i.remotePublicationId === alice.publicationId);
  const approved = await B("POST", `/v1/admin/imports/${agentImport.id}/review`, bAdmin, { decision: "approve" });
  assert.equal(approved.status, "applied");
  importAgent = approved.resourceId;
  await B("POST", `/v1/admin/peers/${peerId}`, bAdmin, { policy: { newPublications: "automatic", updates: "automatic", visible: true, requireLocalVerification: true } });
  const apiImport = pending.find((i: any) => i.remotePublicationId === aliceApi.publicationId);
  importApi = (await B("POST", `/v1/admin/imports/${apiImport.id}/review`, bAdmin, { decision: "approve" })).resourceId;
  assert.ok(importAgent && importApi && importAgent !== importApi);

  // A second sync is idempotent: nothing changed at A.
  const again = await syncB();
  assert.equal(again.counts.applied, 0);
  const peer = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  assert.equal(peer.status.state, "ok");
  assert.equal(peer.networkName, "Installation A");
  assert.ok(peer.cursor && peer.status.lastSuccessAt);
});

test("4: B keeps provenance and ownership apart: the publisher, the originating network and the introducing peer", async () => {
  const r = await B("GET", `/v1/resources/${encodeURIComponent(importAgent)}`, bReader);
  assert.ok(r.identifiers.some((i: any) => i.scheme === "federation-ref" && i.value === `${aNet}/${alice.resourceId}`), JSON.stringify(r.identifiers));
  assert.notEqual(importAgent, alice.resourceId, "B's resource is B's own record, not A's id");
  const f = r.federation;
  assert.equal(f.origin, "federated");
  assert.equal(f.publishedBy.id, alice.publisherId);
  assert.equal(f.publishedBy.name, "Alice Routes");
  assert.equal(f.publishedBy.statedBy, aNet);
  assert.match(f.publishedBy.basis, /did not verify/);
  assert.equal(f.firstRecordedBy.networkId, aNet);
  assert.equal(f.introducedBy.peerId, peerId);
  assert.equal(f.remote.resourceId, alice.resourceId);
  assert.equal(f.remote.publicationId, alice.publicationId);
  assert.equal(f.remote.canonicalUrl, D.url("/.well-known/agent-card.json"));
  assert.ok(f.evidence.provenance.observationId && f.evidence.provenance.source.kind === "federation");

  // Ownership does not travel: nothing is registered to anyone on B, and B holds no ownership check.
  assert.equal(await rtB.ledger.getRegistration(importAgent, { scopes: [{ scope: "public" }] }), null);
  assert.equal(r.evidence.verified.ownership.state, "unverified", JSON.stringify(r.evidence.verified.ownership));
  assert.deepEqual(r.evidence.verified.ownership.targets, {});
  assert.deepEqual(r.evidence.publisherClaimed, [], "no publisher of B's claimed it");
  // Every claim B holds about it is attributed to the peer, as declared.
  assert.ok(r.evidence.claimed.every((c: any) => c.source.kind === "federation" && c.source.id === peerId && c.basis === "declared"));
  assert.equal(r.assurance.peerAsserted, true);
  // Its capabilities carry the same statement of who published them, as A's claim.
  const imps = (await B("GET", `/v1/admin/peers/${peerId}/imports`, bAdmin)).imports;
  const capId = Object.values(imps.find((i: any) => i.resourceId === importAgent)?.capabilityResources ?? {})[0] as string;
  assert.ok(capId, JSON.stringify(imps.map((i: any) => i.capabilityResources)));
  const cap = (await B("GET", `/v1/capabilities/${capId}`, bReader)).federation;
  assert.equal(cap.publishedBy.name, "Alice Routes");
  assert.equal(cap.publishedBy.statedBy, aNet);
});

test("5-6: B verifies the canonical URL itself; local and remote evidence are reported separately", async () => {
  const before = D.requests.filter((x) => x.path === "/.well-known/agent-card.json").length;
  const checks = await until(async () => {
    const h = await rtB.verification.history(importAgent, { scopes: [{ scope: "public" }] }, { dimension: "protocol" });
    const d = h.records.filter((x: any) => x.target === "a2a:descriptor");
    return d.length && h.records.some((x: any) => x.target === "federation:declared-consistency") ? h.records : undefined;
  }, "B's own descriptor check of the import");
  const descriptor: any = checks.find((x: any) => x.target === "a2a:descriptor");
  assert.equal(descriptor.result, "passed", JSON.stringify(descriptor));
  assert.equal(descriptor.verifier.kind, "protocol-probe");
  // B's check rests on B's own discovery run, which retrieved the canonical URL itself.
  const bRun = await rtB.discovery.getRun(descriptor.references.run);
  assert.ok(bRun, "the run is in B's own store");
  assert.equal(bRun!.seeds[0]!.url, D.url("/.well-known/agent-card.json"));
  const bTask = (await rtB.discovery.tasks(bRun!.id))[0]!;
  assert.equal(bTask.status, "succeeded");
  assert.ok(D.requests.filter((x) => x.path === "/.well-known/agent-card.json").length >= before);

  // A's own check, as A reports it.
  const aCheck = (await call(aUrl(), "GET", `/v1/resources/${encodeURIComponent(alice.resourceId)}/verification`, aAdmin)).json;
  const r = await B("GET", `/v1/resources/${encodeURIComponent(importAgent)}`, bReader);
  const f = r.federation;
  assert.equal(f.localVerification.state, "verified");
  assert.equal(f.localVerification.matchesRemoteReport, true, JSON.stringify(f));
  assert.match(f.remoteVerification.label, /not as verification here/);
  assert.equal(f.remoteVerification.assertedBy, aNet);
  assert.equal(f.remoteVerification.protocol.outcome, "verified");
  // Remote evidence never becomes a verification record on B.
  const all = (await rtB.verification.history(importAgent, { scopes: [{ scope: "public" }] }, {})).records;
  assert.ok(all.every((v: any) => v.verifier.id === "appport-search"), "every record on B is B's own check");
  if (aCheck?.checks) for (const c of aCheck.checks) assert.ok(!all.some((v: any) => v.id === c.verificationId), "no record of A's appears on B");
  // B's check of the same document relates the import to B's own observation of it: associated, never merged.
  assert.ok(f.evidence.associations.some((a: any) => a.kind === "same-contract"), JSON.stringify(f.evidence));
  const other = f.evidence.associations.find((a: any) => a.kind === "same-contract").with;
  assert.notEqual(other, importAgent);
  assert.equal((await rtB.ledger.describe(other, { scopes: [{ scope: "public" }] })).resource.status, "active");

  // In search: visible (policy visible + verified here), labelled federated, and federation is not a signal.
  await settledB();
  const s = await B("POST", "/v1/search", bReader, { q: "route planner", filters: { origin: ["federated"] } });
  const hit = s.results.find((x: any) => x.id === importAgent);
  assert.ok(hit, JSON.stringify(s.results.map((x: any) => [x.id, x.origin])));
  assert.equal(hit.origin, "federated");
  assert.equal(hit.federation.peerId, peerId);
  assert.equal(hit.federation.networkId, aNet);
  assert.ok(!hit.ranking.signals.some((x: any) => /federat|peer/.test(x.signal ?? x.name ?? "")), JSON.stringify(hit.ranking));
  const ranking = await B("GET", "/v1/verification/ranking", bReader);
  assert.ok(!JSON.stringify(ranking.signals).includes("federat"));
});

test("7-9: A changes the publication; B receives it incrementally and records the contract change", async () => {
  const cursorBefore = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer.cursor;
  D.files.set("/.well-known/agent-card.json", { type: "application/json", body: card(D.url(""), "Route Planner", [{ id: "ferry-timetable", name: "Ferry timetable", description: "Ferry departures between two ports", tags: ["ferry"] }]) });
  await A("POST", `/v1/publications/${alice.publicationId}/refresh`, alice.key);
  await until(async () => {
    const v = (await call(aUrl(), "GET", `/v1/publications/${alice.publicationId}`, alice.key)).json;
    return v?.refresh?.lastOutcome === "changed" && !v.refresh.inProgress && v.capabilities.some((c: any) => c.name.includes("Ferry")) ? v : undefined;
  }, "A to record the change");

  const got = await syncUntil((all) => total(all, "applied") >= 1, "B to receive the change");
  assert.equal(total(got, "received"), 1, "incremental: only the changed publication came");
  const peer = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  assert.notEqual(peer.cursor, cursorBefore);

  // The new capability arrived as B's import of it; the history keeps both revisions.
  const imp = (await B("GET", `/v1/admin/peers/${peerId}/imports`, bAdmin)).imports.find((i: any) => i.resourceId === importAgent);
  assert.ok(imp.history.filter((h: any) => h.action === "imported" || h.action === "updated").length >= 2, JSON.stringify(imp.history));
  const history = await rtB.ledger.history(importAgent, { scopes: [{ scope: "public" }] });
  assert.ok(history.observations.filter((o) => o.source.kind === "federation").length >= 2);

  // A new revision asks B for a fresh check of its own; B's change detection records the contract change.
  const changes = await until(async () => {
    const c = await rtB.verification.changes(importAgent, { scopes: [{ scope: "public" }] });
    return c.changes?.length ? c : undefined;
  }, "B to detect the contract change");
  assert.ok(JSON.stringify(changes).includes("ferry-timetable"), JSON.stringify(changes).slice(0, 2000));
  await settledB();
  const s = await B("POST", "/v1/search", bReader, { q: "ferry timetable", types: ["capability"] });
  assert.ok(s.results.some((x: any) => x.origin === "federated" && /ferry/i.test(x.title)), JSON.stringify(s.results.map((x: any) => [x.title, x.origin])));
});

test("10-11: A retires it; B retires its import and keeps the history", async () => {
  await A("POST", `/v1/publications/${alice.publicationId}/retire`, alice.key, { reason: "replaced by a new service" });
  const got = await syncUntil((all) => total(all, "lifecycle") >= 1, "B to receive the retirement");
  assert.ok(got.every((x) => x.outcome === "ok"));
  const view = await rtB.ledger.describe(importAgent, { scopes: [{ scope: "public" }] });
  assert.equal(view.resource.status, "retired");
  const h = await rtB.ledger.history(importAgent, { scopes: [{ scope: "public" }] });
  const retired = h.events.find((e) => e.to === "retired");
  assert.ok(retired && retired.actor === `federation:${peerId}` && /originating network/.test(retired.reason ?? ""), JSON.stringify(h.events));
  // History and evidence stay readable; the retired import leaves default results.
  const r = await B("GET", `/v1/resources/${encodeURIComponent(importAgent)}`, bReader);
  assert.equal(r.status, "retired");
  assert.equal(r.federation.remote.lifecycle, "retired");
  assert.ok((await rtB.verification.history(importAgent, { scopes: [{ scope: "public" }] }, {})).records.length >= 2);
  await settledB();
  const s = await B("POST", "/v1/search", bReader, { q: "route planner" });
  assert.ok(!s.results.some((x: any) => x.id === importAgent));
});

test("12-13 and B's own work: A goes down; B keeps everything and serves its own publications", async () => {
  // B's own publisher publishes on B (its own origin): a local publication.
  carol = await publishOn(httpB.url, bAdmin, E, { protocol: "a2a", url: E.url("/.well-known/agent-card.json") }, "Carol Pilots");

  // The OpenAPI import was checked here before A goes away.
  await until(async () => {
    const h = await rtB.verification.history(importApi, { scopes: [{ scope: "public" }] }, { dimension: "protocol" });
    return h.records.some((x: any) => x.target === "openapi:descriptor" && x.result === "passed") || undefined;
  }, "B's check of the API import");

  await stopA();
  assert.equal(await fetch(`${aUrl()}/healthz`).then(() => true, () => false), false, "A is down");
  const failed = await syncB();
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.error.state, "unavailable");
  const peer = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  assert.equal(peer.status.state, "unavailable");
  assert.equal(peer.status.consecutiveFailures, 1);
  assert.ok(peer.dueAt > new Date().toISOString(), "backs off");
  assert.ok(peer.status.lastSuccessAt, "the last success is kept");

  // Outage is not retirement: the active import is still active and found.
  assert.equal((await rtB.ledger.describe(importApi, { scopes: [{ scope: "public" }] })).resource.status, "active");
  await settledB();
  const tides = await B("POST", "/v1/search", bReader, { q: "tide tables" });
  const t = tides.results.find((x: any) => x.id === importApi);
  assert.ok(t && t.origin === "federated", JSON.stringify(tides.results.map((x: any) => x.id)));
  const detail = await B("GET", `/v1/resources/${encodeURIComponent(importApi)}`, bReader);
  assert.equal(detail.federation.remoteAvailable.peerState, "unavailable");
  assert.ok(detail.federation.remoteAvailable.lastSuccessfulSync);
  // And B's own publication is served as before.
  const own = await B("POST", "/v1/search", bReader, { q: "harbour pilot booking" });
  const c = own.results.find((x: any) => x.id === carol.resourceId);
  assert.ok(c && c.origin === "local", JSON.stringify(own.results.map((x: any) => [x.id, x.origin])));
  // The worker keeps running and B's sync history records the outage.
  const syncs = (await B("GET", `/v1/admin/peers/${peerId}/syncs`, bAdmin)).syncs;
  assert.equal(syncs[0].outcome, "failed");
  assert.ok(syncs.some((x: any) => x.outcome === "ok"));
});

test("14: B cannot invoke anything it learned through federation", async () => {
  const names = (await call(httpB.url, "GET", "/appport/manifest", bReader)).json;
  const caps = JSON.stringify(names);
  assert.ok(!/invoke|execute|call\b|delegate/i.test(caps.replace(/never (contacts|invokes)[^"]*/g, "")), "no invocation capability exists");
  // Neither installation contacted the agent's endpoint or sent a credential to the origin.
  assert.ok(D.requests.every((r) => r.method === "GET" && !r.authorization && !r.cookie), JSON.stringify(D.requests.filter((r) => r.method !== "GET" || r.authorization)));
  assert.ok(!D.requests.some((r) => r.path.startsWith("/a2a") || r.path.startsWith("/api")), "nothing called the capability's endpoint");
  // The capability detail names a native path the developer takes, with no grant from Search.
  const skill = (await rtB.ledger.describe(importApi, { scopes: [{ scope: "public" }] })).relationships.outgoing.find((r) => r.kind === "exposes")!.to;
  const cap = await B("GET", `/v1/capabilities/${encodeURIComponent(skill)}`, bReader);
  assert.equal(cap.federation.introducedBy.peerId, peerId);
  assert.ok(!JSON.stringify(cap).includes(aFedKey));
});

test("15: A cannot modify B: no write path, no configuration change, nothing local touched", async () => {
  // A holds no credential for B, and B's federation surface is read-only.
  for (const [method, path] of [["GET", "/v1/admin/peers"], ["POST", `/v1/admin/peers/${peerId}/sync`], ["POST", `/v1/admin/peers/${peerId}/remove`], ["GET", "/v1/federation/changes"]] as const) {
    assert.equal((await call(httpB.url, method, path, aFedKey)).status, 401, path);
  }
  // B's peer configuration changed only by B's operator: every history entry is the operator's.
  const peer = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  // Slice 10: B's own sync also records what it verified about A's identity (never a key change: those need the operator).
  assert.ok(peer.history.every((h: any) => h.by === "operator:cli" || (h.by === "sync" && ["trust.identity-accepted", "trust.signed-since"].includes(h.action))), JSON.stringify(peer.history));
  assert.equal(peer.networkId, aNet);
  assert.equal(peer.policy.requireLocalVerification, true);
  // B's local resource is untouched by federation: no claim from a peer, still registered to Carol.
  const own = await rtB.ledger.describe(carol.resourceId, { scopes: [{ scope: "public" }] });
  assert.ok(Object.values(own.claims).flat().every((c) => c.source.kind !== "federation"));
  assert.equal((await rtB.ledger.getRegistration(carol.resourceId, { scopes: [{ scope: "public" }] }))?.publisherId, carol.publisherId);
  // B's own federation feed exports Carol's publication and none of what it imported.
  const fk = await rtB.keys.create({ name: "someone", owner: "peer:x", permissions: ["search.federate"], scopes: ["public"] });
  const feed = await B("GET", "/v1/federation/changes", fk.secret);
  assert.deepEqual(feed.records.map((r: any) => r.id), [carol.publicationId], "no transitive re-export");
  assert.ok(!JSON.stringify(feed).includes(aNet));
});

test("browser: an operator key works from B's own /ui/federation page on peer routes only", async () => {
  const host = new URL(httpB.url).host;
  const send = (method: "GET" | "POST", path: string, origin: string, extra: Record<string, string> = {}, body?: unknown) =>
    fetch(`${httpB.url}${path}`, { method, headers: { authorization: `Bearer ${bAdmin}`, origin, ...extra, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const page = await fetch(`${httpB.url}/ui/federation`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.equal((await fetch(`${httpB.url}/ui/federation.js`)).status, 200);
  // Same origin, peer and import routes: allowed.
  assert.equal((await send("GET", "/v1/admin/peers", `http://${host}`)).status, 200);
  assert.equal((await send("POST", `/v1/admin/peers/${peerId}`, `http://${host}`, {}, { intervalMinutes: 15 })).status, 200);
  // Another origin: refused, also with the marker header a client tries to set itself.
  assert.equal((await send("GET", "/v1/admin/peers", "https://evil.test")).status, 403);
  assert.equal((await send("GET", "/v1/admin/peers", "https://evil.test", { "x-appport-search-operator-page": "1" })).status, 403);
  // Same origin, other admin routes (issuing keys, publishers): refused, marker header or not.
  for (const extra of [{}, { "x-appport-search-operator-page": "1" }] as Record<string, string>[]) {
    assert.equal((await send("POST", "/v1/admin/federation/keys", `http://${host}`, extra, { name: "x" })).status, 403);
    assert.equal((await send("POST", "/v1/admin/publishers", `http://${host}`, extra, { name: "x" })).status, 403);
  }
  // A non-operator key gets nothing from the exception.
  assert.equal((await fetch(`${httpB.url}/v1/admin/peers`, { headers: { authorization: `Bearer ${bReader}`, origin: `http://${host}` } })).status, 403);
});

test("restart: B's peers, cursor, imports and history survive a restart of B", async () => {
  const before = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  await httpB.close();
  await workerB.stop();
  await rtB.close();
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D.port},${E.port},${aPort}` }, { dataDir: bDir });
  config.log = "silent";
  rtB = await SearchRuntime.open(config, { log: () => {}, now: nowB, federationEnv: (n) => (n === "PEER_A_KEY" ? aFedKey : undefined), federationLimits: { settleMs: 0 } });
  httpB = await startHttp(rtB, { port: 0 });
  workerB = new SearchWorker(rtB, { pollMs: 100 });
  workerB.start();
  const after = (await B("GET", `/v1/admin/peers/${peerId}`, bAdmin)).peer;
  assert.equal(after.cursor, before.cursor);
  assert.equal(after.status.state, "unavailable");
  assert.equal((await B("GET", `/v1/admin/peers/${peerId}/imports`, bAdmin)).imports.filter((i: any) => i.status === "applied").length, 2);

  // A comes back; B resumes from its cursor: nothing is re-applied.
  await startA();
  const resumed = await syncB();
  assert.equal(resumed.outcome, "ok");
  assert.equal(resumed.counts.applied, 0, JSON.stringify(resumed));
  for (const s of secrets) assert.ok(!aLog.includes(s), "no secret in A's log");
});
