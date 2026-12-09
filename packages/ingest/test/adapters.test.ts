import { test } from "node:test";
import assert from "node:assert/strict";
import { a2aAdapter, apiCatalogAdapter, htmlAdapter, llmsTxtAdapter, mcpRegistryAdapter, mcpServerJsonAdapter, openApiAdapter, type AdapterOutput, type DocumentContext } from "../src/index.js";
import { A2A_03_CARD, A2A_1_CARD, API_CATALOG, HTML_PAGE, LLMS_TXT, MCP_REGISTRY_PAGE, OPENAPI_31, OPENAPI_YAML, SWAGGER_2 } from "./fixtures.js";

const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));
const ctx = (url: string): DocumentContext => ({
  url,
  network: "web",
  visibility: { scope: "public" },
  observedAt: "2026-12-01T00:00:00.000Z",
  origin: { kind: "retrieved", sourceKind: "crawler", sourceId: "test" },
  content: { hash: "sha256:00", ref: "evidence:doc_00" },
});
const stmt = (o: AdapterOutput, i: number, predicate: string) => o.observations[i]!.input.statements?.find((s) => s.predicate === predicate)?.value;
const codes = (o: AdapterOutput) => o.findings.map((f) => f.code);

// ------------------------------------------------------------------ A2A

test("A2A 1.0 card: agent, skills as capabilities, endpoints; signatures present but not verified", () => {
  const o = a2aAdapter.parse(enc(A2A_1_CARD), ctx("https://agents.example.com/.well-known/agent-card.json"));
  assert.equal(o.status, "parsed");
  const agent = o.observations.find((x) => x.input.resourceType === "agent")!;
  const ids = agent.input.identifiers.map((i) => `${i.scheme}=${i.value}`);
  assert.ok(ids.includes("a2a-agent-card=https://agents.example.com/.well-known/agent-card.json"));
  assert.ok(ids.includes("api-endpoint=https://agents.example.com/a2a/v1"));
  // A tenant-qualified interface is shared infrastructure, not an identity.
  assert.ok(!ids.includes("api-endpoint=https://shared.example.com/a2a"));
  assert.equal(agent.input.basis, "declared");
  const skills = o.observations.filter((x) => x.input.resourceType === "capability");
  assert.deepEqual(skills.map((s) => s.input.identifiers[0]!.value), [
    "https://agents.example.com/.well-known/agent-card.json#a2a-skill=research",
    "https://agents.example.com/.well-known/agent-card.json#a2a-skill=book",
  ]);
  assert.equal(agent.input.relationships?.filter((r) => r.kind === "implements").length, 2);
  const sig = agent.input.statements?.find((s) => s.predicate === "a2a.signatures.present");
  assert.ok(sig, "signature presence recorded");
  assert.ok(!agent.input.statements?.some((s) => /signature.*verified/i.test(s.predicate)), "no signature verification claimed");
  assert.equal(agent.input.content?.ref, "evidence:doc_00", "original card kept as evidence");
  assert.equal(agent.input.rights?.retention, "full");
});

test("A2A 0.3 card shape is understood", () => {
  const o = a2aAdapter.parse(enc(A2A_03_CARD), ctx("https://legacy.example.com/.well-known/agent-card.json"));
  assert.equal(o.status, "parsed");
  const agent = o.observations.find((x) => x.input.resourceType === "agent")!;
  const endpoints = agent.input.identifiers.filter((i) => i.scheme === "api-endpoint").map((i) => i.value);
  assert.deepEqual(endpoints.sort(), ["https://legacy.example.com/a2a", "https://legacy.example.com/a2a/grpc"]);
  assert.equal(agent.input.protocol?.version, "0.3.0");
});

