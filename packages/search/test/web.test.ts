import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibilityOfScope } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { boundedHttp, braveProvider } from "@appport/search-web";
import { SearchClient, SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";

/**
 * Slice 4 acceptance: general web search through the product, against local fixtures.
 * The provider is the real Brave adapter pointed at a local stand-in endpoint whose
 * bodies are SYNTHETIC (hand-written to Brave's documented shape; nothing recorded).
 */

const UPSTREAM_TOKEN = "brave-upstream-token-must-never-leak-91c2";
const SECRET_QUERY = "zebra-confidential-query-7731";

let fixture: Server;
let brave: Server;
let braveMode: "ok" | "down" | "slow" = "ok";
const braveCalls: Record<string, string>[] = [];
let P = 0;
let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
const logs: string[] = [];
const keys: Record<string, string> = {};

const webResults = (q: string, page: number) =>
  Array.from({ length: 3 }, (_, i) => ({
    title: `Durable agent memory ${page * 3 + i + 1}`,
    url: i === 2 ? `https://dup.example/memory?utm_source=x` : `https://site${page * 3 + i + 1}.example/memory`,
    description: `Notes on ${q.split(" ")[0]} and durable memory for agents.`,
    page_age: "2026-11-01T00:00:00",
    meta_url: { netloc: `site${i}.example`, path: " › memory", hostname: `site${i}.example` },
  })).concat(page === 0 ? [{ title: "Duplicate", url: "https://dup.example/memory#top", description: "dup", page_age: "", meta_url: { netloc: "dup.example", path: "", hostname: "dup.example" } }] : []);

function braveRoute(req: IncomingMessage, res: ServerResponse): void {
  const u = new URL(req.url ?? "/", "http://x");
  const params = Object.fromEntries(u.searchParams);
  braveCalls.push(params);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.headers["x-subscription-token"] !== UPSTREAM_TOKEN) return send(422, { error: { code: "SUBSCRIPTION_TOKEN_INVALID" } });
  if (braveMode === "down") return send(503, { error: { code: "INTERNAL" } });
  if (braveMode === "slow") return void setTimeout(() => send(200, { web: { results: [] } }), 2000);
  const page = Number(params["offset"] ?? 0);
  send(200, { type: "search", query: { original: params["q"], more_results_available: page < 1 }, web: { type: "search", results: webResults(params["q"] ?? "", page) } });
}

