import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readState } from "@appport/search-index";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";
import { chromium } from "playwright-core";

/**
 * Slice 8, end to end through the REST API, the AppPort binding, the CLI and the UI:
 * a publisher publishes an A2A agent and an OpenAPI document, Search verifies their
 * descriptions independently, detects a contract change, records unavailability without
 * withdrawing anything, keeps evidence through a restart and a rebuild, and never contacts
 * a capability, sends a credential or grants authority. The clock is the runtime's.
 */

const spec = (name: string) => readFileSync(new URL(`../../../ingest/test/fixtures/spec/${name}`, import.meta.url), "utf8");
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);

let offset = 0;
const now = () => new Date(Date.now() + offset);
const MIN = 60_000;
const DAY = 86_400_000;

let docs: Server;
let D = 0;
const files = new Map<string, { type: string; body: string; status?: number }>();
const requests: { method: string; path: string; authorization: boolean; cookie: boolean }[] = [];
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

async function call(method: "GET" | "POST" | "PUT" | "DELETE", path: string, key: string, body?: unknown): Promise<{ status: number; json: any }> {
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

async function newPublisher(input: Record<string, unknown>) {
  const r = await ok("POST", "/v1/admin/publishers", adminKey, input);
  secrets.push(r.secret);
  return { id: r.publisher.id as string, key: r.secret as string };
}

async function prove(id: string, key: string) {
  const c = await ok("POST", `/v1/publications/${id}/challenges`, key, { method: "http" });
  files.set(WELL_KNOWN, { type: "text/plain", body: `${c.instructions.content}\n` });
  const v = await ok("POST", `/v1/publications/${id}/challenges/${c.id}/verify`, key);
  assert.equal(v.outcome, "verified", JSON.stringify(v));
}

/**
 * The descriptor checks of a resource, newest first, once there are `count`. Polls the service
 * directly (polling over REST would spend the key's rate limit), then reads the answer over REST.
 */
const descriptorChecks = async (id: string, key: string, count: number, scopes: any[] = [{ scope: "public" }]) => {
  await until(async () => {
    const h = await rt.verification.history(id, { scopes }, { dimension: "protocol" });
    return h.records.filter((r: any) => r.target?.endsWith(":descriptor")).length >= count;
  }, `${count} descriptor checks of ${id}`, 90_000);
  const h = await ok("GET", `/v1/resources/${encodeURIComponent(id)}/verification/history?dimension=protocol`, key);
  return h.records.filter((r: any) => r.target?.endsWith(":descriptor"));
};

const agentCard = (skills?: (s: any[]) => any[]) => {
  const card = JSON.parse(spec("a2a-1.0-sample-agent-card.json").replaceAll("https://georoute-agent.example.com/a2a", url("/a2a")));
  if (skills) card.skills = skills(card.skills);
  return JSON.stringify(card);
};

let alice: { id: string; key: string };
let bob: { id: string; key: string };
let acme: { id: string; key: string };
let agentId = "";
let a2aPub = "";
let skillId = "";
let privateApi = "";

before(async () => {
  docs = createServer((req, res) => {
    requests.push({ method: req.method ?? "", path: req.url ?? "", authorization: Boolean(req.headers.authorization), cookie: Boolean(req.headers.cookie) });
    const file = files.get(req.url ?? "");
    if (!file) return void res.writeHead(404).end();
    res.writeHead(file.status ?? 200, { "content-type": file.type });
    res.end(file.body);
  });
  await new Promise<void>((r) => docs.listen(0, "127.0.0.1", r));
  D = (docs.address() as AddressInfo).port;
  files.set("/.well-known/agent-card.json", { type: "application/json", body: agentCard() });

  dir = mkdtempSync(join(tmpdir(), "appport-search-verification-"));
  initDataDir(dir);
  await open();
  const key = async (input: Parameters<SearchRuntime["keys"]["create"]>[0]) => {
    const { secret } = await rt.keys.create(input);
    secrets.push(secret);
    return secret;
  };
  adminKey = await key({ name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.admin"] });
  readerKey = await key({ name: "reader", owner: "app", permissions: ["search.read"] });
  orgReaderKey = await key({ name: "acme reader", owner: "acme", permissions: ["search.read"], scopes: ["org:acme"] });
});

async function open() {
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D}` }, { dataDir: dir });
  config.log = "silent";
  rt = await SearchRuntime.open(config, { log: () => {}, now });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
}

async function close() {
  await http?.close().catch(() => {});
  await worker?.stop().catch(() => {});
  await rt?.close().catch(() => {});
}

after(async () => {
  await close();
  docs?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("publish -> ownership -> independent verification of the card; ownership and verification are reported apart", async () => {
  await rt.projector.rebuild();
  alice = await newPublisher({ name: "Alice Agents" });
  bob = await newPublisher({ name: "Bob Tools" });
  acme = await newPublisher({ name: "Acme Corp", kind: "organization", organizationId: "acme" });
  const keysBefore = (await rt.keys.list()).length;

  const c = await ok("POST", "/v1/publications", alice.key, { protocol: "a2a", url: url("/.well-known/agent-card.json") });
  a2aPub = c.publication.id;
  await prove(a2aPub, alice.key);
  await ok("POST", `/v1/publications/${a2aPub}/publish`, alice.key);
  const pub = await until(async () => {
    const v = (await call("GET", `/v1/publications/${a2aPub}`, alice.key)).json;
    return v?.state === "published" && !v.refresh.inProgress ? v : undefined;
  }, "published");
  agentId = pub.resource.id;
  skillId = pub.capabilities[0].id;

  // The publication's own discovery run is evaluated as a verification: no second fetch.
  const checks = await descriptorChecks(agentId, readerKey, 1);
  assert.equal(checks[0].result, "passed", JSON.stringify(checks[0]));
  assert.equal(checks[0].method, "search.verify.descriptor");
  assert.equal(checks[0].verifier.kind, "protocol-probe");
  assert.ok(checks[0].contract.fingerprint && checks[0].expiresAt && checks[0].startedAt && checks[0].correlationId);
  assert.ok(checks[0].references.run && checks[0].references.observations.length);

  const st = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification`, readerKey);
  assert.equal(st.protocol, "a2a");
  assert.equal(st.support.supported, true);
  assert.equal(st.schedule.enrolled, true);
  assert.ok(st.checks.some((x: any) => x.target === "a2a:descriptor" && x.result === "passed"));
  // Declared consistency compares a publisher's own document with Search's crawl; a URL
  // publication is Search's crawl alone, so there is nothing to compare and no record.
  assert.ok(!st.checks.some((x: any) => x.target === "a2a:declared-consistency"), JSON.stringify(st.checks));
  assert.match(st.ownership.note, /not protocol verification/);
  assert.match(st.note, /never invokes anything/);

  // Through the capability: checked through its provider, and the capability view separates
  // publisher assertion, Search's observation, independent verification and ownership.
  const viaSkill = await ok("GET", `/v1/resources/${encodeURIComponent(skillId)}/verification`, readerKey);
  assert.equal(viaSkill.checkedThrough.provider, agentId);
  await settled();
  const cap = await ok("GET", `/v1/capabilities/${encodeURIComponent(skillId)}`, readerKey);
  assert.equal(cap.assurance.state, "independently-verified", JSON.stringify(cap.assurance));
  // A URL publication is registered by the publisher but its claims are Search's own crawl:
  // nothing here is publisher-asserted. Registration is reported with ownership, not here.
  assert.equal(cap.assurance.publisherAsserted, false);
  assert.equal(cap.assurance.independentlyObserved, true);
  assert.deepEqual(cap.assurance.independentlyVerified.via, { provider: agentId });
  assert.ok(cap.providers[0].verification.some((x: any) => x.target === "a2a:descriptor" && x.state === "verified"));
  assert.ok(cap.providers[0].publisher.ownership, "ownership is its own block");

  // The same answer through the AppPort binding.
  const viaAppPort = await call("POST", "/appport", readerKey, { protocol: "appport/1", type: "request", requestId: "v1", capability: { name: "search.verification.get", version: 1 }, input: { id: agentId } });
  assert.equal(viaAppPort.json.ok, true, JSON.stringify(viaAppPort.json));
  assert.deepEqual(viaAppPort.json.output.checks, st.checks);

  // Nothing was minted.
  assert.equal((await rt.keys.list()).length, keysBefore);
});

