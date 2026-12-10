import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServices } from "@appport/services";
import { CHALLENGE_PATH, PublishingService, type PublisherSession } from "@appport/search-ingest";
import { readState } from "@appport/search-index";
import { SearchClient, SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";
import type { CapabilityView, DiscoverOutput, SearchResultItem } from "../src/client.js";

/**
 * Slice 6, end to end: one discovery API across AppPort, A2A, MCP and OpenAPI.
 *
 * The documents are the ones the specifications publish (packages/ingest/test/fixtures/spec,
 * sources and licenses in its README), served from a loopback documents server; the AppPort
 * application is the real example built with @appport/core and @appport/server. Every
 * endpoint a document advertises points at the loopback server too, so the tests can show
 * that Search read documents and never contacted, invoked or authorized anything.
 */

const spec = (name: string) => readFileSync(new URL(`../../../ingest/test/fixtures/spec/${name}`, import.meta.url), "utf8");

interface InvoicingApp {
  origin: string;
  port: number;
  calls: string[];
  requests: { method: string; path: string; authorization: "present" | "absent" }[];
  close(): Promise<void>;
}
const example = new URL("../../../../examples/appport-adoption/invoicing-app.mjs", import.meta.url).href;
const { startInvoicingApp } = (await import(example)) as { startInvoicingApp: (o?: Record<string, unknown>) => Promise<InvoicingApp> };

let app: InvoicingApp;
let docs: Server;
let D = 0;
const files = new Map<string, { type: string; body: string }>();
const docRequests: { method: string; path: string; authorization: boolean }[] = [];
let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
let admin: SearchClient;
let reader: SearchClient;
let acme: SearchClient;
let publishing: PublishingService;
let publisher: PublisherSession;
let mcpServerId = "";
const secrets: string[] = [];

const url = (path: string) => `http://127.0.0.1:${D}${path}`;
const PETSTORE = spec("openapi-3.0-petstore-expanded.yaml");
const TICTACTOE = spec("openapi-3.1-tictactoe.yaml");
/** The A2A 1.0 specification sample, with its interfaces pointed at the loopback server. */
const agentCard = () => spec("a2a-1.0-sample-agent-card.json").replaceAll("https://georoute-agent.example.com/a2a", url("/a2a"));
/** A representative OpenAPI document whose operation is related to, but distinct from, an MCP tool. */
const weatherApi = () =>
  JSON.stringify({
    openapi: "3.1.0",
    info: { title: "City Weather API", version: "1.0.0" },
    servers: [{ url: url("/weather-api") }],
    paths: {
      "/weather": {
        get: {
          operationId: "getWeather",
          summary: "Get current weather for a city",
          parameters: [{ name: "location", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { temperature: { type: "number" }, conditions: { type: "string" } } } } } } },
        },
      },
    },
  });

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function ingest(client: SearchClient, input: Parameters<SearchClient["ingest"]>[0]) {
  const { run } = await client.ingest(input);
  return until(async () => {
    const s = await client.ingestion(run.id);
    return s.run.status === "completed" ? s : undefined;
  }, "ingestion run");
}

/** Wait until the index has caught up with every ledger change. */
async function settled(): Promise<void> {
  // Wait for a projection pass by the worker that started after every change so far
  // (the product's only index writer), then load what it wrote.
  const since = new Date().toISOString();
  await until(async () => ((await readState(rt.ledger.db))?.projectedThrough ?? "") > since, "projection");
  await rt.reader.refresh();
}

const nativeId = (out: DiscoverOutput, protocol: string, id: string) => out.results.find((r) => r.native?.protocol === protocol && r.native.id === id);
/** A result without the index-generation stamp, which a rebuild changes by design. */
const stable = (r: SearchResultItem) => {
  const { evidence, ...rest } = r;
  const { indexed: _i, ...ev } = evidence;
  return { ...rest, evidence: ev };
};

const SEEDS = () => [
  { kind: "origin" as const, url: app.origin },
  { kind: "document" as const, url: url("/.well-known/agent-card.json"), adapter: "a2a-agent-card" },
  { kind: "document" as const, url: url("/petstore.yaml"), adapter: "openapi" },
  { kind: "document" as const, url: url("/tictactoe.yaml"), adapter: "openapi" },
  { kind: "document" as const, url: url("/weather-openapi.json"), adapter: "openapi" },
];