const card = (name: string, description: string, host: string) => ({
  name,
  description,
  version: "1.0.0",
  supportedInterfaces: [{ url: `http://${host}:${P}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "main", name: `${name} skill`, description, tags: ["memory"] }],
});

function route(req: IncomingMessage, res: ServerResponse): void {
  const host = (req.headers.host ?? "").split(":")[0];
  const path = req.url ?? "/";
  const send = (status: number, type: string, body: string) => {
    res.writeHead(status, { "content-type": type });
    res.end(body);
  };
  if (path === "/robots.txt") return host === "pages.test" ? send(200, "text/plain", "User-agent: *\nDisallow: /private\n") : send(404, "text/plain", "");
  if (host === "agents.test" && path === "/.well-known/agent-card.json") return send(200, "application/json", JSON.stringify(card("Memory Agent", "Durable memory for agents, as a service.", host)));
  if (host === "org.test" && path === "/.well-known/agent-card.json") return send(200, "application/json", JSON.stringify(card("Private Memory Agent", "Acme's internal durable memory agent.", host)));
  if (host === "pages.test" && path === "/article")
    return send(200, "text/html; charset=utf-8", `<!doctype html><html lang="en"><head><title>Durable Memory &amp; Agents</title><meta name="description" content="An article about durable memory."><link rel="canonical" href="/article"></head><body><script>var hidden = "script text";</script><h1>Durable memory</h1><p>Agents need state that survives restarts.</p></body></html>`);
  if (host === "pages.test" && path === "/private") return send(200, "text/html", "<title>private</title>");
  send(404, "text/plain", "not found");
}

function retriever(): Retriever {
  const resolve = async (host: string): Promise<ResolvedAddress[]> => {
    if (host === "internal.test") return [{ address: "127.0.0.2", family: 4 }];
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  return new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, P], allowCidrs: ["127.0.0.1/32"] }), resolver: resolve, limits: { totalTimeoutMs: 5000 } })]);
}

async function call(method: "GET" | "POST", path: string, key?: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; text: string }> {
  const res = await fetch(http.url + path, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, text };
}

const search = (key: string, body: unknown) => call("POST", "/v1/search", key, body);

async function settle(): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const runs = await rt.discovery.runningRuns(10);
    if (!runs.length) break;
    if (Date.now() > deadline) throw new Error("runs did not settle");
    await new Promise((r) => setTimeout(r, 100));
  }
  await rt.projector.tick();
}

function filesUnder(d: string): string[] {
  const out: string[] = [];
  const walk = (x: string) => readdirSync(x).forEach((f) => (statSync(join(x, f)).isDirectory() ? walk(join(x, f)) : out.push(join(x, f))));
  walk(d);
  return out;
}

before(async () => {
  fixture = createServer(route);
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  P = (fixture.address() as AddressInfo).port;
  brave = createServer(braveRoute);
  await new Promise<void>((r) => brave.listen(0, "127.0.0.1", r));
  const braveUrl = `http://127.0.0.1:${(brave.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), "appport-search-web-"));
  initDataDir(dir);
  const config = loadConfig({}, { dataDir: dir });
  config.log = "info";
  config.limits.webQueriesPerHour = 40;
  config.web.timeoutMs = 600;
  config.web.ratePerSecond = 1000;
  rt = await SearchRuntime.open(config, {
    retriever: retriever(),
    providers: [],
    webProvider: braveProvider({ apiKey: UPSTREAM_TOKEN, baseUrl: braveUrl }),
    webHttp: boundedHttp({ allowInsecureLoopback: true }),
    log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
  });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  await rt.projector.rebuild();
  const make = async (name: string, input: Parameters<SearchRuntime["keys"]["create"]>[0]) => (keys[name] = (await rt.keys.create(input)).secret);
  await make("web", { name: "web", owner: "app", permissions: ["search.read", "search.web", "search.browse"] });
  await make("indexOnly", { name: "index-only", owner: "app", permissions: ["search.read"] });
  await make("acme", { name: "acme", owner: "acme", permissions: ["search.read", "search.web"], scopes: ["org:acme", "public"] });
  await make("small", { name: "small", owner: "small", permissions: ["search.read", "search.web"] });
  await rt.discovery.startRun({ seeds: [{ kind: "origin", url: `http://agents.test:${P}` }], visibility: visibilityOfScope("public") });
  await rt.discovery.startRun({ seeds: [{ kind: "origin", url: `http://org.test:${P}` }], visibility: visibilityOfScope("org:acme") });
  await settle();
});

after(async () => {
  await http?.close();
  await worker?.stop();
  await rt?.close();
  for (const s of [fixture, brave]) await new Promise<void>((r) => (s.closeAllConnections(), s.close(() => r())));
  rmSync(dir, { recursive: true, force: true });
});

test("3: index-only requests are answered exactly as before", async () => {
  const before = await rt.api.query(["public"], { q: "memory" });
  const r = await search(keys.indexOnly!, { q: "memory" });
  assert.equal(r.status, 200);
  assert.equal(r.json.total, before.total);
  assert.deepEqual(r.json.results.map((x: any) => x.id), before.results.map((x) => x.id));
  assert.ok(r.json.results.every((x: any) => x.source === "index"));
  assert.ok(r.json.results.length > 0);
  assert.equal(r.json.sources, undefined, "the index-only contract is unchanged");
  assert.equal(braveCalls.length, 0, "an index-only search never calls the provider");
  // The explicit form means the same thing.
  const explicit = await search(keys.indexOnly!, { q: "memory", sources: ["index"] });
  assert.deepEqual(explicit.json.results.map((x: any) => x.id), before.results.map((x) => x.id));
});

test("4/6/7: a web search returns normalized, attributed, unverified provider results without a total", async () => {
  const r = await search(keys.web!, { q: "durable agent memory", types: ["webpage"], limit: 10 });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.request, { sources: ["web"], sourcesDefaulted: true, limit: 10 });
  assert.equal(r.json.total, undefined, "no fabricated total");
  assert.equal(r.json.sources.web.totalAvailable, "unknown");
  assert.equal(r.json.sources.web.status, "ok");
  assert.equal(r.json.sources.web.provider.id, "brave");
  assert.equal(r.json.sources.web.duplicatesRemoved, 1, "the #top duplicate was removed");
  assert.equal(r.json.results.length, 3);
  for (const x of r.json.results) {
    assert.equal(x.source, "web");
    assert.equal(x.type, "webpage");
    assert.deepEqual(x.evidence.verified, []);
    assert.equal(x.evidence.publisherClaimed, false);
    assert.equal(x.evidence.contentRetrieved, false);
    assert.equal(x.evidence.browserRendered, false);
    assert.deepEqual(x.labels, ["provider-result", "unverified"]);
    assert.equal(x.retention.storage, "transient");
    assert.equal(x.provider.score, undefined, "Brave supplies no score");
    assert.equal(typeof x.ranking.position, "number");
  }
  assert.match(r.json.notice, /unverified leads/);
  assert.equal(braveCalls.at(-1)!["count"], "10");
});

test("5/22: a combined search merges both sources, says which is which, and keeps private resources private", async () => {
  const pub = await search(keys.web!, { q: "durable memory agents", sources: ["index", "web"], limit: 5 });
  assert.equal(pub.status, 200, pub.text);
  const bySource = (r: any, s: string) => r.json.results.filter((x: any) => x.source === s);
  assert.ok(bySource(pub, "index").length > 0 && bySource(pub, "web").length > 0);
  assert.equal(pub.json.sources.index.status, "ok");
  assert.equal(typeof pub.json.sources.index.total, "number");
  assert.equal(pub.json.total, undefined, "no combined total");
  assert.match(pub.json.ordering, /not compared/);
  assert.ok(pub.json.results.every((x: any) => x.ranking.source === x.source && x.ranking.tier));
  assert.ok(!JSON.stringify(pub.json).includes("Private Memory Agent"), "a public key does not see the org-private resource");
  const acme = await search(keys.acme!, { q: "durable memory agents", sources: ["index", "web"], limit: 5 });
  assert.ok(JSON.stringify(acme.json).includes("Private Memory Agent"), "a key holding the org scope does");
});

test("19: pagination follows each source's own window, and a cursor is bound to its query", async () => {
  const p1 = await search(keys.web!, { q: "durable agent memory", sources: ["web"], limit: 3 });
  assert.ok(p1.json.nextCursor);
  const p2 = await search(keys.web!, { q: "durable agent memory", sources: ["web"], limit: 3, cursor: p1.json.nextCursor });
  assert.equal(p2.status, 200);
  assert.equal(braveCalls.at(-1)!["offset"], "1", "page two asks the provider for its next page");
  assert.equal(p2.json.sources.web.offset, 3);
  assert.equal(p2.json.nextCursor, undefined, "the provider said there is nothing more");
  assert.ok(p2.json.results.every((x: any) => x.provider.rank >= 4));
  const other = await search(keys.web!, { q: "something else", sources: ["web"], limit: 3, cursor: p1.json.nextCursor });
  assert.equal(other.status, 400);
  assert.match(other.json.error.message, /different query/);
  const indexCursorOnWeb = await search(keys.web!, { q: "durable agent memory", sources: ["web"], limit: 3, cursor: "abc" });
  assert.equal(indexCursorOnWeb.status, 400);
});

test("input errors are specific", async () => {
  assert.equal((await search(keys.web!, { q: "x", sources: ["web"], types: ["agent"] })).status, 400);
  assert.equal((await search(keys.web!, { q: "x", sources: ["index"], types: ["webpage"] })).status, 400);
  assert.equal((await search(keys.web!, { q: "x", web: { freshness: "week" } })).status, 400, "web options without the web source");
  assert.equal((await search(keys.web!, { types: ["webpage"] })).status, 400, "a web search needs a query");
  assert.equal((await search(keys.web!, { q: "x", sources: ["web"], web: { includeDomains: ["a.example", "b.example"] } })).status, 400, "Brave supports one included domain");
  assert.equal((await search(keys.web!, { q: "x", sources: ["dark"] })).status, 400);
});

test("the web source needs search.web; keys without it keep searching the index", async () => {
  const r = await search(keys.indexOnly!, { q: "memory", types: ["webpage"] });
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /search\.web/);
});