test("malformed Agent Cards are invalid with findings and no observations", () => {
  const cases: [unknown, string][] = [
    ["{not json", "document.not-json"],
    [[1, 2], "a2a.not-object"],
    [{ ...A2A_1_CARD, name: undefined }, "a2a.name-missing"],
    [{ ...A2A_1_CARD, supportedInterfaces: [{ url: "ftp://x" }] }, "a2a.no-interface"],
    [{ ...A2A_1_CARD, skills: "lots" }, "a2a.skills-missing"],
  ];
  for (const [body, code] of cases) {
    const o = a2aAdapter.parse(enc(body), ctx("https://x.example.com/.well-known/agent-card.json"));
    assert.equal(o.status, "invalid", code);
    assert.equal(o.observations.length, 0);
    assert.ok(codes(o).includes(code), `${code} in ${codes(o)}`);
  }
  // A card that is valid but sloppy is parsed with warnings, not rejected.
  const sloppy = a2aAdapter.parse(enc({ ...A2A_1_CARD, description: undefined, skills: [{ id: "x" }, A2A_1_CARD.skills[0]] }), ctx("https://x.example.com/c.json"));
  assert.equal(sloppy.status, "parsed");
  assert.ok(codes(sloppy).includes("a2a.description-missing"));
  assert.ok(codes(sloppy).includes("a2a.skill-invalid"));
});

// ------------------------------------------------------------------ MCP

test("MCP Registry page: servers, concrete remotes as endpoints, templated remotes not, cursor as a follow-up, no tools", () => {
  const o = mcpRegistryAdapter.parse(enc(MCP_REGISTRY_PAGE), ctx("https://registry.example.org/v0.1/servers?limit=2"));
  assert.equal(o.status, "parsed");
  const weather = o.observations.find((x) => x.input.identifiers.some((i) => i.value === "registry.example.org/io.example/weather"))!;
  assert.equal(weather.input.resourceType, "mcp_server");
  const ids = weather.input.identifiers.map((i) => `${i.scheme}=${i.value}`);
  assert.ok(ids.includes("mcp-endpoint=https://mcp.example.com/weather"));
  assert.ok(!ids.some((i) => i.includes("{tenant}")), "templated URL is not an identity");
  assert.deepEqual(o.followUps.map((f) => f.rule), ["mcp-registry-page"]);
  assert.equal(new URL(o.followUps[0]!.url).searchParams.get("cursor"), "io.example/flights:0.4.0");
  assert.ok(codes(o).includes("mcp.tools-not-described"));
  assert.ok(!o.observations.some((x) => x.input.statements?.some((s) => s.predicate === "tools")), "tools are never invented");
});

test("MCP Registry: a deleted entry may only annotate an existing resource", () => {
  const page = { servers: [{ ...MCP_REGISTRY_PAGE.servers[0], _meta: { "io.modelcontextprotocol.registry/official": { status: "deleted" } } }], metadata: {} };
  const o = mcpRegistryAdapter.parse(enc(page), ctx("https://registry.example.org/v0.1/servers"));
  assert.equal(o.observations.length, 1);
  assert.equal(o.observations[0]!.requireExisting, true);
});

test("invalid MCP documents are invalid", () => {
  for (const body of ["<html>", { servers: "x" }, { items: [] }]) {
    assert.equal(mcpRegistryAdapter.parse(enc(body), ctx("https://registry.example.org/v0.1/servers")).status, "invalid");
  }
  for (const body of ["nope", [], { description: "no name" }]) {
    assert.equal(mcpServerJsonAdapter.parse(enc(body), ctx("https://example.com/server.json")).status, "invalid");
  }
  const ok = mcpServerJsonAdapter.parse(enc(MCP_REGISTRY_PAGE.servers[0]!.server), ctx("https://example.com/server.json"));
  assert.equal(ok.status, "parsed");
  assert.equal(ok.primary?.resourceType, "mcp_server");
});

// ------------------------------------------------------------------ OpenAPI