/** Test authorizer for the publisher-enrollment step only: the operator manages publisher keys. */
const OPERATOR = { principalId: "operator:test", principalType: "operator" };
const operatorOnly = {
  async authorize(r: { capability: string; subject: { id: string }; tenant_id: string; application_id: string; resource: unknown }) {
    const allowed = r.subject.id === OPERATOR.principalId;
    return { decision_id: "d", allowed, capability: r.capability, tenant_id: r.tenant_id, application_id: r.application_id, subject: r.subject, resource: r.resource, reason: allowed ? "granted" : "no_grant", policy_version: "test", evaluated_at: Date.now() };
  },
};

before(async () => {
  app = await startInvoicingApp({ release: "1" });
  docs = createServer((req, res) => {
    docRequests.push({ method: req.method ?? "", path: req.url ?? "", authorization: Boolean(req.headers.authorization) });
    const file = files.get(req.url ?? "");
    if (!file) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": file.type });
    res.end(file.body);
  });
  await new Promise<void>((r) => docs.listen(0, "127.0.0.1", r));
  D = (docs.address() as AddressInfo).port;
  files.set("/.well-known/agent-card.json", { type: "application/json", body: agentCard() });
  files.set("/petstore.yaml", { type: "application/yaml", body: PETSTORE });
  files.set("/tictactoe.yaml", { type: "application/yaml", body: TICTACTOE });
  files.set("/weather-openapi.json", { type: "application/json", body: weatherApi() });

  dir = mkdtempSync(join(tmpdir(), "appport-search-universal-"));
  initDataDir(dir);
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${app.port},${D}` }, { dataDir: dir });
  config.log = "silent";
  rt = await SearchRuntime.open(config, { log: () => {} });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  await rt.projector.rebuild();
  const key = async (input: Parameters<SearchRuntime["keys"]["create"]>[0]) => {
    const { secret } = await rt.keys.create(input);
    secrets.push(secret);
    return secret;
  };
  admin = new SearchClient({ baseUrl: http.url, apiKey: await key({ name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.admin"] }) });
  reader = new SearchClient({ baseUrl: http.url, apiKey: await key({ name: "reader", owner: "app", permissions: ["search.read"] }) });
  acme = new SearchClient({ baseUrl: http.url, apiKey: await key({ name: "acme", owner: "acme", permissions: ["search.read", "search.ingest"], scopes: ["org:acme", "public"] }) });

  // MCP tools reach Search as publisher submissions (Search does not connect to MCP servers).
  // The publishing service writes into the same ledger the product indexes.
  const services = createServices({ db: rt.db as never, application: "appport-search-publishing-test", authorizer: operatorOnly } as never);
  publishing = new PublishingService({ ledger: rt.ledger, services, retriever: rt.retriever });
  const enrolled = await publishing.enrollPublisher({ name: "Weather Co", operator: OPERATOR });
  secrets.push(enrolled.apiKey.secret);
  publisher = (await publishing.authenticate(enrolled.apiKey.secret))!;
  assert.ok(publisher);
  // Registering needs a current proof of the origin (the ledger's identity boundary): prove it the
  // way a publisher does, with the well-known token served on the fixture origin.
  const oc = await publishing.requestOriginChallenge(publisher, url(""));
  files.set(CHALLENGE_PATH, { type: "text/plain", body: `appport-search-verification=${oc.token}\n` });
  assert.equal((await publishing.verifyOwnership(publisher, oc.challengeId, oc.token)).outcome, "verified");
});

after(async () => {
  await http?.close().catch(() => {});
  await worker?.stop().catch(() => {});
  await rt?.close().catch(() => {});
  await app?.close().catch(() => {});
  docs?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("one API across AppPort, A2A, MCP and OpenAPI: every result keeps its native identity", async () => {
  const run = await ingest(admin, { seeds: SEEDS() });
  assert.equal(run.run.status, "completed");
  const server = await publishing.submitDocument(publisher, { adapter: "mcp-server-json", body: JSON.stringify({ name: "io.example/weather", description: "Weather tools.", version: "1.0.0", remotes: [{ type: "streamable-http", url: url("/mcp") }] }), url: url("/server.json") });
  mcpServerId = server.resourceId;
  const tools = await publishing.submitDocument(publisher, { adapter: "mcp-tools", body: spec("mcp-2025-11-25-tools-list-complete.json"), url: url("/mcp") });
  assert.equal(tools.capabilities.length, 2);
  await settled();

  const cases: [string, string, string, Record<string, unknown>][] = [
    ["create an invoice", "appport", "invoice.create", { protocolVersion: "1", kind: "capability", version: 1, document: `${app.origin}/.well-known/appport` }],
    ["traffic route optimizer", "a2a", "route-optimizer-traffic", { protocolVersion: "1.0", kind: "skill", document: url("/.well-known/agent-card.json"), documentVersion: "1.2.0" }],
    ["weather information location", "mcp", "get_weather", { kind: "tool", document: url("/mcp") }],
    ["add pet store", "openapi", "addPet", { method: "POST", path: "/pets", document: url("/petstore.yaml"), documentVersion: "1.0.0", protocolVersion: "3.0.0" }],
    ["tic tac toe board", "openapi", "get-board", { method: "GET", path: "/board", protocolVersion: "3.1.0" }],
  ];
  for (const [intent, protocol, id, expected] of cases) {
    const out = await reader.discover({ intent, types: ["capability"], limit: 50 });
    const hit = nativeId(out, protocol, id);
    assert.ok(hit, `${protocol} ${id} found by "${intent}": ${JSON.stringify(out.results.map((r) => r.native))}`);
    for (const [k, v] of Object.entries(expected)) assert.deepEqual((hit.native as unknown as Record<string, unknown>)[k], v, `${protocol} ${id} native.${k}`);
    assert.equal(hit.protocols[0], protocol);
    assert.ok(hit.match.kind !== "none" && hit.match.coverage > 0);
    assert.ok(!("confidence" in hit.match) && !("confidence" in hit), "no invented confidence");
  }

  // The protocol filter narrows the same API; nothing else is a separate search system.
  for (const protocol of ["appport", "a2a", "mcp", "openapi"]) {
    const out = await reader.discover({ intent: "weather invoice pet route board", types: ["capability"], filters: { protocols: [protocol] }, limit: 50 });
    assert.ok(out.results.length > 0, protocol);
    assert.ok(out.results.every((r) => r.native?.protocol === protocol), protocol);
  }
});

test("related but distinct capabilities stay distinct across protocols, and the match says why", async () => {
  const out = await reader.discover({ intent: "current weather for a location", types: ["capability"], limit: 50 });
  const mcp = nativeId(out, "mcp", "get_weather")!;
  const mcpData = nativeId(out, "mcp", "get_weather_data")!;
  const rest = nativeId(out, "openapi", "getWeather")!;
  assert.ok(mcp && mcpData && rest, JSON.stringify(out.results.map((r) => r.native)));
  assert.equal(new Set([mcp.id, mcpData.id, rest.id]).size, 3, "three resources, not merged");
  assert.deepEqual(mcp.providers.map((p) => p.id), [mcpServerId]);
  assert.notEqual(rest.providers[0]!.id, mcpServerId);
  // Explanations name the fields that matched, including schema fields.
  assert.ok(mcp.match.fields.input.includes("location"), JSON.stringify(mcp.match.fields));
  assert.ok(rest.match.fields.input.includes("location"), JSON.stringify(rest.match.fields));
  assert.deepEqual(mcp.match.evidence.selfDeclared, true, "a publisher submission is a declaration");
  assert.deepEqual(mcp.match.evidence.verified, []);
  assert.equal(mcp.match.evidence.stale, false);
  assert.equal(typeof mcp.match.evidence.lastObservedAt, "string");
  // Searching for the parent explains a capability by its relation to it.
  const byServer = await reader.discover({ intent: "io.example/weather", types: ["capability"], limit: 50 });
  const related = byServer.results.find((r) => r.id === mcp.id);
  if (related && related.match.kind === "related") assert.ok(related.match.relatedMatches.some((m) => m.id === mcpServerId && m.via === "provider"));

  // Filters on the stated contract: parent, input fields, output fields, declared auth, freshness.
  const ofServer = await reader.discover({ intent: "weather", types: ["capability"], filters: { providers: [mcpServerId] }, limit: 50 });
  assert.deepEqual(ofServer.results.map((r) => r.native?.id).sort(), ["get_weather", "get_weather_data"]);
  const withTemp = await reader.discover({ intent: "weather", types: ["capability"], filters: { outputFields: ["temperature", "humidity"] }, limit: 50 });
  assert.deepEqual(withTemp.results.map((r) => r.native?.id), ["get_weather_data"], "only the tool whose output schema states both fields");
  const byInput = await reader.discover({ intent: "weather", types: ["capability"], filters: { inputFields: ["LOCATION"] }, limit: 50 });
  assert.deepEqual(byInput.results.map((r) => r.native?.id).sort(), ["getWeather", "get_weather", "get_weather_data"]);
  const anon = await reader.discover({ intent: "pet", types: ["capability"], filters: { requiresAuth: false, protocols: ["openapi"] }, limit: 50 });
  assert.ok(anon.results.length >= 4 && anon.results.every((r) => r.native?.document === url("/petstore.yaml")), "petstore declares no security");
  const authed = await reader.discover({ intent: "board", types: ["capability"], filters: { requiresAuth: true }, limit: 50 });
  assert.ok(authed.results.some((r) => r.native?.id === "get-board"));
  const future = await reader.discover({ intent: "weather", types: ["capability"], filters: { observedSince: new Date(Date.now() + 60_000).toISOString() }, limit: 50 });
  assert.deepEqual(future.results, []);
  await assert.rejects(reader.discover({ intent: "weather", filters: { observedSince: "yesterday" } }), /observedSince/);
});

test("capability detail: native identity, contract with sources, unknowns, freshness and a native path Search does not take", async () => {
  const out = await reader.discover({ intent: "traffic route optimizer", types: ["capability"], limit: 50 });
  const skill = await reader.capability(nativeId(out, "a2a", "route-optimizer-traffic")!.id);
  assert.equal(skill.native!.protocol, "a2a");
  assert.ok("source" in skill.native! && skill.native.source.kind === "crawler");
  assert.equal(skill.providers[0]!.type, "agent");
  assert.equal(skill.contract.inputSchema, null, "A2A skills state no input schema; none is invented");
  assert.ok(skill.unknown.some((u) => /input schema/i.test(u)), JSON.stringify(skill.unknown));
  assert.equal((skill.requirements.authentication as { value: unknown }).value, true);
  assert.equal(skill.freshness.stale, false);
  assert.equal(skill.next.path, "native");
  assert.equal(skill.next.searchConnects, false);
  if (skill.next.path === "native") {
    assert.equal(skill.next.via, "a2a");
    assert.match(skill.next.note, /not connected|has not connected|does not connect/i);
    assert.ok(JSON.stringify(skill.next.requirements).includes(url("/a2a/v1")), "the interfaces the card states");
  }
  assert.ok(skill.evidence.notChecked.some((n) => /availability is not proof/i.test(n)));

  const pets = await reader.discover({ intent: "add pet", types: ["capability"], filters: { protocols: ["openapi"] }, limit: 50 });
  const addPet = await reader.capability(nativeId(pets, "openapi", "addPet")!.id);
  assert.deepEqual(addPet.contract.inputs.map((f) => `${f.name}${f.required ? "*" : ""}`).sort(), ["name*", "tag"]);
  assert.deepEqual(addPet.contract.outputs.map((f) => f.name).sort(), ["id", "name", "tag"], "allOf of the shared schemas, resolved");
  assert.equal(addPet.contract.history.length, 1);
  assert.equal(addPet.contract.history[0]!.current, true);
  assert.equal(addPet.next.path, "native");
  if (addPet.next.path === "native") assert.equal(addPet.next.via, "openapi");
  assert.equal(addPet.descriptionIsPublisherText, true);

  const appport = await reader.discover({ intent: "create an invoice", types: ["capability"], limit: 50 });
  const create = await reader.capability(nativeId(appport, "appport", "invoice.create")!.id);
  assert.equal(create.next.path, "appport");
  assert.equal(create.next.searchConnects, false);
  assert.match(create.requirements.authority, /grants nothing/i);
  assert.equal(create.native!.contractDigest, create.contract.appportDigest!.value);
});

test("a changed contract becomes history, a dropped operation is retired with its past kept, and it reappears when listed again", async () => {
  const before = await reader.discover({ intent: "pet", types: ["capability"], filters: { protocols: ["openapi"] }, limit: 50 });
  const addPetId = nativeId(before, "openapi", "addPet")!.id;
  const deletePetId = nativeId(before, "openapi", "deletePet")!.id;
  const t0 = new Date().toISOString();
  await new Promise((r) => setTimeout(r, 20));

  // The publisher adds a field to the shared NewPet schema and removes deletePet.
  const changed = PETSTORE.replace("        tag:\n          type: string\n    Error:", "        tag:\n          type: string\n        color:\n          type: string\n    Error:").replace(/    delete:\n      description: deletes a single pet[\s\S]*?(?=components:)/, "");
  assert.notEqual(changed, PETSTORE);
  assert.ok(!changed.includes("deletePet"));
  files.set("/petstore.yaml", { type: "application/yaml", body: changed });
  await ingest(admin, { seeds: [{ kind: "document", url: url("/petstore.yaml"), adapter: "openapi" }] });
  await settled();

  const addPet = await reader.capability(addPetId);
  assert.ok(addPet.contract.inputs.some((f) => f.name === "color"));
  assert.equal(addPet.contract.history.length, 2, "both contracts are kept");
  assert.equal(addPet.contract.history.filter((h) => h.current).length, 1);
  assert.ok(addPet.contract.history.find((h) => h.current)!.lastObservedAt >= addPet.contract.history.find((h) => !h.current)!.lastObservedAt, "the newer contract is the current one");
  assert.equal(addPet.status, "active");

  const gone = await reader.capability(deletePetId);
  assert.equal(gone.status, "retired");
  assert.match(gone.history.events.at(-1)!.reason ?? "", /^document: no longer listed/);
  const past = await reader.capability(deletePetId, { asOf: t0 });
  assert.equal(past.status, "active", "asOf shows it as it was");
  const now = await reader.discover({ intent: "delete pet", types: ["capability"], filters: { protocols: ["openapi"] }, limit: 50 });
  assert.equal(nativeId(now, "openapi", "deletePet"), undefined, "a retired capability is not offered by default");
  const retired = await reader.discover({ intent: "delete pet", types: ["capability"], filters: { protocols: ["openapi"], status: ["retired"] }, limit: 50 });
  assert.ok(nativeId(retired, "openapi", "deletePet"), "but it is still findable as retired");
  assert.equal(gone.next.available, false, "no integration path is offered for a retired capability");

  files.set("/petstore.yaml", { type: "application/yaml", body: PETSTORE });
  await ingest(admin, { seeds: [{ kind: "document", url: url("/petstore.yaml"), adapter: "openapi" }] });
  await settled();
  const back = await reader.capability(deletePetId);
  assert.equal(back.status, "active");
  assert.deepEqual(back.history.events.map((e) => e.kind), ["created", "retired", "reactivated"]);
  const again = await reader.discover({ intent: "delete pet", types: ["capability"], filters: { protocols: ["openapi"] }, limit: 50 });
  assert.equal(nativeId(again, "openapi", "deletePet")!.id, deletePetId, "the same identity reappears");
  const restored = await reader.capability(addPetId);
  assert.equal(restored.contract.history.filter((h) => h.current).length, 1);
  assert.equal(restored.contract.history.length, 3, "A, B, then A again: each change is a history entry");
  assert.equal(restored.contract.history.at(-1)!.current, true, "only the latest listing is current");
  assert.ok(!restored.contract.inputs.some((f) => f.name === "color"), "the current contract is the one listed now, not the larger older one");
});

test("conflicting claims from a crawl and a publisher are both shown, with the selection stated", async () => {
  const before = await reader.discover({ intent: "tic tac toe board", types: ["capability"], limit: 50 });
  const boardId = nativeId(before, "openapi", "get-board")!.id;
  // A publisher submits the same document with a different response for get-board.
  const theirs = TICTACTOE.replace("      operationId: get-board\n      responses:\n        '200':\n          description: OK\n          content:\n            application/json:\n              schema:\n                $ref: '#/components/schemas/status'", "      operationId: get-board\n      responses:\n        '200':\n          description: OK\n          content:\n            application/json:\n              schema:\n                type: object\n                properties:\n                  cells:\n                    type: array");
  assert.notEqual(theirs, TICTACTOE);
  await publishing.submitDocument(publisher, { adapter: "openapi", body: theirs, url: url("/tictactoe.yaml") });
  await settled();
  const board = await reader.capability(boardId);
  const conflict = board.contract.conflicts.find((c) => c.predicate === "outputSchema");
  assert.ok(conflict, JSON.stringify(board.contract.conflicts));
  assert.deepEqual(conflict.values.map((v) => v.source.split(":")[0]).sort(), ["crawler", "publisher"]);
  assert.ok(board.contract.selection.length > 0);
  assert.ok(!board.evidence.labels.includes("publisher-verified"), "a submission is never verification");
});

test("duplicate ingestion is idempotent: same identities, no new contract versions, no lifecycle events", async () => {
  const snapshot = async () => {
    const out = await reader.discover({ intent: "pet weather invoice route board", types: ["capability"], limit: 50 });
    const views = await Promise.all(out.results.map((r) => reader.capability(r.id)));
    return Object.fromEntries(views.map((v) => [v.id, { status: v.status, versions: v.contract.history.length, events: v.history.events.length }]));
  };
  const a = await snapshot();
  await ingest(admin, { seeds: SEEDS() });
  const again = await publishing.submitDocument(publisher, { adapter: "mcp-tools", body: spec("mcp-2025-11-25-tools-list-complete.json"), url: url("/mcp") });
  assert.equal(again.lifecycle, undefined);
  await settled();
  assert.deepEqual(await snapshot(), a);
});

test("public and private discovery stay isolated", async () => {
  const card = JSON.parse(agentCard());
  card.name = "Acme Zeppelin Dispatcher";
  card.skills = [{ id: "dispatch-zeppelin", name: "Dispatch a zeppelin", description: "Quarantined zeppelin dispatch for Acme staff.", tags: ["zeppelin"] }];
  files.set("/acme/agent-card.json", { type: "application/json", body: JSON.stringify(card) });
  await ingest(acme, { seeds: [{ kind: "document", url: url("/acme/agent-card.json"), adapter: "a2a-agent-card" }], visibility: "org:acme" });
  await settled();
  const mine = await acme.discover({ intent: "zeppelin dispatch", types: ["capability"] });
  const hit = nativeId(mine, "a2a", "dispatch-zeppelin");
  assert.ok(hit);
  const theirs = await reader.discover({ intent: "zeppelin dispatch", types: ["capability"] });
  assert.deepEqual(theirs.results, []);
  await assert.rejects(reader.capability(hit.id));
  const filtered = await reader.discover({ intent: "zeppelin", types: ["capability"], filters: { providers: [hit.providers[0]!.id] } });
  assert.deepEqual(filtered.results, [], "a private parent id reveals nothing through a filter");
});

test("pagination is stable, and a full rebuild answers the same", async () => {
  const intent = "pet weather board route invoice map";
  const all = await reader.discover({ intent, types: ["capability"], limit: 50 });
  assert.ok(all.results.length >= 10, String(all.results.length));
  const pages: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await reader.discover({ intent, types: ["capability"], limit: 3, ...(cursor ? { cursor } : {}) });
    pages.push(...page.results.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(pages, all.results.map((r) => r.id), "pages concatenate to the full ordering, without gaps or repeats");

  const views = await Promise.all(all.results.map((r) => reader.capability(r.id)));
  const gen = all.index.generation;
  await rt.projector.rebuild();
  await settled();
  const rebuilt = await reader.discover({ intent, types: ["capability"], limit: 50 });
  assert.ok(rebuilt.index.generation > gen);
  assert.deepEqual(rebuilt.results.map(stable), all.results.map(stable), "the rebuilt index gives the same results, explanations and native identities");
  const after = await Promise.all(all.results.map((r) => reader.capability(r.id)));
  const strip = (v: CapabilityView) => ({ ...v, asOf: "", freshness: { ...v.freshness, ageDays: null } });
  assert.deepEqual(after.map(strip), views.map(strip), "and the same detail, history included");
});

test("Search never contacts, invokes or authorizes a discovered capability", async () => {
  // Every request the documents server saw was a credential-free GET for a document.
  assert.ok(docRequests.length > 0);
  assert.ok(docRequests.every((r) => r.method === "GET" && !r.authorization), JSON.stringify(docRequests));
  const documents = new Set(["/.well-known/agent-card.json", "/petstore.yaml", "/tictactoe.yaml", "/weather-openapi.json", "/acme/agent-card.json"]);
  const contacted = docRequests.filter((r) => !documents.has(r.path) && !r.path.startsWith("/.well-known/") && r.path !== "/robots.txt");
  assert.deepEqual(contacted, [], "no A2A, MCP or OpenAPI endpoint was contacted");
  // The AppPort application saw document reads only and executed nothing.
  assert.ok(app.requests.every((r) => r.method === "GET" && r.authorization === "absent"), JSON.stringify(app.requests));
  assert.deepEqual(app.calls, []);
  // Every capability's next step says Search does not connect, and none carries a credential.
  const out = await reader.discover({ intent: "pet weather board route invoice map", types: ["capability"], limit: 50 });
  for (const r of out.results) {
    const v = await reader.capability(r.id);
    assert.equal(v.next.searchConnects, false, r.id);
    const text = JSON.stringify(v);
    for (const secret of secrets) assert.ok(!text.includes(secret), "no Search credential appears in a capability record");
  }
});