test("9/10: a provider failure is reported, partial results still flow, and nothing durable changes", async () => {
  const statusBefore = await rt.api.status();
  const changesBefore = (await rt.ledger.changesSince("1970-01-01T00:00:00.000Z", { limit: 1000 })).changes.length;
  braveMode = "down";
  try {
    const webOnly = await search(keys.web!, { q: "durable agent memory", sources: ["web"] });
    assert.equal(webOnly.status, 503);
    assert.equal(webOnly.json.error.code, "search.UNAVAILABLE");
    assert.equal(webOnly.json.error.details.category, "upstream-error");
    const combined = await search(keys.web!, { q: "memory", sources: ["index", "web"] });
    assert.equal(combined.status, 200);
    assert.equal(combined.json.partial, true);
    assert.equal(combined.json.sources.web.status, "failed");
    assert.equal(combined.json.sources.web.error.category, "upstream-error");
    assert.ok(combined.json.results.length > 0 && combined.json.results.every((x: any) => x.source === "index"), "index results, no stale web results");
  } finally {
    braveMode = "ok";
  }
  const statusAfter = await rt.api.status();
  assert.equal(statusAfter.state?.activeGen, statusBefore.state?.activeGen);
  assert.equal(statusAfter.reader.documents, statusBefore.reader.documents);
  assert.equal((await rt.ledger.changesSince("1970-01-01T00:00:00.000Z", { limit: 1000 })).changes.length, changesBefore, "the ledger did not change");
});

