import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readState } from "@appport/search-index";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";
import { startDnsFixture, type DnsFixture } from "./dns-fixture.js";
import { chromium } from "playwright-core";

/**
 * Slice 7, end to end through the REST API and the CLI: publisher identities, ownership
 * challenges over real HTTP (a loopback origin) and real DNS (a loopback UDP DNS server),
 * publication of every protocol, lifecycle, change detection, transfer, isolation, keys and
 * audit. The AppPort application is the real example; documents are the specifications'
 * samples. The clock is the runtime's: tests move it forward to expire challenges and ownership.
 */

const spec = (name: string) => readFileSync(new URL(`../../../ingest/test/fixtures/spec/${name}`, import.meta.url), "utf8");
const example = new URL("../../../../examples/appport-adoption/invoicing-app.mjs", import.meta.url).href;
const { startInvoicingApp } = (await import(example)) as { startInvoicingApp: (o?: Record<string, unknown>) => Promise<{ origin: string; port: number; files: Map<string, string>; calls: string[]; requests: { path: string; authorization: string }[]; close(): Promise<void> }> };
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);

let offset = 0;
const now = () => new Date(Date.now() + offset);
const DAY = 86_400_000;

let app: Awaited<ReturnType<typeof startInvoicingApp>>;
let docs: Server;
let D = 0;
const files = new Map<string, { type: string; body: string; status?: number }>();
const docRequests: { path: string; authorization: boolean }[] = [];
let dns: DnsFixture;
let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
const secrets: string[] = [];
let adminKey = "";
let readerKey = "";
let orgReaderKey = "";

const url = (path: string) => `http://127.0.0.1:${D}${path}`;
const WELL_KNOWN = "/.well-known/appport-search-verification.txt";

