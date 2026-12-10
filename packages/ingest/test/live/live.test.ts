/**
 * Live integration suite: real public endpoints, real DNS, the default destination policy.
 * Not part of `npm test`. Run with `npm run test:live` (sets APPPORT_SEARCH_LIVE=1).
 * Every run is small and bounded (a handful of requests) and honours robots.txt.
 * Results depend on third parties: a failure here is evidence about the world or the
 * adapter, and must be read before it is "fixed".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { DiscoveryService, DiscoveryWorker, summarizeRun } from "../../src/index.js";

const LIVE = process.env["APPPORT_SEARCH_LIVE"] === "1";
const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };

function setup() {
  const ledger = new ResourceLedger({ path: "memory", namespace: `live${Date.now()}` });
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy() })]);
  const service = new DiscoveryService({ ledger, retriever });
  return { ledger, service, worker: new DiscoveryWorker(service, { concurrency: 2 }) };
}

test("live: MCP Registry first page becomes MCP server resources (no server is contacted)", { skip: !LIVE }, async () => {
  const { ledger, service, worker } = setup();
  const run = await service.startRun({
    seeds: [{ kind: "mcp-registry", url: "https://registry.modelcontextprotocol.io/v0.1/servers?limit=5&version=latest" }],
    policy: { maxRegistryPages: 2, maxRequests: 5 },
  });
  const tasks = await worker.drain(run.id, { timeoutMs: 60_000 });
  console.log(JSON.stringify(summarizeRun(tasks)), tasks.map((t) => `${t.rule} ${t.status} ${t.outcome?.retrieval?.status ?? t.outcome?.error?.category}`));
  const first = tasks.find((t) => t.rule === "seed:mcp-registry")!;
  assert.equal(first.status, "succeeded", JSON.stringify(first.outcome?.error));
  assert.ok((first.outcome?.resourceIds?.length ?? 0) > 0, "at least one server observed");
  const id = first.outcome!.resourceIds![0]!;
  const view = await ledger.describe(id, PUBLIC);
  assert.equal(view.resource.type, "mcp_server");
  assert.ok(view.identifiers.some((i) => i.scheme === "mcp-registry-name"));
  assert.ok(!view.evidence.labels.some((l) => l.endsWith("-verified")));
  assert.ok(tasks.length <= 2, "pagination bounded by maxRegistryPages");
  await ledger.close();
});

test("live: a public OpenAPI 3 document becomes an API with operation capabilities (none invoked)", { skip: !LIVE }, async () => {
  const { ledger, service, worker } = setup();
  const url = "https://petstore3.swagger.io/api/v3/openapi.json";
  const run = await service.startRun({ seeds: [{ kind: "document", url, adapter: "openapi" }], policy: { maxRequests: 2 } });
  const [task] = await worker.drain(run.id, { timeoutMs: 60_000 });
  console.log(task!.status, task!.outcome?.retrieval, task!.outcome?.findings?.slice(0, 3));
  assert.equal(task!.status, "succeeded", JSON.stringify(task!.outcome?.error));
  const api = await ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: url });
  assert.ok(api);
  const view = await ledger.describe(api!, PUBLIC);
  const ops = view.relationships.outgoing.filter((r) => r.kind === "exposes");
  assert.ok(ops.length >= 5, "operations became capabilities");
  // Slice 6: each operation keeps its native OpenAPI identity and its source document.
  const op = await ledger.describe(ops[0]!.to, PUBLIC);
  const native = op.display["native"] as { protocol: string; method: string; path: string; document: string; protocolVersion: string };
  console.log("native", JSON.stringify(native));
  assert.equal(native.protocol, "openapi");
  assert.equal(native.document, url);
  assert.match(native.protocolVersion, /^3\./);
  assert.ok(native.method && native.path.startsWith("/"));
  await ledger.close();
});

test("live: origin probe of a documentation site (robots.txt honoured, bounded)", { skip: !LIVE }, async () => {
  const { ledger, service, worker } = setup();
  const run = await service.startRun({ seeds: [{ kind: "origin", url: "https://modelcontextprotocol.io" }], policy: { maxRequests: 12, maxDepth: 1 } });
  const tasks = await worker.drain(run.id, { timeoutMs: 90_000 });
  for (const t of tasks) console.log(`${t.rule.padEnd(28)} ${t.status.padEnd(12)} ${t.outcome?.retrieval?.status ?? ""} ${t.outcome?.error?.category ?? ""} ${t.url}`);
  assert.equal(summarizeRun(tasks).pending, 0);
  assert.ok((await service.getRun(run.id))!.budget.requests <= 12);
  // Whatever the site publishes, nothing is "verified" by discovery alone.
  for (const t of tasks) {
    for (const id of t.outcome?.resourceIds ?? []) {
      const v = await ledger.describe(id, PUBLIC);
      assert.ok(!v.evidence.labels.some((l) => l === "ownership-verified" || l === "capability-verified"));
    }
  }
  await ledger.close();
});