test("13: the per-key web budget is enforced from durable usage records", async () => {
  rt.config.limits.webQueriesPerHour = 2;
  try {
    assert.equal((await search(keys.small!, { q: "durable agent memory", sources: ["web"] })).status, 200);
    assert.equal((await search(keys.small!, { q: "durable agent memory two", sources: ["web"] })).status, 200);
    const third = await search(keys.small!, { q: "durable agent memory three", sources: ["web"] });
    assert.equal(third.status, 429);
    assert.equal(third.json.error.code, "search.BUDGET_EXHAUSTED");
    const combined = await search(keys.small!, { q: "memory", sources: ["index", "web"] });
    assert.equal(combined.status, 200);
    assert.equal(combined.json.sources.web.error.category, "budget-exhausted");
    const index = await search(keys.small!, { q: "memory" });
    assert.equal(index.status, 200, "the index stays available");
  } finally {
    rt.config.limits.webQueriesPerHour = 40;
  }
});

test("14/15/16: the upstream key never reaches clients or logs; provider output and queries are not persisted", async () => {
  const r = await search(keys.web!, { q: SECRET_QUERY, sources: ["web"] });
  assert.equal(r.status, 200);
  const status = await call("GET", "/v1/status", undefined);
  assert.equal(status.status, 401);
  const admin = (await rt.keys.create({ name: "admin", owner: "ops", permissions: ["search.read", "search.admin"] })).secret;
  const st = await call("GET", "/v1/status", admin);
  assert.equal(st.json.web.enabled, true);
  assert.equal(st.json.web.retention.durableStorage, false);
  const manifest = await call("GET", "/appport/manifest", admin);
  for (const text of [r.text, st.text, manifest.text, logs.join("\n")]) assert.ok(!text.includes(UPSTREAM_TOKEN), "the provider token leaked");
  assert.ok(!logs.join("\n").includes(SECRET_QUERY), "queries are not logged");
  // Nothing the provider returned, and no query, is in the data directory.
  await rt.close();
  for (const f of filesUnder(dir)) {
    const content = readFileSync(f);
    assert.ok(!content.includes(SECRET_QUERY), `query found in ${f}`);
    assert.ok(!content.includes("site1.example"), `a provider result found in ${f}`);
    assert.ok(!content.includes("Durable agent memory 1"), `a provider title found in ${f}`);
    assert.ok(!content.includes(UPSTREAM_TOKEN), `the provider token found in ${f}`);
  }
  // Reopen for the remaining tests.
  rt = await SearchRuntime.open(rt.config, { retriever: retriever(), providers: [], webProvider: braveProvider({ apiKey: UPSTREAM_TOKEN, baseUrl: `http://127.0.0.1:${(brave.address() as AddressInfo).port}` }), webHttp: boundedHttp({ allowInsecureLoopback: true }), log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })) });
  await http.close();
  await worker.stop();
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  // Usage records hold metering only.
  const usage = await rt.usage.summary(new Date(Date.now() - 3_600_000));
  const web = usage.filter((u) => u.capability === "search.web");
  assert.ok(web.length > 0 && web.every((u) => typeof u.units["providerRequests"] === "number"));
});

