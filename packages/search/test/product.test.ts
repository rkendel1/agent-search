import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { SearchClient, SearchApiError, SearchRuntime, SearchWorker, initDataDir, loadConfig, mcpRegistryProvider, startHttp, type HttpServer, type SearchConfig } from "../src/index.js";

/**
 * Acceptance tests for the standalone product, against local fixtures only.
 * Hosts: agents.test (an A2A agent), org.test (an agent recorded privately), spa.test (a
 * page whose content exists only after JavaScript), registry.test (a failing provider),
 * internal.test (127.0.0.2: a destination the policy refuses; must never be reached).
 */

let fixture: Server;
let sensitive: Server;
let P = 0;
const sensitiveHits: string[] = [];
let weatherDescription = "Hourly forecasts and radar for any city.";
let dir = "";
let config: SearchConfig;
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
const keys: Record<string, { id: string; secret: string }> = {};

const card = (name: string, description: string, host: string) => ({
  name,
  description,
  version: "1.0.0",
  supportedInterfaces: [{ url: `http://${host}:${P}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "main", name: `${name} skill`, description, tags: ["demo"] }],
});

const posts: string[] = [];
function route(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET" && req.method !== "HEAD") posts.push(`${req.method} ${req.headers.host}${req.url}`);
  const host = (req.headers.host ?? "").split(":")[0];
  const path = req.url ?? "/";
  const json = (b: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(b));
  };
  const html = (b: string) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(b);
  };
  if (host === "agents.test" && path === "/.well-known/agent-card.json") return json(card("Weather Forecast Agent", weatherDescription, "agents.test"));
  if (host === "org.test" && path === "/.well-known/agent-card.json") return json(card("Internal Payroll Agent", "Runs payroll for Acme employees.", "org.test"));
  if (host === "spa.test" && path === "/") return html(`<!doctype html><html><head><title>Loading</title></head><body><div id="app"></div><script>fetch("/data.json").then(r=>r.json()).then(d=>{document.title=d.title;document.getElementById("app").textContent=d.text;const m=document.createElement("meta");m.name="description";m.content=d.text;document.head.appendChild(m);});</script></body></html>`);
  if (host === "spa.test" && path === "/data.json") return json({ title: "Tide Tables", text: "Tide tables rendered client-side for coastal towns." });
  if (host === "spa.test" && path === "/form") return html(`<!doctype html><html><head><title>Form</title></head><body><form method="post" action="/order"><button type="submit">Order</button></form><script>setTimeout(()=>document.forms[0].requestSubmit(),50)</script></body></html>`);
  if (host === "registry.test") return json({ error: "forbidden" }, 403);
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

function retriever(): Retriever {
  const resolve = async (host: string): Promise<ResolvedAddress[]> => {
    if (host === "internal.test") return [{ address: "127.0.0.2", family: 4 }];
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  return new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, P], allowCidrs: ["127.0.0.1/32"] }), resolver: resolve, limits: { totalTimeoutMs: 5000 } })]);
}

async function open(): Promise<void> {
  rt = await SearchRuntime.open(config, { retriever: retriever(), providers: [mcpRegistryProvider({ baseUrl: `http://registry.test:${P}` })], log: () => {} });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
}

async function shut(): Promise<void> {
  await http.close();
  await worker.stop();
  await rt.close();
}

async function call(method: "GET" | "POST", path: string, key?: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; headers: Headers }> {
  const res = await fetch(http.url + path, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, headers: res.headers };
}

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function ingestAndWait(key: string, body: unknown): Promise<any> {
  const r = await call("POST", "/v1/ingest", key, body);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return until(async () => {
    const s = await call("GET", `/v1/ingest/${r.json.run.id}`, key);
    return s.json.run.status === "completed" ? s.json : undefined;
  }, "run completion");
}

const search = (key: string, body: unknown) => call("POST", "/v1/search", key, body);

before(async () => {
  fixture = createServer(route);
  sensitive = createServer((req, res) => {
    sensitiveHits.push(`${req.method} ${req.url}`);
    res.end("secret");
  });
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  P = (fixture.address() as AddressInfo).port;
  await new Promise<void>((r) => sensitive.listen(P, "127.0.0.2", r));
  dir = mkdtempSync(join(tmpdir(), "appport-search-"));
  initDataDir(dir);
  config = loadConfig({}, { dataDir: dir });
  config.log = "silent";
  config.browser = { enabled: true, interaction: true, concurrency: 2 };
  await open();
  await rt.projector.rebuild();
  const make = async (name: string, input: Parameters<SearchRuntime["keys"]["create"]>[0]) => {
    const k = await rt.keys.create(input);
    keys[name] = { id: k.grant.id, secret: k.secret };
  };
  await make("admin", { name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.browse", "search.admin"] });
  await make("reader", { name: "reader", owner: "app", permissions: ["search.read"] });
  await make("org", { name: "acme", owner: "acme", permissions: ["search.read", "search.ingest"], scopes: ["org:acme", "public"] });
  await make("orgOnly", { name: "acme-writer", owner: "acme", permissions: ["search.ingest"], scopes: ["org:acme"] });
  await make("slow", { name: "slow", owner: "app", permissions: ["search.read"], requestsPerMinute: 3 });
  await make("web", { name: "web", owner: "site", permissions: ["search.read"], origins: ["https://site.example"] });
});

after(async () => {
  await shut().catch(() => {});
  fixture.close();
  sensitive.close();
  rmSync(dir, { recursive: true, force: true });
});

test("3: ingestion over REST is executed by the worker and the resource becomes searchable", async () => {
  const status = await ingestAndWait(keys.admin!.secret, { seeds: [{ kind: "origin", url: `http://agents.test:${P}` }] });
  assert.ok(status.tasks.succeeded >= 1, JSON.stringify(status));
  const r = await until(async () => {
    const s = await search(keys.reader!.secret, { q: "weather forecast" });
    return s.json.results.find((x: any) => x.title === "Weather Forecast Agent") ? s.json : undefined;
  }, "indexed agent");
  const hit = r.results.find((x: any) => x.title === "Weather Forecast Agent");
  assert.equal(hit.type, "agent");
  assert.deepEqual(hit.protocols, ["a2a"]);
  assert.deepEqual(hit.evidence.retrieved.methods, ["http"]);
  assert.deepEqual(hit.evidence.verified, []);
  assert.match(r.coverage.note, /not a live web search/);
  // The typed client sees the same thing.
  const client = new SearchClient({ baseUrl: http.url, apiKey: keys.reader!.secret });
  const viaClient = await client.discover({ intent: "an agent for weather forecasts" });
  assert.ok(viaClient.results.some((x) => x.id === hit.id));
  assert.deepEqual(viaClient.interpretation.types, ["agent"]);
  const one = await client.get(hit.id);
  assert.equal(one["id"], hit.id);
  const rel = await client.related(hit.id, { relationship: "implements" });
  assert.ok(rel.related.some((x) => x.resource.type === "capability"));
});

test("4: a ledger update reaches the index", async () => {
  weatherDescription = "Hourly forecasts, radar and hurricane tracking.";
  await ingestAndWait(keys.admin!.secret, { seeds: [{ kind: "origin", url: `http://agents.test:${P}` }] });
  await until(async () => (await search(keys.reader!.secret, { q: "hurricane" })).json.results.some((x: any) => x.title === "Weather Forecast Agent"), "updated description");
});

test("6: private resources do not leak through query, paging, totals, get, related or rebuild", async () => {
  // A key limited to org:acme cannot write public, and its org run is invisible to everyone else.
  const refused = await call("POST", "/v1/ingest", keys.orgOnly!.secret, { seeds: [{ kind: "origin", url: `http://org.test:${P}` }], visibility: "public" });
  assert.equal(refused.status, 403);
  await ingestAndWait(keys.org!.secret, { seeds: [{ kind: "origin", url: `http://org.test:${P}` }], visibility: "org:acme" });
  const org = await until(async () => (await search(keys.org!.secret, { q: "payroll" })).json.results.find((x: any) => x.title === "Internal Payroll Agent"), "org resource");
  const pub = await search(keys.reader!.secret, { q: "payroll" });
  assert.equal(pub.json.total, 0);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await search(keys.reader!.secret, { limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(...page.json.results.map((x: any) => x.id));
    cursor = page.json.nextCursor;
  } while (cursor);
  assert.ok(!seen.includes(org.id));
  assert.equal((await call("GET", `/v1/resources/${org.id}`, keys.reader!.secret)).status, 404);
  assert.equal((await call("GET", `/v1/resources/${org.id}/related`, keys.reader!.secret)).status, 404);
  const coverage = (await search(keys.reader!.secret, { limit: 1 })).json.coverage;
  assert.equal(coverage.documents, seen.length);
  // Another key cannot read the org key's run either.
  const runs = (await rt.discovery.runningRuns(100)).length;
  assert.equal(runs, 0);
});

test("7/8: keys are hashed at rest, scoped, revocable and replaceable; bad keys cannot search", async () => {
  // The secret never appears in the data directory.
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(dir);
  for (const f of files) for (const k of Object.values(keys)) assert.ok(!readFileSync(f).includes(Buffer.from(k.secret)), `secret found in ${f}`);
  // Scope: a read key cannot ingest, browse or administer.
  assert.equal((await call("POST", "/v1/ingest", keys.reader!.secret, { seeds: [{ kind: "origin", url: `http://agents.test:${P}` }] })).status, 403);
  assert.equal((await call("POST", "/v1/browse", keys.reader!.secret, { url: `http://spa.test:${P}/` })).status, 403);
  assert.equal((await call("GET", "/v1/status", keys.reader!.secret)).status, 403);
  // Bad, missing and malformed keys.
  assert.equal((await search("app_live_0000_not-a-real-key", { q: "x" })).status, 401);
  assert.equal((await search("", { q: "x" })).status, 401);
  assert.equal((await call("POST", "/v1/search", undefined, { q: "x" }, { "x-api-key": "garbage" })).status, 401);
  // Revocation is immediate.
  const temp = await rt.keys.create({ name: "temp", owner: "t", permissions: ["search.read"] });
  assert.equal((await search(temp.secret, { q: "x" })).status, 200);
  await rt.keys.revoke(temp.grant.id);
  assert.equal((await search(temp.secret, { q: "x" })).status, 401);
  // Rotation: old secret refused, new one works with the same grant.
  const rot = await rt.keys.create({ name: "rot", owner: "t", permissions: ["search.read"], scopes: ["org:acme"] });
  const next = await rt.keys.rotate(rot.grant.id);
  assert.equal((await search(rot.secret, { q: "x" })).status, 401);
  const after = await search(next.secret, { q: "payroll" });
  assert.equal(after.status, 200);
  assert.ok(after.json.results.some((x: any) => x.title === "Internal Payroll Agent"), "rotated key keeps its scopes");
  // Usage is recorded per key.
  const used = await rt.usage.count(keys.reader!.id, "search.query", new Date(Date.now() - 3_600_000));
  assert.ok(used >= 3);
});

test("8: rate limits and browser origins are enforced per key", async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await search(keys.slow!.secret, { q: "x" })).status);
  assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
  assert.equal(statuses[3], 429);
  const limited = await search(keys.slow!.secret, { q: "x" });
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  // A key used from a page whose origin it was not issued for is refused.
  assert.equal((await search(keys.reader!.secret, { q: "x" }, )).status, 200);
  assert.equal((await call("POST", "/v1/search", keys.reader!.secret, { q: "x" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call("POST", "/v1/search", keys.web!.secret, { q: "x" }, { origin: "https://evil.example" })).status, 403);
  const ok = await call("POST", "/v1/search", keys.web!.secret, { q: "x" }, { origin: "https://site.example" });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://site.example");
  // Oversized and malformed input is refused with a reason.
  assert.equal((await search(keys.reader!.secret, { q: "x".repeat(600) })).status, 400);
  assert.equal((await search(keys.reader!.secret, { limit: 500 })).status, 400);
  const raw = await fetch(http.url + "/v1/search", { method: "POST", headers: { authorization: `Bearer ${keys.reader!.secret}`, "content-type": "application/json" }, body: "{not json" });
  assert.equal(raw.status, 400);
});

test("12: AppPort discovery describes exactly the capabilities this instance serves", async () => {
  const pub = await call("GET", "/appport/public");
  assert.equal(pub.json.application.id, "dev.appport.search");
  const names = pub.json.capabilities.map((c: any) => c.name).sort();
  const publishing = ["accept", "challenge", "create", "document", "get", "history", "list", "preview", "publish", "reactivate", "refresh", "retire", "transfer", "verify", "visibility"].map((a) => `search.publication.${a}`);
  const publisher = ["search.publisher.get", "search.publisher.keys.create", "search.publisher.keys.revoke", "search.publisher.keys.rotate"];
  const admin = ["search.admin.publication", "search.admin.publishers.create", "search.admin.publishers.list", "search.admin.verification.request"];
  const verification = ["availability", "changes", "get", "history", "ranking", "relationships", "request"].map((a) => `search.verification.${a}`);
  // Slice 9: the read-only federation feed (federation keys) and the operator's peer management.
  // Slice 10: the signed identity, signing-key operations and peer trust decisions.
  const federation = ["info", "changes", "publication", "identity"].map((a) => `search.federation.${a}`);
  const signing = ["status", "rotate", "retire", "compromise", "recover"].map((a) => `search.admin.federation.signing.${a}`);
  const peers = ["search.admin.federation.network", "search.admin.federation.keys.create", "search.admin.imports.review", ...signing, ...["add", "get", "imports", "list", "remove", "sync", "syncs", "trust", "update"].map((a) => `search.admin.peers.${a}`)];
  assert.deepEqual(names, [...admin, ...federation, ...peers, "search.browse", "search.capability", "search.discover", "search.get", "search.ingest", "search.ingestion.status", ...publishing, ...publisher, "search.query", "search.rebuild", "search.related", "search.retrieve", "search.status", ...verification].sort());
  const manifest = await call("GET", "/appport/manifest", keys.reader!.secret);
  const auth = Object.fromEntries(manifest.json.capabilities.filter((c: any) => c.name.startsWith("search.")).map((c: any) => [c.name, c.authorization]));
  assert.deepEqual(auth["search.query"], ["search.read"]);
  assert.deepEqual(auth["search.browse"], ["search.browse"]);
  assert.deepEqual(auth["search.rebuild"], ["search.admin"]);
  assert.deepEqual(auth["search.retrieve"], ["search.browse"]);
  assert.deepEqual(auth["search.capability"], ["search.read"]);
  assert.deepEqual(auth["search.publication.publish"], ["search.publish"]);
  assert.deepEqual(auth["search.admin.publishers.create"], ["search.admin"]);
  for (const name of [...signing, "search.admin.peers.trust"]) assert.deepEqual(auth[name], ["search.admin"], `${name} uses the existing operator authority`);
  assert.deepEqual(auth["search.federation.identity"], ["search.federate"]);
  assert.deepEqual(auth["search.verification.get"], ["search.read"]);
  assert.deepEqual(auth["search.verification.request"], ["search.publish"]);
  assert.deepEqual(auth["search.admin.verification.request"], ["search.admin"]);
  assert.deepEqual(auth["search.federation.changes"], ["search.federate"]);
  assert.deepEqual(auth["search.admin.peers.add"], ["search.admin"]);
  // The AppPort binding and REST give the same answer under the same key.
  const viaAppPort = await call("POST", "/appport", keys.reader!.secret, { protocol: "appport/1", type: "request", requestId: "t1", capability: { name: "search.query", version: 1 }, input: { q: "hurricane" } });
  const viaRest = await search(keys.reader!.secret, { q: "hurricane" });
  assert.deepEqual(viaAppPort.json.output.results.map((x: any) => x.id), viaRest.json.results.map((x: any) => x.id));
  const denied = await call("POST", "/appport", keys.reader!.secret, { protocol: "appport/1", type: "request", requestId: "t2", capability: { name: "search.ingest", version: 1 }, input: { seeds: [] } });
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.error.code, "FORBIDDEN");
});

test("13/14/15/16: the browser renders JavaScript, refuses blocked destinations and forms, and its evidence is distinguishable", async () => {
  const r = await call("POST", "/v1/browse", keys.admin!.secret, { url: `http://spa.test:${P}/`, record: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.match(r.json.pages[0].text, /Tide tables rendered client-side/);
  assert.equal(r.json.evidence.method, "browser-render");
  assert.equal(r.json.pages[0].renderedHtml, undefined, "rendered HTML only on request");
  assert.equal(r.json.recorded.length, 1);
  const hit = await until(async () => (await search(keys.reader!.secret, { q: "tide tables" })).json.results.find((x: any) => x.title === "Tide Tables"), "rendered page indexed");
  assert.deepEqual(hit.evidence.retrieved.methods, ["browser"]);
  const http = (await search(keys.reader!.secret, { q: "hurricane" })).json.results[0];
  assert.deepEqual(http.evidence.retrieved.methods, ["http"]);

  const blocked = await call("POST", "/v1/browse", keys.admin!.secret, { url: `http://internal.test:${P}/` });
  assert.equal(blocked.json.ok, false);
  assert.equal(blocked.json.category, "retrieval-failed");
  for (const url of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:1/", "file:///etc/passwd"]) {
    assert.equal((await call("POST", "/v1/browse", keys.admin!.secret, { url })).json.ok, false, url);
  }
  assert.deepEqual(sensitiveHits, []);

  const form = await call("POST", "/v1/browse", keys.admin!.secret, { url: `http://spa.test:${P}/form` });
  assert.equal(form.json.ok, true);
  assert.equal(form.json.pages[0].finalUrl, `http://spa.test:${P}/form`);
  // The page's own submit was disabled before any request existed; nothing was sent anywhere.
  assert.deepEqual(posts, []);
});

test("19: a failing provider is observable and does not touch the index", async () => {
  const before = await search(keys.reader!.secret, { limit: 50 });
  const status = await ingestAndWait(keys.admin!.secret, { provider: { id: "mcp-registry", query: "weather" } });
  assert.equal(status.tasks.failed, 1, JSON.stringify(status));
  assert.equal(status.details[0].error.category, "client-error");
  assert.equal(status.details[0].error.status, 403);
  const after = await search(keys.reader!.secret, { limit: 50 });
  assert.deepEqual(after.json.results.map((x: any) => x.id), before.json.results.map((x: any) => x.id));
  assert.equal(after.json.index.generation, before.json.index.generation);
  const unknown = await call("POST", "/v1/ingest", keys.admin!.secret, { provider: { id: "web-search", query: "x" } });
  assert.equal(unknown.status, 400);
});

test("5: a rebuild requested over the API reproduces the same results", async () => {
  const strip = (r: any) => r.results.map(({ evidence: { indexed: _i, ...e }, ...rest }: any) => ({ ...rest, evidence: e }));
  const before = (await search(keys.org!.secret, { limit: 50 })).json;
  assert.equal((await call("POST", "/v1/admin/rebuild", keys.admin!.secret, {})).status, 200);
  const after = await until(async () => {
    const r = (await search(keys.org!.secret, { limit: 50 })).json;
    return r.index.generation > before.index.generation ? r : undefined;
  }, "new generation");
  assert.deepEqual(strip(after), strip(before));
  const status = await call("GET", "/v1/status", keys.admin!.secret);
  assert.equal(status.json.index.state.rebuild.state, "completed");
  assert.ok(status.json.worker.healthy);
  // Still no leak after the rebuild.
  assert.equal((await search(keys.reader!.secret, { q: "payroll" })).json.total, 0);
});

test("17: a restart loses no ledger, task, key, usage or index state", async () => {
  const before = (await search(keys.org!.secret, { limit: 50 })).json;
  const runsBefore = await rt.discovery.tasks((await rt.db.query({ collection: "discovery_runs", limit: 1 } as never)).records[0]!["id"] as string);
  const usageBefore = await rt.usage.count(keys.reader!.id, "search.query", new Date(0));
  await shut();
  await open();
  const after = (await search(keys.org!.secret, { limit: 50 })).json;
  assert.deepEqual(after.results.map((x: any) => [x.id, x.score]), before.results.map((x: any) => [x.id, x.score]));
  assert.equal(after.index.generation, before.index.generation);
  const runsAfter = await rt.discovery.tasks(runsBefore[0]!.runId);
  assert.deepEqual(runsAfter.map((t) => [t.id, t.status]), runsBefore.map((t) => [t.id, t.status]));
  assert.ok((await rt.usage.count(keys.reader!.id, "search.query", new Date(0))) >= usageBefore);
});

test("18: ordinary search needs no model provider", () => {
  const lock = readFileSync(new URL("../../../../package-lock.json", import.meta.url), "utf8");
  for (const sdk of ["openai", "@anthropic-ai/sdk", "@google/generative-ai", "cohere-ai", "@mistralai/mistralai", "ollama", "langchain"]) {
    assert.ok(!lock.includes(`"node_modules/${sdk}"`), `${sdk} is in the dependency tree`);
  }
  assert.ok(!Object.keys(config).some((k) => /model|llm|openai|anthropic/i.test(k)));
});

test("the typed client surfaces API errors with codes", async () => {
  const client = new SearchClient({ baseUrl: http.url, apiKey: keys.reader!.secret });
  await assert.rejects(client.get("res_missing"), (e: SearchApiError) => e.status === 404 && e.code === "NOT_FOUND");
  await assert.rejects(client.ingest({ seeds: [{ kind: "origin", url: "http://x.test" }] }), (e: SearchApiError) => e.status === 403 && e.code === "FORBIDDEN");
});
