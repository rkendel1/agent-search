#!/usr/bin/env node
/**
 * Capability discovery benchmark (Slice 6).
 *
 * Builds a corpus of about 2,000 capabilities across OpenAPI, A2A and MCP from generated
 * documents served on loopback, records them through the real pipeline (retrieval, adapters,
 * ledger) and the real publishing service (MCP tool lists), then measures:
 *   - ingestion time,
 *   - a full index rebuild,
 *   - search.discover latency (p50 / p95 / max) for intents with and without filters,
 *   - search.capability detail latency.
 *
 * Run after `npm run build`:  node benchmarks/capability-discovery.mjs [--store memory|disk] [--apis 40] [--ops 25]
 * Everything is in memory and local; nothing leaves the machine.
 */
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServices } from "@appport/services";
import { ResourceLedger } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { DiscoveryService, DiscoveryWorker, PublishingService } from "@appport/search-ingest";
import { IndexProjector, IndexReader, SearchApi } from "@appport/search-index";

const { values } = parseArgs({ options: { store: { type: "string", default: "memory" }, apis: { type: "string", default: "40" }, ops: { type: "string", default: "25" }, agents: { type: "string", default: "50" }, skills: { type: "string", default: "10" }, servers: { type: "string", default: "20" }, tools: { type: "string", default: "25" }, queries: { type: "string", default: "200" } } });
const N = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)]));
const store = values.store === "disk" ? mkdtempSync(join(tmpdir(), "appport-search-bench-")) : "memory";

const NOUNS = ["invoice", "payment", "customer", "order", "shipment", "weather", "route", "ticket", "report", "ledger", "user", "file", "image", "calendar", "message", "contract", "product", "inventory", "account", "subscription"];
const VERBS = ["create", "get", "list", "update", "delete", "send", "export", "search", "approve", "cancel"];
const word = (i) => NOUNS[i % NOUNS.length];
const verb = (i) => VERBS[i % VERBS.length];

