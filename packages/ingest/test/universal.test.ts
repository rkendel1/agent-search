/**
 * Slice 6: adapters against the documents the specifications themselves publish
 * (test/fixtures/spec, see its README for sources and licenses). Each protocol keeps its
 * native identity and contract; the common fields are a projection beside them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { a2aAdapter, mcpToolsAdapter, openApiAdapter, type AdapterOutput, type DocumentContext } from "../src/index.js";

export const specFixture = (name: string): Buffer => readFileSync(new URL(`../../test/fixtures/spec/${name}`, import.meta.url));

const ctx = (url: string): DocumentContext => ({
  url,
  network: "web",
  visibility: { scope: "public" },
  observedAt: "2026-12-10T00:00:00.000Z",
  origin: { kind: "retrieved", sourceKind: "crawler", sourceId: "appport-search" },
});

const stmt = (o: AdapterOutput, i: number, predicate: string) => o.observations[i]!.input.statements!.find((s) => s.predicate === predicate)?.value;
const byKind = (o: AdapterOutput, type: string) => o.observations.map((x, i) => ({ x, i })).filter(({ x }) => x.input.resourceType === type);

test("A2A 1.0 specification sample: agent and skills keep their native identity, version and security as stated", () => {
  const url = "https://georoute-agent.example.com/.well-known/agent-card.json";
  const out = a2aAdapter.parse(specFixture("a2a-1.0-sample-agent-card.json"), ctx(url));
  assert.equal(out.status, "parsed");
  assert.equal(out.complete, true, "every skill was read");
  assert.deepEqual(out.protocol, { name: "a2a", version: "1.0" });
  const agent = byKind(out, "agent")[0]!;
  assert.deepEqual(stmt(out, agent.i, "native"), { protocol: "a2a", protocolVersion: "1.0", kind: "agent-card", cardShape: "1.x", document: url, documentVersion: "1.2.0" });
  // The 1.0 scheme shape is kept verbatim, not rewritten into a generic one.
  assert.deepEqual(stmt(out, agent.i, "securitySchemes"), { google: { openIdConnectSecurityScheme: { openIdConnectUrl: "https://accounts.google.com/.well-known/openid-configuration" } } });
  assert.equal(stmt(out, agent.i, "a2a.signatures.present"), 1, "signatures are recorded as present, never as verified");
  const skills = byKind(out, "capability");
  assert.deepEqual(skills.map(({ x }) => x.input.identifiers[0]!.value), [`${url}#a2a-skill=route-optimizer-traffic`, `${url}#a2a-skill=custom-map-generator`]);
  const s0 = skills[0]!.i;
  assert.deepEqual(stmt(out, s0, "native"), { protocol: "a2a", protocolVersion: "1.0", id: "route-optimizer-traffic", kind: "skill", document: url, documentVersion: "1.2.0" });
  assert.equal(stmt(out, s0, "auth.required"), true, "the card's requirement applies to every skill");
  assert.equal(stmt(out, s0, "auth.basis"), "a2a card securityRequirements (applies to every skill)");
  assert.deepEqual(stmt(out, s0, "outputModes"), ["application/json", "application/vnd.geo+json", "text/html"]);
  assert.equal(stmt(out, s0, "inputSchema"), undefined, "A2A skills have no input schema; none is invented");
});

test("A2A 0.3 specification sample: the legacy shape, its own protocol version and security shape", () => {
  const url = "https://georoute-agent.example.com/.well-known/agent.json";
  const out = a2aAdapter.parse(specFixture("a2a-0.3-sample-agent-card.json"), ctx(url));
  assert.equal(out.status, "parsed");
  assert.deepEqual(out.protocol, { name: "a2a", version: "0.2.9" }, "the card's stated protocolVersion, not a guess");
  const agent = byKind(out, "agent")[0]!;
  assert.equal((stmt(out, agent.i, "native") as { cardShape: string }).cardShape, "0.3");
  assert.deepEqual(stmt(out, agent.i, "securityRequirements"), [{ google: ["openid", "profile", "email"] }], "0.3 `security` kept as stated");
  assert.equal(stmt(out, agent.i, "a2a.extendedCard.declared"), true);
  const interfaces = stmt(out, agent.i, "interfaces") as { url: string; binding: string }[];
  assert.deepEqual(interfaces.map((i) => `${i.binding} ${i.url}`), ["JSONRPC https://georoute-agent.example.com/a2a/v1", "GRPC https://georoute-agent.example.com/a2a/grpc", "HTTP+JSON https://georoute-agent.example.com/a2a/json"], "the repeated JSONRPC interface is listed once");
  const skill = byKind(out, "capability")[0]!;
  assert.equal(stmt(out, skill.i, "auth.required"), true);
  assert.equal((stmt(out, skill.i, "native") as { protocolVersion: string }).protocolVersion, "0.2.9");
});

test("A2A: a skill's own security requirements replace the card's; an empty alternative means anonymous is allowed", () => {
  const card = JSON.parse(specFixture("a2a-1.0-sample-agent-card.json").toString("utf8"));
  card.skills[1].securityRequirements = [{ schemes: {} }];
  const out = a2aAdapter.parse(Buffer.from(JSON.stringify(card)), ctx("https://georoute-agent.example.com/.well-known/agent-card.json"));
  const skills = byKind(out, "capability");
  assert.equal(stmt(out, skills[0]!.i, "auth.required"), true);
  assert.equal(stmt(out, skills[1]!.i, "auth.required"), false);
  assert.equal(stmt(out, skills[1]!.i, "auth.basis"), "a2a skill securityRequirements");
});

test("MCP specification tools/list page: a page with nextCursor is partial, so it can never retire tools", () => {
  const endpoint = "https://mcp.example.com/mcp";
  const out = mcpToolsAdapter.parse(specFixture("mcp-2025-11-25-tools-list-page.json"), { ...ctx(endpoint), origin: { kind: "submitted", publisherId: "pub_1" } });
  assert.equal(out.status, "parsed");
  assert.equal(out.complete, false);
  assert.ok(out.findings.some((f) => f.code === "mcp-tools.partial"));
  const server = out.observations[0]!.input;
  assert.equal(server.statements!.find((s) => s.predicate === "mcp.toolCount"), undefined, "a page does not state the server's tool count");
  assert.deepEqual(server.retracts, ["mcp.toolCount"]);
  assert.equal(server.source.adapter, "mcp-tools-page");
  assert.equal(server.relationships, undefined, "a page states no tool set for the server");
  assert.deepEqual(out.observations[1]!.input.relationships, [{ kind: "available_through", target: { type: "mcp_server", identifiers: [{ scheme: "mcp-endpoint", value: endpoint }] } }]);
  const tool = byKind(out, "capability")[0]!;
  assert.deepEqual(stmt(out, tool.i, "native"), { protocol: "mcp", kind: "tool", id: "get_weather", document: endpoint, source: "tools/list" });
  assert.deepEqual(stmt(out, tool.i, "mcp.execution"), { taskSupport: "optional" }, "native metadata kept as stated");
  assert.equal(stmt(out, tool.i, "name"), "Weather Information Provider", "title is the display name");
  assert.equal(out.observations[0]!.input.source.kind, "publisher", "tools come only from a publisher's submission");
});

test("MCP: a complete tools/list records each tool's exact input and output schema", () => {
  const out = mcpToolsAdapter.parse(specFixture("mcp-2025-11-25-tools-list-complete.json"), ctx("https://mcp.example.com/mcp"));
  assert.equal(out.complete, true);
  const tools = byKind(out, "capability");
  assert.equal(tools.length, 2);
  const data = tools[1]!.i;
  assert.deepEqual(stmt(out, data, "outputSchema"), JSON.parse(specFixture("mcp-2025-11-25-tools-list-complete.json").toString("utf8")).tools[1].outputSchema);
  assert.equal(stmt(out, tools[0]!.i, "outputSchema"), undefined, "no output schema stated, none recorded");
  assert.deepEqual(out.observations[0]!.input.retracts, ["mcp.toolListPartial"]);
});

test("MCP: a malformed input schema is reported and not recorded; the tool stays discoverable by name", () => {
  const body = JSON.stringify({ tools: [{ name: "broken", description: "Has a string where a schema belongs.", inputSchema: "not a schema" }] });
  const out = mcpToolsAdapter.parse(Buffer.from(body), ctx("https://mcp.example.com/mcp"));
  assert.equal(out.status, "parsed");
  assert.ok(out.findings.some((f) => f.code === "mcp-tools.input-schema-missing"));
  assert.equal(stmt(out, 1, "inputSchema"), undefined);
  assert.equal(stmt(out, 1, "mcp.tool"), "broken");
});

test("OpenAPI 3.0 petstore-expanded (OAI): operations share resolved schemas and keep their source document", () => {
  const url = "https://petstore.example.com/openapi.yaml";
  const out = openApiAdapter.parse(specFixture("openapi-3.0-petstore-expanded.yaml"), ctx(url));
  assert.equal(out.status, "parsed");
  assert.equal(out.complete, true);
  const ops = byKind(out, "capability");
  assert.deepEqual(ops.map(({ i }) => (stmt(out, i, "native") as { id: string }).id), ["findPets", "addPet", "find pet by id", "deletePet"]);
  const find = ops[0]!.i;
  const add = ops[1]!.i;
  assert.deepEqual(stmt(out, find, "native"), { protocol: "openapi", protocolVersion: "3.0.0", kind: "operation", id: "findPets", operationId: "findPets", method: "GET", path: "/pets", document: url, documentVersion: "1.0.0" });
  // components/schemas/Pet is shared by findPets (array of Pet) and addPet (Pet): both see it resolved.
  const petOf = (o: unknown) => JSON.stringify(o).includes('"allOf"');
  assert.ok(petOf(stmt(out, find, "outputSchema")) && petOf(stmt(out, add, "outputSchema")), "the shared Pet schema is resolved in both operations");
  assert.ok(!JSON.stringify(stmt(out, add, "outputSchema")).includes("$ref"), "local refs resolved");
  assert.deepEqual((stmt(out, find, "interfaces") as { url: string }[]).map((i) => i.url), ["https://petstore.swagger.io/v2"]);
  for (const { x } of ops) assert.equal(x.input.source.originalId, url, "each operation keeps the document it came from");
});

test("OpenAPI 3.1 tictactoe (OAI): no servers means the specification's default server, marked as derived; security alternatives", () => {
  const url = "https://tictactoe.example.com/api/openapi.yaml";
  const out = openApiAdapter.parse(specFixture("openapi-3.1-tictactoe.yaml"), ctx(url));
  assert.equal(out.status, "parsed");
  assert.ok(out.findings.some((f) => f.code === "openapi.default-server"));
  const ops = byKind(out, "capability");
  const board = ops.find(({ i }) => stmt(out, i, "openapi.operationId") === "get-board")!.i;
  assert.deepEqual(stmt(out, board, "interfaces"), [{ protocol: "http", url: "https://tictactoe.example.com/", method: "GET", path: "/board", serverSource: "default" }]);
  assert.deepEqual(stmt(out, board, "securityRequirements"), [{ defaultApiKey: [] }, { app2AppOauth: ["board:read"] }], "requirements kept as stated");
  assert.equal(stmt(out, board, "auth.required"), true, "every alternative names a scheme");
});

test("OpenAPI: path and operation servers replace the document's; an empty security alternative means optional auth", () => {
  const doc = {
    openapi: "3.1.0",
    info: { title: "Servers", version: "1" },
    servers: [{ url: "https://api.example.com/v1" }],
    security: [{ key: [] }, {}],
    components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "x-key" } } },
    paths: {
      "/a": { get: { operationId: "a", responses: { "200": { description: "ok" } } } },
      "/b": { servers: [{ url: "https://b.example.com" }], get: { operationId: "b", responses: { "200": { description: "ok" } } } },
      "/c": { get: { operationId: "c", servers: [{ url: "https://c.example.com" }], security: [{ key: [] }], responses: { "200": { description: "ok" } } } },
    },
  };
  const out = openApiAdapter.parse(Buffer.from(JSON.stringify(doc)), ctx("https://api.example.com/openapi.json"));
  const at = (id: string) => byKind(out, "capability").find(({ i }) => stmt(out, i, "openapi.operationId") === id)!.i;
  const iface = (id: string) => (stmt(out, at(id), "interfaces") as { url: string; serverSource: string }[])[0];
  assert.deepEqual([iface("a")!.url, iface("a")!.serverSource], ["https://api.example.com/v1", "document"]);
  assert.deepEqual([iface("b")!.url, iface("b")!.serverSource], ["https://b.example.com/", "path"]);
  assert.deepEqual([iface("c")!.url, iface("c")!.serverSource], ["https://c.example.com/", "operation"]);
  assert.equal(stmt(out, at("a"), "auth.required"), false, "anonymous is one of the alternatives");
  assert.equal(stmt(out, at("c"), "auth.required"), true);
});

test("OpenAPI: a document cut at the operation limit is not complete", () => {
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < 501; i++) paths[`/p${i}`] = { get: { operationId: `op${i}`, responses: { "200": { description: "ok" } } } };
  const out = openApiAdapter.parse(Buffer.from(JSON.stringify({ openapi: "3.1.0", info: { title: "Big", version: "1" }, paths })), ctx("https://big.example.com/openapi.json"));
  assert.equal(out.complete, false);
  assert.ok(out.findings.some((f) => f.code === "openapi.operations-truncated"));
});