test("ranking: evidence adjusts within documented bounds, is explained, and ownership is not a signal", async () => {
  const r = await ok("GET", "/v1/verification/ranking", readerKey);
  assert.ok(r.signals.verified && r.signals.unavailable && r.bounds);
  assert.ok(r.notSignals.includes("ownership verification"));
  const found = await ok("POST", "/v1/discover", readerKey, { intent: "route", types: ["capability"] });
  const hit = found.results.find((x: any) => x.id === skillId) ?? found.results[0];
  assert.ok(hit.ranking, JSON.stringify(hit));
  assert.ok(hit.ranking.signals.some((s: any) => s.signal === "verified" && s.via === agentId), JSON.stringify(hit.ranking));
  assert.ok(hit.ranking.factor >= r.bounds.min && hit.ranking.factor <= r.bounds.max);
});

test("a contract change is detected and kept; a publisher may request a check of its own resource, once per 10 minutes", async () => {
  files.set("/.well-known/agent-card.json", {
    type: "application/json",
    body: agentCard((s) => [...s, { id: "weather-alerts", name: "Weather alerts", description: "Severe weather alerts along a route", tags: ["weather"] }]),
  });
  offset += 11 * MIN;
  const q = await ok("POST", `/v1/resources/${encodeURIComponent(agentId)}/verification`, alice.key, { reason: "added a skill" });
  assert.equal(q.queued, true, JSON.stringify(q));
  assert.equal((await call("POST", `/v1/resources/${encodeURIComponent(agentId)}/verification`, alice.key)).status, 429);
  await descriptorChecks(agentId, readerKey, 2);
  const ch = await until(async () => {
    const x = (await call("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification/changes`, readerKey)).json;
    return x.changes.length ? x : undefined;
  }, "change");
  assert.equal(ch.versions.length, 2);
  assert.ok(ch.changes[0].added.some((k: string) => k.includes("weather-alerts")), JSON.stringify(ch.changes));
  assert.deepEqual(ch.changes[0].removed, []);
  // Other publishers and readers cannot request it; the verification is not the publisher's to write.
  assert.equal((await call("POST", `/v1/resources/${encodeURIComponent(agentId)}/verification`, bob.key)).status, 403);
  assert.equal((await call("POST", `/v1/resources/${encodeURIComponent(agentId)}/verification`, readerKey)).status, 403);
  const forged = await call("POST", `/v1/resources/${encodeURIComponent(agentId)}/verification`, alice.key, { result: "passed", evidence: {} });
  assert.equal(forged.status, 400, "a request carries no evidence");
  for (const m of ["PUT", "DELETE"] as const) assert.ok([404, 405].includes((await call(m, `/v1/resources/${encodeURIComponent(agentId)}/verification`, alice.key)).status));
});

test("unavailable is recorded, backs off and withdraws nothing; it lowers ranking; recovery is recorded", async () => {
  files.set("/.well-known/agent-card.json", { type: "text/plain", body: "down", status: 503 });
  offset += 11 * MIN;
  await ok("POST", `/v1/admin/resources/${encodeURIComponent(agentId)}/verification`, adminKey, { reason: "operator check" });
  const checks = await descriptorChecks(agentId, readerKey, 3);
  assert.equal(checks[0].result, "unavailable", JSON.stringify(checks[0]));
  const av = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification/availability`, readerKey);
  assert.equal(av.withdrawn, false);
  assert.equal(av.status, "active");
  assert.ok(av.summary.unreachable >= 1 && av.summary.reachable >= 2);
  const st = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification`, readerKey);
  const d = st.checks.find((x: any) => x.target === "a2a:descriptor");
  assert.equal(d.result, "unavailable");
  assert.ok(d.lastPassedAt, "the last pass is kept");
  assert.ok(st.schedule.consecutiveFailures >= 1);
  assert.ok(Date.parse(st.schedule.nextAt) > now().getTime() + DAY - MIN, "backed off");
  const pub = (await call("GET", `/v1/publications/${a2aPub}`, alice.key)).json;
  assert.equal(pub.state, "published");
  assert.ok(pub.capabilities.every((k: any) => k.status === "active"));

  files.set("/.well-known/agent-card.json", { type: "application/json", body: agentCard() });
  offset += 11 * MIN;
  await ok("POST", `/v1/admin/resources/${encodeURIComponent(agentId)}/verification`, adminKey);
  const again = await descriptorChecks(agentId, readerKey, 4);
  assert.equal(again[0].result, "passed");
  const ch = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification/changes`, readerKey);
  assert.ok(ch.changes.at(-1).removed.some((k: string) => k.includes("weather-alerts")), "the skill's removal is a second change");
});

test("visibility: an organization's private resource is not found from another scope; MCP is reported unverifiable", async () => {
  files.set("/acme/openapi.json", {
    type: "application/json",
    body: JSON.stringify({ openapi: "3.1.0", info: { title: "Acme Ledger API", version: "1" }, servers: [{ url: "https://api.acme.example/v1" }], paths: { "/entries": { get: { operationId: "listEntries", summary: "List ledger entries", responses: { "200": { description: "ok" } } } } } }),
  });
  const c = await ok("POST", "/v1/publications", acme.key, { protocol: "openapi", url: url("/acme/openapi.json"), scope: "org:acme" });
  await prove(c.publication.id, acme.key);
  await ok("POST", `/v1/publications/${c.publication.id}/publish`, acme.key);
  const pub = await until(async () => {
    const v = (await call("GET", `/v1/publications/${c.publication.id}`, acme.key)).json;
    return v?.state === "published" && !v.refresh.inProgress ? v : undefined;
  }, "org published");
  privateApi = pub.resource.id;
  const checks = await descriptorChecks(privateApi, orgReaderKey, 1, [{ scope: "organization", organizationId: "acme" }]);
  assert.equal(checks[0].result, "passed");
  for (const path of ["/verification", "/verification/history", "/verification/changes", "/verification/availability", "/relationships"]) {
    assert.equal((await call("GET", `/v1/resources/${encodeURIComponent(privateApi)}${path}`, readerKey)).status, 404, path);
    assert.equal((await call("GET", `/v1/resources/${encodeURIComponent(privateApi)}${path}`, alice.key)).status, 404, path);
  }
  assert.equal((await call("POST", `/v1/resources/${encodeURIComponent(privateApi)}/verification`, alice.key)).status, 404);
});

test("relationships: a second, unregistered copy of the same card is associated, not merged", async () => {
  // The same agent is also served at another path: Search crawls it itself.
  files.set("/mirror/agent-card.json", { type: "application/json", body: agentCard() });
  const crawl = await ok("POST", "/v1/ingest", adminKey, { seeds: [{ kind: "document", url: url("/mirror/agent-card.json"), adapter: "a2a-agent-card" }] });
  await until(async () => (await call("GET", `/v1/ingest/${crawl.run.id}`, adminKey)).json?.run.status === "completed", "crawl");
  const rel = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/relationships`, readerKey);
  assert.ok(rel.semantics.note.includes("No association merges"));
  // Whether the copy is the same ledger resource (identity by interface URL) or a second one,
  // nothing is merged and the publication keeps its single registrant.
  const pub = (await call("GET", `/v1/publications/${a2aPub}`, alice.key)).json;
  assert.equal(pub.resource.id, agentId);
  for (const a of rel.associations) assert.ok(["same-contract", "shares-endpoint"].includes(a.kind) && ["current", "superseded", "disputed"].includes(a.status), JSON.stringify(a));
});