function openapi(a) {
  const paths = {};
  for (let o = 0; o < N.ops; o++) {
    const noun = word(a + o);
    paths[`/${noun}s/${o}`] = {
      post: {
        operationId: `${verb(o)}${noun[0].toUpperCase()}${noun.slice(1)}${o}`,
        summary: `${verb(o)} a ${noun} (${a}/${o})`,
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Input" } } } },
        responses: { 200: { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Output" } } } } },
      },
    };
  }
  return { openapi: "3.1.0", info: { title: `API ${a}`, version: "1.0.0" }, servers: [{ url: `https://api${a}.example/v1` }], paths, components: { schemas: { Input: { type: "object", required: ["id"], properties: { id: { type: "string" }, [word(a)]: { type: "string" } } }, Output: { type: "object", properties: { status: { type: "string" }, total: { type: "number" } } } } } };
}
function card(g, port) {
  return { name: `Agent ${g}`, description: `Handles ${word(g)} work.`, version: "1.0.0", supportedInterfaces: [{ url: `http://127.0.0.1:${port}/a2a/${g}`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: Array.from({ length: N.skills }, (_, s) => ({ id: `s${s}`, name: `${verb(s)} ${word(g + s)}`, description: `Can ${verb(s)} a ${word(g + s)} for you.`, tags: [word(g + s)] })) };
}
const tools = (v) => ({ tools: Array.from({ length: N.tools }, (_, t) => ({ name: `${verb(t)}_${word(v + t)}_${t}`, description: `${verb(t)} ${word(v + t)} records`, inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" }, limit: { type: "integer" } } } })) });

const site = createServer((req, res) => {
  const [, kind, n] = (req.url ?? "").split("/");
  const i = Number(n);
  const body = kind === "openapi" ? openapi(i) : kind === "agent" ? card(i, port) : null;
  if (!body) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const port = site.address().port;

const ledger = new ResourceLedger({ path: store === "memory" ? "memory" : join(store, "feltdb"), namespace: `bench${Date.now()}` });
const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [port], allowCidrs: ["127.0.0.1/32"] }) })]);
const service = new DiscoveryService({ ledger, retriever });
const worker = new DiscoveryWorker(service, { concurrency: 8 });
const ms = (t) => Math.round((performance.now() - t) * 10) / 10;

let t = performance.now();
const seeds = [
  ...Array.from({ length: N.apis }, (_, a) => ({ kind: "document", url: `http://127.0.0.1:${port}/openapi/${a}`, adapter: "openapi" })),
  ...Array.from({ length: N.agents }, (_, g) => ({ kind: "document", url: `http://127.0.0.1:${port}/agent/${g}`, adapter: "a2a-agent-card" })),
];
const run = await service.startRun({ seeds, policy: { maxRequests: 1000, perHostRequests: 1000, maxHosts: 1 } });
const tasks = await worker.drain(run.id, { timeoutMs: 600_000, pollMs: 20 });
const crawlMs = ms(t);
const failed = tasks.filter((x) => x.status !== "succeeded");
if (failed.length) throw new Error(`${failed.length} tasks failed: ${JSON.stringify(failed[0].outcome?.error)}`);

const operator = { principalId: "operator:bench", principalType: "operator" };
const allow = { async authorize(r) { return { decision_id: "d", allowed: r.subject.id === operator.principalId, capability: r.capability, tenant_id: r.tenant_id, application_id: r.application_id, subject: r.subject, resource: r.resource, reason: "bench", policy_version: "bench", evaluated_at: Date.now() }; } };
const publishing = new PublishingService({ ledger, services: createServices({ db: ledger.db, application: "bench", authorizer: allow }), retriever });
const { apiKey } = await publishing.enrollPublisher({ name: "Bench MCP", operator });
const session = await publishing.authenticate(apiKey.secret);
t = performance.now();
for (let v = 0; v < N.servers; v++) {
  const origin = `https://mcp${v}.example`;
  const endpoint = `${origin}/mcp`;
  // Since Slice 10 a declared endpoint identifies nothing: the server.json must come from an origin
  // the publisher has proven. The proof is recorded directly, as the tests do for https origins.
  await ledger.recordOriginProof({ publisherId: session.publisher.id, origin, status: "verified", method: "benchmark-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "benchmark" });
  await publishing.submitDocument(session, { adapter: "mcp-server-json", body: JSON.stringify({ name: `io.example/s${v}`, description: `Server ${v}`, version: "1.0.0", remotes: [{ type: "streamable-http", url: endpoint }] }), url: `${origin}/server.json` });
  await publishing.submitDocument(session, { adapter: "mcp-tools", body: JSON.stringify(tools(v)), url: endpoint });
}
const publishMs = ms(t);

const projector = new IndexProjector({ ledger, owner: "bench" });
t = performance.now();
const rebuild = await projector.rebuild();
const rebuildMs = ms(t);
const reader = new IndexReader(ledger);
const api = new SearchApi({ ledger, reader, projector });
const scopes = ["public"];

const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
async function measure(label, fn) {
  await fn(0); // warm the partition
  const times = [];
  for (let q = 0; q < N.queries; q++) {
    const s = performance.now();
    await fn(q);
    times.push(performance.now() - s);
  }
  const r = (x) => Math.round(x * 100) / 100;
  return { label, n: times.length, p50: r(pct(times, 50)), p95: r(pct(times, 95)), max: r(Math.max(...times)) };
}
const intents = (q) => `${verb(q)} ${word(q * 7)}`;
const total = (await api.discover(scopes, { intent: "a", types: ["capability"], limit: 1 })).coverage;
const ids = (await api.discover(scopes, { intent: "invoice", types: ["capability"], limit: 50 })).results.map((r) => r.id);
const results = [
  await measure("discover: intent", (q) => api.discover(scopes, { intent: intents(q), types: ["capability"], limit: 10 })),
  await measure("discover: intent + protocol filter", (q) => api.discover(scopes, { intent: intents(q), types: ["capability"], filters: { protocols: ["openapi"] }, limit: 10 })),
  await measure("discover: intent + input field + auth filter", (q) => api.discover(scopes, { intent: intents(q), types: ["capability"], filters: { inputFields: ["id"], requiresAuth: false }, limit: 10 })),
  await measure("capability detail", (q) => api.capability(scopes, { id: ids[q % ids.length] })),
];

console.log(JSON.stringify({ node: process.version, store: store === "memory" ? "memory" : "disk", corpus: { capabilitiesIndexed: total.byType?.capability ?? null, documents: total.documents, byType: total.byType }, crawl: { documents: seeds.length, ms: crawlMs }, publish: { servers: N.servers, toolsPerServer: N.tools, ms: publishMs }, rebuild: { ms: rebuildMs, indexed: rebuild.indexed }, latencyMs: results }, null, 2));
await ledger.close();
site.close();
if (store !== "memory") {
  await new Promise((r) => setTimeout(r, 500)); // let the store finish its last write before removing it
  rmSync(store, { recursive: true, force: true });
}