test("OpenAPI 3.1: the API and one capability per operation, local refs resolved, remote refs reported not fetched", () => {
  const o = openApiAdapter.parse(enc(OPENAPI_31), ctx("https://api.example.com/openapi.json"));
  assert.equal(o.status, "parsed");
  const api = o.observations.find((x) => x.input.resourceType === "api")!;
  assert.deepEqual(api.input.identifiers[0], { scheme: "openapi-document", value: "https://api.example.com/openapi.json" });
  const caps = o.observations.filter((x) => x.input.resourceType === "capability");
  assert.deepEqual(caps.map((c) => c.input.identifiers[0]!.value).sort(), [
    "https://api.example.com/openapi.json#operation=GET%20%2Fitineraries%2F%7Bid%7D",
    "https://api.example.com/openapi.json#operation=createItinerary",
  ]);
  assert.equal(api.input.relationships?.filter((r) => r.kind === "exposes").length, 2);
  const create = caps.find((c) => c.input.identifiers[0]!.value.endsWith("createItinerary"))!;
  const input = JSON.stringify(create.input.statements?.find((s) => s.predicate === "inputSchema")?.value);
  assert.ok(input.includes('"from"'), "local $ref chain resolved");
  assert.ok(codes(o).some((c) => c.includes("remote-ref")), "remote $ref reported");
  const read = caps.find((c) => c.input.identifiers[0]!.value.includes("GET"))!;
  assert.equal(read.input.statements?.find((s) => s.predicate === "auth.required")?.value, false, "operation-level security: [] overrides global");
  assert.equal(create.input.statements?.find((s) => s.predicate === "auth.required")?.value, true);
});

test("OpenAPI YAML is accepted; Swagger 2, garbage and missing info are invalid", () => {
  const y = openApiAdapter.parse(enc(OPENAPI_YAML), ctx("https://hotels.example.com/openapi.yaml"));
  assert.equal(y.status, "parsed");
  assert.equal(y.observations.filter((x) => x.input.resourceType === "capability").length, 1);
  assert.ok(codes(openApiAdapter.parse(enc(SWAGGER_2), ctx("https://x.example.com/s.json"))).includes("openapi.swagger2-unsupported"));
  for (const body of ["::: not yaml or json [", { openapi: "4.0.0", info: { title: "x", version: "1" } }, { openapi: "3.0.0", paths: {} }]) {
    assert.equal(openApiAdapter.parse(enc(body), ctx("https://x.example.com/o.json")).status, "invalid", JSON.stringify(body));
  }
  // A YAML alias bomb is refused rather than expanded.
  const bomb = ["openapi: 3.0.0", "info: {title: t, version: '1'}", "paths: {}", "a: &a [x,x,x,x,x,x,x,x,x,x]", ...Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)}]`)].join("\n");
  assert.equal(openApiAdapter.parse(enc(bomb), ctx("https://x.example.com/o.yaml")).status, "invalid");
});

// ------------------------------------------------------------------ website

test("llms.txt: title, summary, same-origin documentation; OpenAPI links proposed as follow-ups only", () => {
  const o = llmsTxtAdapter.parse(enc(LLMS_TXT), ctx("https://example.com/llms.txt"));
  assert.equal(o.status, "parsed");
  assert.equal(stmt(o, 0, "name"), "Example Travel");
  assert.deepEqual(o.followUps.map((f) => `${f.rule} ${f.url}`), ["openapi-document https://example.com/openapi.json"]);
});

test("api-catalog: service-desc links become OpenAPI follow-ups", () => {
  const o = apiCatalogAdapter.parse(enc(API_CATALOG), ctx("https://example.com/.well-known/api-catalog"));
  assert.deepEqual(o.followUps.map((f) => f.url), ["https://example.com/openapi.json"]);
});

test("HTML: title, description, JSON-LD and service-desc are extracted; scripts never run", () => {
  const o = htmlAdapter.parse(enc(HTML_PAGE), ctx("https://example.com/"));
  assert.equal(o.status, "parsed");
  const org = o.observations.find((x) => x.input.resourceType === "organization");
  assert.ok(org, "JSON-LD Organization observed");
  assert.deepEqual(o.followUps.map((f) => f.url), ["https://example.com/openapi.json"]);
  assert.ok(!o.followUps.some((f) => f.url.includes("should-never-run")));
});