async function call(method: "GET" | "POST", path: string, key: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${http.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const ok = async (method: "GET" | "POST", path: string, key: string, body?: unknown) => {
  const r = await call(method, path, key, body);
  assert.ok(r.status === 200, `${method} ${path}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json;
};

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function settled(): Promise<void> {
  const since = now().toISOString();
  await until(async () => ((await readState(rt.ledger.db))?.projectedThrough ?? "") > since, "projection");
  await rt.reader.refresh();
}

/** Wait for a URL publication's discovery run to be settled by the worker. */
const publishedOrFailed = (id: string, key: string) =>
  until(async () => {
    const v = (await call("GET", `/v1/publications/${id}`, key)).json;
    return v && !v.refresh.inProgress ? v : undefined;
  }, `publication ${id} to settle`);

/** Create a publisher through the admin API. */
async function newPublisher(input: Record<string, unknown>) {
  const r = await ok("POST", "/v1/admin/publishers", adminKey, input);
  secrets.push(r.secret);
  return { id: r.publisher.id as string, key: r.secret as string, keyId: r.key.id as string, scopes: r.scopes as string[] };
}

/** Request a challenge and place its token where the method says. */
async function prove(id: string, key: string, method: "http" | "dns", place: (c: any) => void) {
  const c = await ok("POST", `/v1/publications/${id}/challenges`, key, { method });
  place(c);
  const v = await ok("POST", `/v1/publications/${id}/challenges/${c.id}/verify`, key);
  assert.equal(v.outcome, "verified", JSON.stringify(v));
  return c;
}
const onApp = (c: any) => app.files.set(WELL_KNOWN, `${c.instructions.content}\n`);
const onDocs = (c: any) => files.set(WELL_KNOWN, { type: "text/plain", body: `# other line\n${c.instructions.content}\n` });
const onDns = (c: any) => dns.txt.set(c.instructions.name.toLowerCase(), [c.instructions.value]);

let alice: Awaited<ReturnType<typeof newPublisher>>;
let bob: Awaited<ReturnType<typeof newPublisher>>;
let acme: Awaited<ReturnType<typeof newPublisher>>;
let appPub = "";
let a2aPub = "";
let oasPub = "";
let mcpPub = "";

const agentCard = (skills?: (s: any[]) => any[]) => {
  const card = JSON.parse(spec("a2a-1.0-sample-agent-card.json").replaceAll("https://georoute-agent.example.com/a2a", url("/a2a")));
  if (skills) card.skills = skills(card.skills);
  return JSON.stringify(card);
};
const weatherApi = (ops: string[]) =>
  JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Acme Weather API", version: String(ops.length) },
    servers: [{ url: "https://api.weather.example/v1" }],
    paths: Object.fromEntries(ops.map((op) => [`/${op}`, { get: { operationId: op, summary: `Weather ${op} for a city`, responses: { "200": { description: "ok" } } } }])),
  });

before(async () => {
  app = await startInvoicingApp({ release: "1" });
  docs = createServer((req, res) => {
    docRequests.push({ path: req.url ?? "", authorization: Boolean(req.headers.authorization) });
    const file = files.get(req.url ?? "");
    if (!file) return void res.writeHead(404).end();
    res.writeHead(file.status ?? 200, { "content-type": file.type });
    res.end(file.body);
  });
  await new Promise<void>((r) => docs.listen(0, "127.0.0.1", r));
  D = (docs.address() as AddressInfo).port;
  files.set("/.well-known/agent-card.json", { type: "application/json", body: agentCard() });
  dns = await startDnsFixture();

  dir = mkdtempSync(join(tmpdir(), "appport-search-publisher-"));
  initDataDir(dir);
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${app.port},${D}`, APPPORT_SEARCH_DNS_SERVERS: dns.server }, { dataDir: dir });
  config.log = "silent";
  rt = await SearchRuntime.open(config, { log: () => {}, now });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  await rt.projector.rebuild();
  const key = async (input: Parameters<SearchRuntime["keys"]["create"]>[0]) => {
    const { secret } = await rt.keys.create(input);
    secrets.push(secret);
    return secret;
  };
  adminKey = await key({ name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.admin"] });
  readerKey = await key({ name: "reader", owner: "app", permissions: ["search.read"] });
  orgReaderKey = await key({ name: "acme reader", owner: "acme", permissions: ["search.read"], scopes: ["org:acme"] });
});

after(async () => {
  await http?.close().catch(() => {});
  await worker?.stop().catch(() => {});
  await rt?.close().catch(() => {});
  await app?.close().catch(() => {});
  docs?.close();
  await dns?.close().catch(() => {});
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("publisher identities: individual and organization; a publisher key acts for one publisher and does nothing else", async () => {
  alice = await newPublisher({ name: "Alice Dev", kind: "individual" });
  bob = await newPublisher({ name: "Bob Tools" });
  acme = await newPublisher({ name: "Acme Corp", kind: "organization", organizationId: "acme" });
  assert.deepEqual(alice.scopes, ["public"]);
  assert.deepEqual(acme.scopes, ["public", "org:acme"]);
  const me = await ok("GET", "/v1/publisher", acme.key);
  assert.equal(me.publisher.kind, "organization");
  assert.equal(me.publisher.organizationId, "acme");
  assert.equal(me.keys.length, 1);
  assert.equal(me.keys[0].publisherId, acme.id);
  assert.ok(!JSON.stringify(me).includes(acme.key), "no secret in the publisher view");

  // An organization needs its id; an unknown kind is refused.
  assert.equal((await call("POST", "/v1/admin/publishers", adminKey, { name: "X", kind: "organization" })).status, 400);
  // Only the operator creates publishers.
  assert.equal((await call("POST", "/v1/admin/publishers", alice.key, { name: "Mallory" })).status, 403);
  // A publisher key reads the catalog but cannot ingest, administer or browse.
  assert.equal((await call("POST", "/v1/discover", alice.key, { intent: "invoice" })).status, 200);
  assert.equal((await call("POST", "/v1/ingest", alice.key, { seeds: [{ kind: "origin", url: app.origin }] })).status, 403);
  assert.equal((await call("GET", "/v1/status", alice.key)).status, 403);
  // A key that is not a publisher key cannot publish, even an admin key.
  assert.equal((await call("GET", "/v1/publications", adminKey)).status, 403);
  // search.publish is never granted without a publisher.
  await assert.rejects(rt.keys.create({ name: "x", owner: "x", permissions: ["search.publish"] }), /publisher key/);
  await assert.rejects(rt.keys.create({ name: "x", owner: "x", permissions: ["search.publish", "search.ingest"], publisherId: alice.id }), /only have search.read and search.publish/);
});

test("AppPort: draft -> preview -> refused without ownership -> failed check -> verified over HTTPS-well-known -> published; ranking unchanged", async () => {
  // Search already knows the application from its own crawl: unregistered, public, discoverable.
  const crawl = await ok("POST", "/v1/ingest", adminKey, { seeds: [{ kind: "origin", url: app.origin }] });
  await until(async () => (await call("GET", `/v1/ingest/${crawl.run.id}`, adminKey)).json?.run.status === "completed", "crawl");
  await settled();
  const before = await ok("POST", "/v1/discover", readerKey, { intent: "create an invoice", types: ["capability"], limit: 10 });
  const hitBefore = before.results.find((r: any) => r.native?.id === "invoice.create");
  assert.ok(hitBefore, "unregistered resources are discoverable");

  const created = await ok("POST", "/v1/publications", alice.key, { protocol: "appport", url: `${app.origin}/some/path` });
  appPub = created.publication.id;
  assert.equal(created.existing, false);
  assert.equal(created.publication.canonicalUrl, app.origin, "an AppPort publication is its origin");
  assert.equal(created.publication.state, "draft");
  assert.ok(created.publication.next.some((n: string) => /challenge/.test(n)));
  // Creating it again is idempotent.
  const again = await ok("POST", "/v1/publications", alice.key, { protocol: "appport", url: app.origin });
  assert.equal(again.publication.id, appPub);
  assert.equal(again.existing, true);

  const preview = await ok("GET", `/v1/publications/${appPub}/preview`, alice.key);
  assert.ok(preview.capabilities.some((c: any) => c.name === "invoice.create"));

  const refused = await call("POST", `/v1/publications/${appPub}/publish`, alice.key);
  assert.equal(refused.status, 403);
  assert.match(refused.json.error.message, /ownership/);

  // The challenge is not in place yet: the check fails and records why; nothing else changes.
  const c = await ok("POST", `/v1/publications/${appPub}/challenges`, alice.key, { method: "http" });
  assert.equal(c.instructions.url, `${app.origin}${WELL_KNOWN}`);
  assert.match(c.instructions.content, /^appport-search-verification=[A-Za-z0-9_-]{32}$/);
  const failed = await ok("POST", `/v1/publications/${appPub}/challenges/${c.id}/verify`, alice.key);
  assert.equal(failed.outcome, "failed");
  assert.match(failed.reason, /not-found/);
  assert.equal(failed.publication.state, "pending-verification");
  assert.equal(failed.publication.ownership.status, "pending");

  // A wrong token is not enough.
  app.files.set(WELL_KNOWN, "appport-search-verification=not-the-token\n");
  assert.equal((await ok("POST", `/v1/publications/${appPub}/challenges/${c.id}/verify`, alice.key)).outcome, "failed");
  onApp(c);
  const verified = await ok("POST", `/v1/publications/${appPub}/challenges/${c.id}/verify`, alice.key);
  assert.equal(verified.outcome, "verified");
  assert.equal(verified.publication.ownership.status, "verified");
  assert.equal(verified.evidence.kind, "http-retrieval");

  // Replay: a used challenge cannot be used again.
  const replay = await call("POST", `/v1/publications/${appPub}/challenges/${c.id}/verify`, alice.key);
  assert.equal(replay.status, 400);
  assert.match(replay.json.error.message, /verified; request a new one/);

  const pending = await ok("POST", `/v1/publications/${appPub}/publish`, alice.key);
  assert.equal(pending.refresh.inProgress, true);
  const v = await publishedOrFailed(appPub, alice.key);
  assert.equal(v.state, "published", JSON.stringify(v));
  assert.equal(v.resource.id, hitBefore.providers?.[0]?.id ?? v.resource.id);
  assert.ok(v.capabilities.some((x: any) => x.name === "invoice.create"));
  assert.ok(v.resource.labels.includes("ownership-verified"));
  await settled();

  // Registration and ownership change nothing in ranking: same results, same scores.
  const after = await ok("POST", "/v1/discover", readerKey, { intent: "create an invoice", types: ["capability"], limit: 10 });
  assert.deepEqual(after.results.map((r: any) => [r.id, r.score]), before.results.map((r: any) => [r.id, r.score]));

  // The capability page separates the publisher's claim from the ownership check, and says what neither means.
  const cap = await ok("GET", `/v1/capabilities/${encodeURIComponent(hitBefore.id)}`, readerKey);
  const provider = cap.providers.find((p: any) => p.publisher);
  assert.ok(provider, JSON.stringify(cap.providers));
  assert.equal(provider.publisher.registered, true);
  assert.equal(provider.publisher.identity.name, "Alice Dev");
  assert.equal(provider.publisher.ownership.state, "verified");
  assert.equal(provider.publisher.ownership.method, "https-well-known-token");
  assert.match(provider.publisher.note, /Neither verifies this capability/);
  // Ownership of the origin is evidence about the provider only: the capability is not marked verified.
  assert.ok(!cap.evidence.labels.includes("ownership-verified"));
  assert.ok(!cap.evidence.checks.some((x: any) => x.dimension === "ownership"));
  // Publishing contacted only discovery and the ownership file: no capability ran.
  assert.deepEqual(app.calls, []);
  assert.ok(app.requests.every((r) => r.authorization === "absent"));
});

test("challenges are bound: another publication, another publisher, a different origin or an expired challenge cannot be used", async () => {
  // Bob claims the same origin (a duplicate claim).
  const b = await ok("POST", "/v1/publications", bob.key, { protocol: "appport", url: app.origin });
  const bobPub = b.publication.id;
  assert.notEqual(bobPub, appPub);
  const bc = await ok("POST", `/v1/publications/${bobPub}/challenges`, bob.key, { method: "http" });
  // Bob cannot verify Alice's publication with his challenge, or his with hers.
  assert.equal((await call("POST", `/v1/publications/${appPub}/challenges/${bc.id}/verify`, bob.key)).status, 404);
  const ac = await ok("POST", `/v1/publications/${appPub}/challenges`, alice.key, { method: "http" });
  assert.equal((await call("POST", `/v1/publications/${bobPub}/challenges/${ac.id}/verify`, bob.key)).status, 404);
  // Alice's token served on the origin does not verify Bob's challenge.
  onApp(ac);
  assert.equal((await ok("POST", `/v1/publications/${bobPub}/challenges/${bc.id}/verify`, bob.key)).outcome, "failed");

  // Suppose Bob gains control of the origin's file (a domain takeover): he proves ownership,
  // but the resource stays Alice's until a transfer. Publishing does not take it over.
  onApp(bc);
  assert.equal((await ok("POST", `/v1/publications/${bobPub}/challenges/${bc.id}/verify`, bob.key)).outcome, "verified");
  await ok("POST", `/v1/publications/${bobPub}/publish`, bob.key);
  const bv = await publishedOrFailed(bobPub, bob.key);
  assert.notEqual(bv.state, "published");
  assert.match(bv.lastError.message, /registered by another publisher; an ownership transfer is required/);
  await ok("POST", `/v1/publications/${bobPub}/retire`, bob.key, { reason: "duplicate" });

  // Expiry: a challenge older than 7 days is refused.
  const late = await ok("POST", `/v1/publications/${appPub}/challenges`, alice.key, { method: "http" });
  onApp(late);
  // The clock only moves forward in this file (the index projection follows it).
  offset += 8 * DAY;
  const expired = await call("POST", `/v1/publications/${appPub}/challenges/${late.id}/verify`, alice.key);
  assert.equal(expired.status, 422);
  assert.match(expired.json.error.message, /expired/);
  // Restore Alice's file so later revalidation would see her token.
  onApp(ac);
});

test("cross-publisher isolation: another publisher's publication reads as not found and every attempt is audited", async () => {
  for (const [m, p] of [
    ["GET", `/v1/publications/${appPub}`],
    ["GET", `/v1/publications/${appPub}/history`],
    ["POST", `/v1/publications/${appPub}/retire`],
    ["POST", `/v1/publications/${appPub}/refresh`],
    ["POST", `/v1/publications/${appPub}/visibility`],
    ["POST", `/v1/publications/${appPub}/transfer`],
  ] as const) {
    const body = p.endsWith("visibility") ? { scope: "public" } : p.endsWith("transfer") ? { toPublisherId: bob.id } : m === "POST" ? {} : undefined;
    const r = await call(m, p, bob.key, body);
    assert.equal(r.status, 404, `${m} ${p}: ${JSON.stringify(r.json)}`);
  }
  assert.ok(!(await ok("GET", "/v1/publications", bob.key)).publications.some((x: any) => x.id === appPub));
  const h = await ok("GET", `/v1/publications/${appPub}/history`, alice.key);
  const denied = h.audit.filter((a: any) => a.outcome === "denied" && a.actor === `publisher:${bob.id}`);
  assert.ok(denied.length >= 6, JSON.stringify(denied));
  // Bob's own key cannot act on Alice's keys.
  assert.equal((await call("POST", `/v1/publisher/keys/${alice.keyId}/revoke`, bob.key)).status, 404);
});

test("A2A from its URL: Search's observation; change detection adds and retires skills, keeps history; failures never remove", async () => {
  const c = await ok("POST", "/v1/publications", alice.key, { protocol: "a2a", url: url("/.well-known/agent-card.json") });
  a2aPub = c.publication.id;
  await prove(a2aPub, alice.key, "http", onDocs);
  await ok("POST", `/v1/publications/${a2aPub}/publish`, alice.key);
  let v = await publishedOrFailed(a2aPub, alice.key);
  assert.equal(v.state, "published", JSON.stringify(v));
  const skills = v.capabilities.map((x: any) => x.name).sort();
  assert.ok(skills.length >= 2);
  // The card's first skill is the one the operator will drop.
  const firstSkill = JSON.parse(agentCard()).skills[0].name as string;
  const removed = v.capabilities.find((k: any) => k.name === firstSkill);
  assert.ok(removed, `${firstSkill} in ${JSON.stringify(v.capabilities)}`);

  // The agent's operator changes the card: one skill removed, one added. A refresh reads it again.
  files.set("/.well-known/agent-card.json", {
    type: "application/json",
    body: agentCard((s) => [...s.slice(1), { id: "weather-alerts", name: "Weather alerts", description: "Severe weather alerts along a route", tags: ["weather"] }]),
  });
  await ok("POST", `/v1/publications/${a2aPub}/refresh`, alice.key);
  // A second request within 10 minutes is refused.
  assert.equal((await call("POST", `/v1/publications/${a2aPub}/refresh`, alice.key)).status, 429);
  v = await until(async () => {
    const x = (await call("GET", `/v1/publications/${a2aPub}`, alice.key)).json;
    return x.refresh.lastOutcome === "changed" && !x.refresh.inProgress && x.capabilities.some((k: any) => k.name === "Weather alerts") ? x : undefined;
  }, "refresh");
  assert.equal(v.capabilities.find((k: any) => k.id === removed.id)?.status, "retired");
  await settled();
  const found = await ok("POST", "/v1/discover", readerKey, { intent: "severe weather alerts route", types: ["capability"] });
  assert.ok(found.results.some((r: any) => r.native?.id === "weather-alerts"));
  // The removed skill's earlier state stays readable.
  const old = await ok("GET", `/v1/capabilities/${encodeURIComponent(removed.id)}`, readerKey);
  assert.equal(old.status ?? old.lifecycle?.status ?? "retired", old.status ?? "retired");
  assert.ok(old.history.events.some((e: any) => e.to === "retired"));

  // The card becomes unavailable: the refresh fails, the failure is recorded, nothing is retired,
  // and the next attempt backs off.
  files.set("/.well-known/agent-card.json", { type: "text/plain", body: "down", status: 503 });
  offset += 11 * 60_000;
  await ok("POST", `/v1/publications/${a2aPub}/refresh`, alice.key);
  v = await until(async () => {
    const x = (await call("GET", `/v1/publications/${a2aPub}`, alice.key)).json;
    return x.refresh.lastOutcome === "failed" && !x.refresh.inProgress ? x : undefined;
  }, "failed refresh", 60_000);
  assert.equal(v.state, "published");
  assert.equal(v.refresh.consecutiveFailures, 1);
  assert.match(v.lastError.message, /server-error|503/);
  assert.ok(Date.parse(v.refresh.nextAt) > now().getTime() + 24 * 3600_000, "backed off past the normal interval");
  assert.ok(v.capabilities.filter((k: any) => k.status === "active").length >= 2, "an unavailable document retires nothing");
  assert.notEqual(v.resource.status, "retired");
  const hist = await ok("GET", `/v1/publications/${a2aPub}/history`, alice.key);
  assert.ok(hist.refreshes.length >= 3);
  assert.ok(hist.refreshes.some((r: any) => r.taskStatus === "dead-letter" && r.error));
  files.set("/.well-known/agent-card.json", { type: "application/json", body: agentCard() });
});

test("organization, OpenAPI document, DNS TXT ownership, org-only visibility with no leaks", async () => {
  // Acme submits its OpenAPI document for its private API, visible to its organization only.
  const c = await ok("POST", "/v1/publications", acme.key, { protocol: "openapi", url: "https://api.weather.example/openapi.json", document: weatherApi(["current", "forecast", "radar"]), scope: "org:acme" });
  oasPub = c.publication.id;
  assert.equal(c.publication.scope, "org:acme");
  // Alice cannot publish into Acme's organization.
  assert.equal((await call("POST", "/v1/publications", alice.key, { protocol: "openapi", url: "https://x.example/openapi.json", document: weatherApi(["a"]), scope: "org:acme" })).status, 403);
  // http challenge on an unreachable https origin would fail; DNS is the method for this host.
  const ch = await ok("POST", `/v1/publications/${oasPub}/challenges`, acme.key, { method: "dns" });
  assert.equal(ch.instructions.name, "_appport-search.api.weather.example");
  const miss = await ok("POST", `/v1/publications/${oasPub}/challenges/${ch.id}/verify`, acme.key);
  assert.equal(miss.outcome, "failed");
  assert.match(miss.reason, /dns ENOTFOUND|no TXT/);
  onDns(ch);
  const ok2 = await ok("POST", `/v1/publications/${oasPub}/challenges/${ch.id}/verify`, acme.key);
  assert.equal(ok2.outcome, "verified");
  assert.equal(ok2.evidence.kind, "dns-txt");
  assert.ok(dns.queries.some((q) => q.name === "_appport-search.api.weather.example" && q.type === 16), "the real resolver asked the DNS server");
  const v = await ok("POST", `/v1/publications/${oasPub}/publish`, acme.key);
  assert.equal(v.state, "published");
  assert.deepEqual(v.capabilities.map((x: any) => x.name).sort(), ["current", "forecast", "radar"].map((x) => `Weather ${x} for a city`).sort());
  await settled();

  const inOrg = await ok("POST", "/v1/discover", orgReaderKey, { intent: "weather forecast city", types: ["capability"] });
  const hit = inOrg.results.find((r: any) => r.native?.id === "forecast");
  assert.ok(hit);
  // Public callers see nothing of it: not in results, facets, totals or direct reads.
  const pub = await ok("POST", "/v1/discover", readerKey, { intent: "weather forecast city", types: ["capability"] });
  assert.ok(!JSON.stringify(pub).includes("api.weather.example"));
  assert.equal((await call("GET", `/v1/capabilities/${encodeURIComponent(hit.id)}`, readerKey)).status, 404);
  assert.equal((await call("GET", `/v1/resources/${encodeURIComponent(v.resource.id)}`, readerKey)).status, 404);
  const q = await ok("GET", "/v1/search?q=Acme%20Weather", readerKey);
  assert.ok(!JSON.stringify(q).includes("Acme Weather"));
});

test("document updates: new claims, operations added and removed, prior contracts readable", async () => {
  const before = await ok("GET", `/v1/publications/${oasPub}`, acme.key);
  const radar = before.capabilities.find((x: any) => /radar/.test(x.name));
  const r = await ok("POST", `/v1/publications/${oasPub}/document`, acme.key, { document: weatherApi(["current", "forecast", "alerts"]) });
  assert.ok(r.recorded);
  const v = r.publication;
  assert.equal(v.capabilities.find((x: any) => x.id === radar.id)?.status, "retired");
  assert.ok(v.capabilities.some((x: any) => /alerts/.test(x.name) && x.status === "active"));
  // Invalid documents are refused and change nothing.
  assert.equal((await call("POST", `/v1/publications/${oasPub}/document`, acme.key, { document: "{not json" })).status, 400);
  // Oversized documents are refused.
  assert.equal((await call("POST", `/v1/publications/${oasPub}/document`, acme.key, { document: "x".repeat(1_100_000) })).status, 400);
  const h = await ok("GET", `/v1/publications/${oasPub}/history`, acme.key);
  assert.ok(h.ledger.observations.length >= 2);
  assert.ok(h.ledger.events.some((e: any) => e.kind === "created"));
});

test("MCP: server.json + tools; a partial tools/list retires nothing", async () => {
  const server = JSON.stringify({ name: "io.example/weather", description: "Weather tools.", version: "1.0.0", remotes: [{ type: "streamable-http", url: "https://mcp.weather.example/mcp" }] });
  // The URL must be a remote the server.json states.
  assert.equal((await call("POST", "/v1/publications", acme.key, { protocol: "mcp", url: "https://other.example/mcp", document: server })).status, 400);
  const c = await ok("POST", "/v1/publications", acme.key, { protocol: "mcp", url: "https://mcp.weather.example/mcp", document: server, tools: spec("mcp-2025-11-25-tools-list-complete.json") });
  mcpPub = c.publication.id;
  await prove(mcpPub, acme.key, "dns", onDns);
  let v = await ok("POST", `/v1/publications/${mcpPub}/publish`, acme.key);
  assert.equal(v.state, "published");
  assert.equal(v.capabilities.length, 2);
  // A paginated (partial) list mentions one tool only: the other is not retired.
  const partial = JSON.parse(spec("mcp-2025-11-25-tools-list-complete.json"));
  const list = partial.result ?? partial;
  list.tools = list.tools.slice(0, 1);
  list.nextCursor = "page-2";
  v = (await ok("POST", `/v1/publications/${mcpPub}/document`, acme.key, { kind: "tools", document: JSON.stringify(partial) })).publication;
  assert.deepEqual(v.capabilities.map((x: any) => x.status), ["active", "active"]);
});

test("withdrawal is not unavailability; reactivation keeps identity", async () => {
  const before = await ok("GET", `/v1/publications/${a2aPub}`, alice.key);
  const r = await ok("POST", `/v1/publications/${a2aPub}/retire`, alice.key, { reason: "sunsetting this agent" });
  assert.equal(r.state, "retired");
  assert.equal(r.resource.status, "retired");
  assert.ok(r.capabilities.every((x: any) => x.status === "retired"));
  const h = await ok("GET", `/v1/publications/${a2aPub}/history`, alice.key);
  const ev = h.ledger.events.at(-1);
  assert.equal(ev.to, "retired");
  assert.equal(ev.actor, `publisher:${alice.id}`);
  assert.match(ev.reason, /publisher withdrew: sunsetting/);
  // Retired resources stay inspectable.
  assert.equal((await call("GET", `/v1/resources/${encodeURIComponent(before.resource.id)}`, readerKey)).status, 200);
  const back = await ok("POST", `/v1/publications/${a2aPub}/reactivate`, alice.key, {});
  assert.equal(back.state, "published");
  assert.equal(back.resource.id, before.resource.id);
  assert.equal(back.resource.status, "active");
  assert.ok(back.capabilities.filter((x: any) => x.status === "active").length >= before.capabilities.filter((x: any) => x.status === "active").length);
});

test("ownership expires: verification-expired, the resource stays, updates wait for a new proof", async () => {
  offset += 31 * DAY;
  {
    const v = await ok("GET", `/v1/publications/${oasPub}`, acme.key);
    assert.equal(v.state, "verification-expired");
    assert.equal(v.ownership.status, "expired");
    assert.equal(v.resource.status, "active");
    assert.equal((await call("POST", `/v1/publications/${oasPub}/document`, acme.key, { document: weatherApi(["current"]) })).status, 403);
    const cap = await ok("POST", "/v1/discover", orgReaderKey, { intent: "weather forecast city", types: ["capability"] });
    const detail = await ok("GET", `/v1/capabilities/${encodeURIComponent(cap.results.find((r: any) => r.native?.id === "forecast").id)}`, orgReaderKey);
    assert.equal(detail.providers.find((p: any) => p.publisher).publisher.ownership.state, "expired");
    // Prove it again (the DNS record is still there).
    await prove(oasPub, acme.key, "dns", onDns);
    assert.equal((await ok("GET", `/v1/publications/${oasPub}`, acme.key)).state, "published");
  }
});

test("visibility change withdraws from the old scope and starts a draft in the new one", async () => {
  const r = await ok("POST", `/v1/publications/${mcpPub}/visibility`, acme.key, { scope: "org:acme" });
  assert.notEqual(r.id, mcpPub);
  assert.equal(r.scope, "org:acme");
  assert.equal(r.state, "draft");
  assert.equal((await ok("GET", `/v1/publications/${mcpPub}`, acme.key)).state, "retired");
  assert.equal((await call("POST", `/v1/publications/${r.id}/visibility`, bob.key, { scope: "public" })).status, 404);
  // Ownership is proven for the identity, not the scope, and carries over; here it lapsed with
  // the clock moved 31 days (it is not renewed automatically once expired), so prove it again.
  assert.equal(r.ownership.status, "expired");
  await prove(r.id, acme.key, "dns", onDns);
  const p = await ok("POST", `/v1/publications/${r.id}/publish`, acme.key);
  assert.equal(p.state, "published");
  await settled();
  const pub = await ok("POST", "/v1/discover", readerKey, { intent: "weather tools", types: ["mcp_server"] });
  assert.ok(!JSON.stringify(pub).includes("mcp.weather.example"), "withdrawn from public");
});

test("revalidation: ownership in its last 7 days is re-checked with the served token and extended", async () => {
  const before = await ok("GET", `/v1/publications/${oasPub}`, acme.key);
  assert.equal(before.ownership.status, "verified");
  offset += Date.parse(before.ownership.expiresAt) - now().getTime() - 3 * DAY;
  const after = await until(async () => {
    const v = (await call("GET", `/v1/publications/${oasPub}`, acme.key)).json;
    return v.ownership.expiresAt > before.ownership.expiresAt ? v : undefined;
  }, "revalidation");
  assert.equal(after.state, "published");
  const h = await ok("GET", `/v1/publications/${oasPub}/history`, acme.key);
  assert.ok(h.audit.some((a: any) => a.action === "ownership.revalidate" && a.outcome === "ok" && a.actor === "service:revalidation"));
  // Each check is evidence on the resource: the latest verified record, with its own expiry.
  assert.equal(h.ledger.ownership.targets[`publisher:${acme.id}`].state, "verified");
  assert.equal(h.ledger.ownership.targets[`publisher:${acme.id}`].expiresAt, after.ownership.expiresAt);
});

test("transfer: offered, accepted, proven by the recipient; provenance kept", async () => {
  await ok("POST", `/v1/publications/${appPub}/transfer`, alice.key, { toPublisherId: bob.id });
  // Bob can see the offer, cannot complete it without accepting and proving ownership.
  assert.equal((await call("POST", `/v1/publications/${appPub}/challenges`, bob.key, { method: "http" })).status, 404);
  await ok("POST", `/v1/publications/${appPub}/accept`, bob.key);
  const c = await ok("POST", `/v1/publications/${appPub}/challenges`, bob.key, { method: "http" });
  onApp(c);
  const done = await ok("POST", `/v1/publications/${appPub}/challenges/${c.id}/verify`, bob.key);
  assert.equal(done.transferred, true);
  assert.equal(done.publication.publisherId, bob.id);
  // Alice no longer manages it; Bob does.
  assert.equal((await call("GET", `/v1/publications/${appPub}`, alice.key)).status, 404);
  const h = await ok("GET", `/v1/publications/${appPub}/history`, bob.key);
  assert.deepEqual(h.ledger.registrations.map((e: any) => [e.action, e.publisherId, e.fromPublisherId ?? null]), [
    ["registered", alice.id, null],
    ["transferred", bob.id, alice.id],
  ]);
  assert.equal(h.ledger.ownership.targets[`publisher:${alice.id}`].state, "failed");
  assert.equal(h.ledger.ownership.targets[`publisher:${bob.id}`].state, "verified");
  await settled();
  const cap = await ok("POST", "/v1/discover", readerKey, { intent: "create an invoice", types: ["capability"] });
  const detail = await ok("GET", `/v1/capabilities/${encodeURIComponent(cap.results.find((r: any) => r.native?.id === "invoice.create").id)}`, readerKey);
  assert.equal(detail.providers.find((p: any) => p.publisher).publisher.identity.name, "Bob Tools");
});

test("operator: suspend and unsuspend; a suspended publication cannot be changed by its publisher", async () => {
  const s = await ok("POST", `/v1/admin/publications/${oasPub}`, adminKey, { action: "suspend", reason: "abuse report under review" });
  assert.equal(s.state, "suspended");
  assert.equal(s.resource.status, "suspended");
  assert.equal((await call("POST", `/v1/publications/${oasPub}/retire`, acme.key)).status, 403);
  const u = await ok("POST", `/v1/admin/publications/${oasPub}`, adminKey, { action: "unsuspend", reason: "resolved" });
  assert.equal(u.state, "published");
  assert.equal((await call("POST", `/v1/admin/publications/${oasPub}`, acme.key, { action: "suspend", reason: "x" })).status, 403);
});

test("concurrent publication: one draft per URL and scope; one challenge verifies once", async () => {
  const body = { protocol: "openapi", url: "https://api.weather.example/v2/openapi.json", document: weatherApi(["now"]), scope: "org:acme" };
  const results = await Promise.all([1, 2, 3, 4].map(() => call("POST", "/v1/publications", acme.key, body)));
  const ids = new Set(results.filter((r) => r.status === 200).map((r) => r.json.publication.id));
  assert.equal(ids.size, 1);
  const id = [...ids][0]!;
  const c = await ok("POST", `/v1/publications/${id}/challenges`, acme.key, { method: "dns" });
  onDns(c);
  const verifies = await Promise.all([1, 2, 3].map(() => call("POST", `/v1/publications/${id}/challenges/${c.id}/verify`, acme.key)));
  assert.equal(verifies.filter((r) => r.status === 200 && r.json.outcome === "verified").length, 1, JSON.stringify(verifies.map((v) => [v.status, v.json?.outcome ?? v.json?.error?.message])));
});

test("a URL that never answers: retried by the durable job, recorded as a failure, nothing published", async () => {
  files.set("/broken/openapi.json", { type: "text/plain", body: "down", status: 503 });
  const c = await ok("POST", "/v1/publications", alice.key, { protocol: "openapi", url: url("/broken/openapi.json") });
  await prove(c.publication.id, alice.key, "http", onDocs);
  await ok("POST", `/v1/publications/${c.publication.id}/publish`, alice.key);
  const v = await publishedOrFailed(c.publication.id, alice.key);
  assert.equal(v.state, "draft");
  assert.ok(!v.resource);
  assert.match(v.lastError.message, /server-error|503/);
  const tries = docRequests.filter((r) => r.path === "/broken/openapi.json").length;
  assert.equal(tries, 3, "three attempts with backoff, then a dead letter");
});

test("web: a page published from its URL with its structured metadata", async () => {
  files.set("/tides/", {
    type: "text/html",
    body: `<!doctype html><html><head><title>Harbour tide tables</title><meta name="description" content="Daily tide tables for the harbour, published by Alice."><script type="application/ld+json">{"@context":"https://schema.org","@type":"Dataset","name":"Harbour tide tables","description":"Daily high and low tides"}</script></head><body><h1>Tide tables</h1><p>High and low tides for every day of the year.</p></body></html>`,
  });
  const c = await ok("POST", "/v1/publications", alice.key, { protocol: "web", url: url("/tides/") });
  const preview = await ok("GET", `/v1/publications/${c.publication.id}/preview`, alice.key);
  assert.ok(preview.resources.length >= 1);
  await prove(c.publication.id, alice.key, "http", onDocs);
  await ok("POST", `/v1/publications/${c.publication.id}/publish`, alice.key);
  const v = await publishedOrFailed(c.publication.id, alice.key);
  assert.equal(v.state, "published", JSON.stringify(v));
  assert.ok(v.resource.labels.includes("ownership-verified"));
  await settled();
  const found = await ok("GET", "/v1/search?q=harbour%20tide%20tables", readerKey);
  assert.ok(found.results.some((r: any) => r.id === v.resource.id), JSON.stringify(found.results.map((r: any) => r.title)));
});

test("publisher keys: create, rotate and revoke their own; the old secret stops at once", async () => {
  const k = await ok("POST", "/v1/publisher/keys", alice.key, { name: "ci" });
  secrets.push(k.secret);
  assert.deepEqual(k.key.permissions, ["search.read", "search.publish"]);
  assert.equal((await call("GET", "/v1/publications", k.secret)).status, 200);
  const rotated = await ok("POST", `/v1/publisher/keys/${k.key.id}/rotate`, alice.key);
  secrets.push(rotated.secret);
  assert.equal((await call("GET", "/v1/publications", k.secret)).status, 401);
  assert.equal((await call("GET", "/v1/publications", rotated.secret)).status, 200);
  await ok("POST", `/v1/publisher/keys/${rotated.key.id}/revoke`, alice.key);
  assert.equal((await call("GET", "/v1/publications", rotated.secret)).status, 401);
  const audit = (await ok("GET", "/v1/publisher", alice.key)).audit.map((a: any) => a.action);
  for (const a of ["key.create", "key.rotate", "key.revoke"]) assert.ok(audit.includes(a), a);
});

test("audit, secrets and rebuild: consequential operations are recorded; no secret or token leaks; the index rebuilds to the same answers", async () => {
  const h = await ok("GET", `/v1/publications/${oasPub}/history`, acme.key);
  const actions = h.audit.map((a: any) => `${a.action}:${a.outcome}`);
  for (const a of ["publication.create:ok", "ownership.challenge:ok", "ownership.verify:failed", "ownership.verify:ok", "publication.published:ok", "publication.document:ok", "publication.suspend:ok", "publication.unsuspend:ok"]) assert.ok(actions.includes(a), `${a} in ${actions.join(", ")}`);
  assert.ok(h.challenges.length >= 1 && h.challenges.every((c: any) => !("token" in c) && !("tokenDigest" in c)));

  // No Search key secret is stored anywhere in the database.
  const dump: string[] = [];
  for (const collection of ["publications", "publication_challenges", "publisher_audit", "publication_refreshes", "search_grants", "observations", "statements", "verifications"]) {
    const page = await rt.db.query({ collection, limit: 1000 } as never);
    dump.push(JSON.stringify(page.records));
  }
  const all = dump.join("\n");
  for (const s of secrets) assert.ok(!all.includes(s), "a key secret was stored");

  await settled();
  const intents = ["create an invoice", "severe weather alerts route", "weather forecast city"];
  const answers = async () => Promise.all(intents.map(async (i) => [(await ok("POST", "/v1/discover", readerKey, { intent: i, types: ["capability"], limit: 20 })).results.map((r: any) => [r.id, r.score]), (await ok("POST", "/v1/discover", orgReaderKey, { intent: i, types: ["capability"], limit: 20 })).results.map((r: any) => [r.id, r.score])]));
  const before = await answers();
  await ok("POST", "/v1/admin/rebuild", adminKey);
  await until(async () => (await readState(rt.ledger.db))?.rebuild?.state === "completed" && !(await rt.db.collection("search_index_requests").get("rebuild")), "rebuild", 60_000);
  await settled();
  assert.deepEqual(await answers(), before);
});

test("CLI: publisher create (operator) and publish (publisher) against the running service", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "appport-search-publish-cli-"));
  try {
    const created = await run(process.execPath, [CLI, "publisher", "create", "--name", "Carol CLI", "--json", "--data-dir", dir], { cwd, env: { ...process.env, APPPORT_SEARCH_API_KEY: "" } });
    const carol = JSON.parse(created.stdout);
    secrets.push(carol.secret);
    assert.match(carol.env, /^APPPORT_SEARCH_API_KEY=/);
    const env = { ...process.env, APPPORT_SEARCH_API_KEY: carol.secret };
    writeFileSync(join(cwd, "openapi.json"), weatherApi(["tides"]));
    // First run: draft, preview, challenge; the file is not served yet, so it stops with instructions.
    const first = await run(process.execPath, [CLI, "publish", url("/carol/openapi.json"), "--protocol", "openapi", "--document", "openapi.json", "--url", http.url], { cwd, env }).catch((e) => e);
    assert.equal(first.code, 3, first.stderr);
    assert.match(first.stdout, /Preview: api; 1 capabilities/);
    const token = /^\s+(appport-search-verification=\S+)$/m.exec(first.stdout)?.[1];
    assert.ok(token, first.stdout);
    files.set(WELL_KNOWN, { type: "text/plain", body: `${token}\n` });
    // Second run, the same command: verified and published.
    const second = await run(process.execPath, [CLI, "publish", url("/carol/openapi.json"), "--protocol", "openapi", "--document", "openapi.json", "--url", http.url], { cwd, env });
    assert.match(second.stdout, /Ownership verified \(http\)/);
    assert.match(second.stdout, /state\s+published/);
    assert.match(second.stdout, /grants no authority/);
    const status = await run(process.execPath, [CLI, "publish", "status", "--json", "--url", http.url], { cwd, env });
    assert.equal(JSON.parse(status.stdout).publications[0].state, "published");
    // A useful error for a non-publisher key.
    const wrong = await run(process.execPath, [CLI, "publish", "status", "--url", http.url], { cwd, env: { ...process.env, APPPORT_SEARCH_API_KEY: readerKey } }).catch((e) => e);
    assert.equal(wrong.code, 2);
    assert.match(wrong.stderr, /not a publisher key/);
    const list = await run(process.execPath, [CLI, "publisher", "list", "--data-dir", dir], { cwd, env: { ...process.env, APPPORT_SEARCH_API_KEY: "" } });
    assert.match(list.stdout, /Carol CLI/);
    assert.match(list.stdout, /published\s+openapi/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("dashboard: a publisher key works on /ui/publisher (same origin) and nowhere else; claims and checks are shown as such", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${http.url}/ui/publisher`);
    await page.fill("#key", alice.key);
    await page.click("#key-form button");
    await page.waitForSelector(".pub");
    const text = await page.textContent("#list");
    assert.match(text!, /published/);
    assert.match(text!, /Ownership: (verified|expired)/);
    assert.match(text!, /Proves control of the canonical origin|not currently proven/);
    assert.doesNotMatch(text!, /score|trusted|badge/i);
    // A POST from the page (the browser sends Origin) is accepted for a publisher key.
    await page.selectOption("#protocol", "web");
    await page.fill("#url", url("/dashboard-page/"));
    await page.click("#create-form button");
    await page.waitForFunction(() => document.querySelector("#list")!.textContent!.includes("/dashboard-page/"));
    assert.equal(await page.textContent("#msg"), "");
    assert.deepEqual(errors, []);
    // The same key from another origin is refused (it is not a browser key).
    const elsewhere = await fetch(`${http.url}/v1/publications`, { headers: { authorization: `Bearer ${alice.key}`, origin: "https://evil.example" } });
    assert.equal(elsewhere.status, 403);
  } finally {
    await browser.close();
  }
});

test("nothing was invoked: Search sent no credential anywhere and called no capability", () => {
  assert.deepEqual(app.calls, []);
  assert.ok(app.requests.every((r) => r.authorization === "absent"));
  assert.ok(docRequests.every((r) => !r.authorization));
});