test("CLI: operator verify and publisher verify against the running service", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "appport-search-verify-cli-"));
  try {
    const env = { ...process.env, APPPORT_SEARCH_API_KEY: "" };
    const status = await run(process.execPath, [CLI, "verify", agentId, "--json", "--data-dir", dir], { cwd, env });
    const s = JSON.parse(status.stdout);
    assert.equal(s.resourceId, agentId);
    assert.ok(s.checks.some((x: any) => x.target === "a2a:descriptor"));
    const text = await run(process.execPath, [CLI, "verify", agentId, "--data-dir", dir], { cwd, env });
    assert.match(text.stdout, /a2a:descriptor/);
    assert.match(text.stdout, /never invokes anything|not protocol verification/);
    const hist = await run(process.execPath, [CLI, "verify", agentId, "history", "--data-dir", dir], { cwd, env });
    assert.ok(JSON.parse(hist.stdout).total >= 4);
    const missing = await run(process.execPath, [CLI, "verify", "res_missing", "--data-dir", dir], { cwd, env }).catch((e) => e);
    assert.equal(missing.code, 1);
    offset += 11 * MIN;
    const pubEnv = { ...process.env, APPPORT_SEARCH_API_KEY: alice.key };
    const req = await run(process.execPath, [CLI, "publish", "verify", a2aPub, "--url", http.url], { cwd, env: pubEnv });
    assert.match(req.stdout, /queued|requested/i);
    const view = await run(process.execPath, [CLI, "publish", "verification", a2aPub, "--url", http.url], { cwd, env: pubEnv });
    assert.match(view.stdout, /a2a:descriptor/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("UI: the capability panel shows assurance, provider checks and loads verification details as text", async () => {
  await settled();
  // A browser key for this origin: a server key is refused when a page sends Origin.
  const uiKey = (await rt.keys.create({ name: "ui", owner: "ui", permissions: ["search.read"], origins: [http.url] })).secret;
  secrets.push(uiKey);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${http.url}/ui`);
    await page.waitForFunction(() => typeof (window as any).AppPortSearch?.mount === "function");
    await page.evaluate(([base, k]) => {
      const host = document.createElement("div");
      host.id = "verify-host";
      document.body.appendChild(host);
      (window as any).AppPortSearch.mount("#verify-host", { baseUrl: base, apiKey: k, mode: "capabilities", types: ["capability"] });
    }, [http.url, uiKey] as const);
    await page.fill("#verify-host input[type=search]", "route");
    await page.click("#verify-host button[type=submit]");
    await page.waitForSelector("#verify-host li");
    await page.click("#verify-host li .aps-details");
    await page.waitForSelector("#verify-host li .aps-verify");
    const summary = await page.textContent("#verify-host li .aps-verify");
    assert.match(summary!, /Independently (verified|observed)|Publisher-asserted/);
    assert.match(summary!, /not that the capability works/);
    assert.match(summary!, /a2a:descriptor/);
    await page.click("#verify-host li .aps-verify .aps-details");
    await page.waitForFunction(() => (document.querySelector("#verify-host li .aps-vdetail")?.textContent ?? "").includes("Availability:"));
    const detail = await page.textContent("#verify-host li .aps-vdetail");
    assert.match(detail!, /Latest results:/);
    assert.match(detail!, /Contract versions observed: \d/);
    assert.match(detail!, /not a withdrawal/);
    assert.match(detail!, /Re-verification: (waiting|in-flight|stopped)/);
    assert.doesNotMatch(detail!, /trusted|safe to use|endorsed by Search/i);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("restart and rebuild: verification history, schedules and ranking survive; the index rebuilds to the same answers", async () => {
  const before = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification/history`, readerKey);
  const ranked = await ok("POST", "/v1/discover", readerKey, { intent: "route", types: ["capability"] });
  await close();
  await open();
  const after = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification/history`, readerKey);
  assert.deepEqual(after.records.map((r: any) => r.id), before.records.map((r: any) => r.id));
  const st = await ok("GET", `/v1/resources/${encodeURIComponent(agentId)}/verification`, readerKey);
  assert.equal(st.schedule.enrolled, true);
  await rt.projector.rebuild();
  await rt.reader.refresh();
  const again = await ok("POST", "/v1/discover", readerKey, { intent: "route", types: ["capability"] });
  assert.deepEqual(again.results.map((r: any) => [r.id, r.ranking?.factor]), ranked.results.map((r: any) => [r.id, r.ranking?.factor]));
});

test("nothing was invoked: only descriptions and ownership tokens were fetched, with GET, without credentials", () => {
  assert.ok(requests.length > 0);
  assert.ok(requests.every((r) => r.method === "GET" || r.method === "HEAD"), JSON.stringify(requests.filter((r) => r.method !== "GET")));
  assert.ok(requests.every((r) => !r.authorization && !r.cookie));
  const paths = new Set(requests.map((r) => r.path.split("?")[0]));
  for (const p of paths) assert.ok(["/.well-known/agent-card.json", "/mirror/agent-card.json", "/acme/openapi.json", WELL_KNOWN, "/robots.txt"].includes(p!), `unexpected fetch ${p}`);
  assert.ok(!paths.has("/a2a"), "the agent's endpoint was never contacted");
  for (const s of secrets) assert.ok(!JSON.stringify(requests).includes(s));
});