test("17: retrieving a selected result is separate HTTP evidence, under the retrieval policy and robots.txt", async () => {
  const ok = await call("POST", "/v1/retrieve", keys.web!, { url: `http://pages.test:${P}/article` });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.page.title, "Durable Memory & Agents");
  assert.equal(ok.json.page.description, "An article about durable memory.");
  assert.match(ok.json.page.text, /Agents need state that survives restarts/);
  assert.ok(!ok.json.page.text.includes("script text"));
  assert.equal(ok.json.page.lang, "en");
  assert.equal(ok.json.page.canonical, `http://pages.test:${P}/article`);
  assert.equal(ok.json.evidence.method, "http-retrieval");
  assert.equal(ok.json.evidence.stored, false);
  assert.equal(ok.json.evidence.robots, "allowed");
  assert.match(ok.json.evidence.contentHash, /^sha256:/);
  const robots = await call("POST", "/v1/retrieve", keys.web!, { url: `http://pages.test:${P}/private` });
  assert.equal(robots.json.ok, false);
  assert.equal(robots.json.category, "robots-disallowed");
  const internal = await call("POST", "/v1/retrieve", keys.web!, { url: `http://internal.test:${P}/` });
  assert.equal(internal.json.ok, false);
  assert.equal(internal.json.category, "retrieval-failed");
  const noPermission = await call("POST", "/v1/retrieve", keys.indexOnly!, { url: `http://pages.test:${P}/article` });
  assert.equal(noPermission.status, 403);
});

test("11: a slow provider times out and is reported, not waited on forever", async () => {
  braveMode = "slow";
  const started = Date.now();
  try {
    const r = await search(keys.web!, { q: "durable slow query", sources: ["index", "web"] });
    assert.equal(r.status, 200);
    assert.equal(r.json.sources.web.error.category, "timeout");
  } finally {
    braveMode = "ok";
  }
  assert.ok(Date.now() - started < 2 * 600 + 1500, "two bounded attempts at most");
});

test("23/24: the typed client speaks the same contract", async () => {
  const client = new SearchClient({ baseUrl: http.url, apiKey: keys.web! });
  const web = await client.query({ q: "durable agent memory", types: ["webpage"], limit: 3 });
  assert.equal(web.request.sources[0], "web");
  assert.ok(web.results.every((r) => r.source === "web"));
  const idx = await client.query({ q: "memory" });
  assert.equal(typeof idx.total, "number");
  const page = await client.retrieve(`http://pages.test:${P}/article`);
  assert.equal(page.evidence.method, "http-retrieval");
});
