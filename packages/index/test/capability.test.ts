import { test } from "node:test";
import assert from "node:assert/strict";
import { ResourceLedger, type ObservationInput, type SourceRef, type Viewer } from "@appport/search-core";
import { IndexProjector, SearchApi, explain, schemaFields } from "../src/index.js";

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const ACME: Viewer = { scopes: [{ scope: "organization", organizationId: "acme" }] };
const appport: SourceRef = { kind: "crawler", id: "appport-search", adapter: "appport-discovery", adapterVersion: "0.1.0" };
const openapi: SourceRef = { kind: "crawler", id: "appport-search", adapter: "openapi", adapterVersion: "0.1.0" };
const mcp: SourceRef = { kind: "publisher", id: "pub_weather", adapter: "mcp-tools", adapterVersion: "0.1.0" };
const ORIGIN = "https://invoicing.example";
const ref = (name: string) => `${ORIGIN}/.well-known/appport#capability=${encodeURIComponent(`${name}@1`)}`;
const T0 = "2026-12-01T00:00:00.000Z";

function obs(source: SourceRef, type: ObservationInput["resourceType"], id: { scheme: string; value: string }, statements: Record<string, unknown>, extra: Partial<ObservationInput> = {}): ObservationInput {
  return {
    source,
    network: "web",
    visibility: { scope: "public" },
    resourceType: type,
    identifiers: [id as never],
    basis: "declared",
    observedAt: T0,
    statements: Object.entries(statements).map(([predicate, value]) => ({ predicate, value })),
    ...extra,
  };
}

const CREATE_INPUT = { type: "object", required: ["customerEmail", "amountCents"], properties: { customerEmail: { type: "string", description: "Email address the invoice is sent to" }, amountCents: { type: "integer" }, memo: { type: "string" } } };

async function seed(now: { t: Date }) {
  const l = new ResourceLedger({ path: "memory", namespace: `c${Math.random().toString(36).slice(2)}` });
  const projector = new IndexProjector({ ledger: l });
  const api = new SearchApi({ ledger: l, projector, refreshIntervalMs: 0, now: () => now.t });
  await l.observe(obs(appport, "service", { scheme: "appport-origin", value: ORIGIN }, { name: "Example Invoicing", protocols: ["appport"], "appport.application.id": "dev.example.invoicing" }, {
    relationships: ["invoice.create", "invoice.get"].map((n) => ({ kind: "exposes" as const, target: { type: "capability" as const, identifiers: [{ scheme: "capability-ref" as const, value: ref(n) }] } })),
  }));
  await l.observe(obs(appport, "capability", { scheme: "capability-ref", value: ref("invoice.create") }, {
    name: "invoice.create", description: "Create an invoice for a customer and send it by email.", "capability.kind": "appport-capability", "appport.capability": { name: "invoice.create", version: 1 }, version: 1,
    inputSchema: CREATE_INPUT, outputSchema: { type: "object", properties: { id: { type: "string" } } }, "appport.permissions": ["invoices.write"], "appport.effect": "consequential", "auth.required": true, protocols: ["appport"],
  }));
  await l.observe(obs(appport, "capability", { scheme: "capability-ref", value: ref("invoice.get") }, {
    name: "invoice.get", description: "Read an invoice by id.", "capability.kind": "appport-capability", "appport.capability": { name: "invoice.get", version: 1 }, version: 1, inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } }, protocols: ["appport"],
  }));
  const createId = (await l.findByIdentifier(PUBLIC, "capability", { scheme: "capability-ref", value: ref("invoice.create") }))!;
  await l.recordVerification({ resourceId: createId, dimension: "protocol", target: "appport/1:capability-reference", outcome: "verified", method: "appport.discoverApplication", verifier: { kind: "protocol-probe", id: "appport-search" }, checkedAt: T0, expiresAt: "2027-01-08T00:00:00.000Z", evidence: { kind: "appport.public-discovery.capability" } } as never, PUBLIC);
  await l.observe(obs(openapi, "capability", { scheme: "capability-ref", value: "https://data.example/openapi.json#operation=normalize" }, {
    name: "Normalize records", description: "Clean a table of records.", "capability.kind": "openapi-operation", "openapi.operationId": "normalize",
    inputSchema: { parameters: [{ name: "dialect", in: "query", required: false, schema: { type: "string" } }], body: { required: true, content: { "text/csv": { type: "string" } } } }, outputSchema: { "200": { "application/json": { type: "array" } } }, "auth.required": false, protocols: ["openapi", "http"],
  }));
  await l.observe(obs(mcp, "capability", { scheme: "capability-ref", value: "https://weather.example/mcp#mcp-tool=get_forecast" }, {
    name: "Weather forecast", description: "Get the weather forecast for a city.", "capability.kind": "mcp-tool", "mcp.tool": "get_forecast", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, protocols: ["mcp"],
  }));
  await l.observe({ ...obs(appport, "capability", { scheme: "capability-ref", value: "https://acme.internal/.well-known/appport#capability=invoice.void%401" }, { name: "invoice.void", description: "Void an invoice (internal).", "capability.kind": "appport-capability", protocols: ["appport"] }), visibility: { scope: "organization", organizationId: "acme" } });
  await projector.rebuild();
  return { l, api, createId };
}

test("schema fields come from the schema as stated; nothing is added", () => {
  assert.deepEqual(schemaFields(CREATE_INPUT), [
    { name: "customerEmail", required: true, type: "string", description: "Email address the invoice is sent to" },
    { name: "amountCents", required: true, type: "integer" },
    { name: "memo", required: false, type: "string" },
  ]);
  assert.deepEqual(schemaFields({ parameters: [{ name: "q", in: "query", required: true }], body: { content: { "text/csv": { type: "string" } } } }), [{ name: "q", required: true, in: "query" }]);
  assert.deepEqual(schemaFields(undefined), []);
});

test("1/10: intent discovery finds capabilities and explains each match deterministically", async () => {
  const now = { t: new Date("2026-12-02T00:00:00Z") };
  const { api } = await seed(now);
  const r = await api.discover(["public"], { intent: "Create and send an invoice" });
  const top = r.results[0]!;
  assert.equal(top.title, "invoice.create");
  assert.equal(top.type, "capability");
  assert.equal(top.match.kind, "name", "create and invoice are in the name; send only in the description");
  assert.deepEqual(top.match.fields.name.sort(), ["create", "invoice"]);
  assert.deepEqual(top.match.fields.description, ["create", "send", "invoice"].filter((t) => top.match.fields.description.includes(t)));
  assert.equal(top.match.coverage, 1);
  assert.deepEqual(top.match.evidence.verified, ["protocol-verified"]);
  assert.deepEqual(top.capability?.inputs.map((f) => f.name), ["customerEmail", "amountCents", "memo"]);
  const again = await api.discover(["public"], { intent: "Create and send an invoice" });
  assert.deepEqual(again.results.map((x) => [x.id, x.match]), r.results.map((x) => [x.id, x.match]), "the same input gives the same explanation");
  // A schema-only match is labelled as such.
  const csv = await api.discover(["public"], { intent: "csv" });
  assert.equal(csv.results[0]!.title, "Normalize records");
  assert.equal(csv.results[0]!.match.kind, "schema");
  // "service" covers APIs and MCP servers as well as services.
  assert.deepEqual((await api.discover(["public"], { intent: "weather service" })).interpretation.types, ["service", "api", "mcp_server"]);
});

test("explain is a pure function of its inputs", () => {
  const base = { id: "x", type: "capability", title: "invoice.create", status: "active", network: "web", protocols: ["appport"], tags: [], capabilities: [], providers: [], labels: ["self-declared", "unverified"], score: 1, matchedTerms: [], evidence: { indexed: { generation: 1, indexedAt: T0 }, retrieved: { methods: [] }, observed: { availability: "unknown" }, publisherClaimed: false, verified: [], sourceKinds: [] } } as never;
  assert.equal(explain(base, ["invoice", "create"], [], {}, []).kind, "exact");
  assert.equal(explain(base, ["invoice", "pdf"], [], {}, []).kind, "name");
  assert.equal(explain(base, ["pdf"], [], {}, []).kind, "none");
  assert.equal(explain(base, ["bill"], [], {}, [{ title: "Billing suite" }]).kind, "related");
  assert.deepEqual(explain(base, [], ["appport"], {}, []).protocol, { requested: ["appport"], matched: ["appport"] });
});

test("capability constraints filter on stated facts only; unknown is not treated as a match", async () => {
  const { api } = await seed({ t: new Date("2026-12-02T00:00:00Z") });
  const noAuth = await api.discover(["public"], { intent: "records invoice forecast", filters: { requiresAuth: false } });
  assert.deepEqual(noAuth.results.map((x) => x.title), ["Normalize records"], "invoice.get and the MCP tool state nothing about auth, so they do not match requiresAuth=false");
  assert.deepEqual(noAuth.results[0]!.match.constraints, [{ constraint: "requiresAuth", requested: false, stated: false }]);
  const accepts = await api.discover(["public"], { intent: "normalize", filters: { accepts: ["text/csv"] } });
  assert.equal(accepts.results.length, 1);
  const effects = await api.discover(["public"], { intent: "invoice", filters: { effects: ["consequential"] } });
  assert.deepEqual(effects.results.map((x) => x.title), ["invoice.create"]);
});

test("13: an expired check stops counting as verified at query time, without re-projection", async () => {
  const now = { t: new Date("2026-12-02T00:00:00Z") };
  const { api, createId } = await seed(now);
  const before = (await api.query(["public"], { q: "invoice create" })).results.find((x) => x.id === createId)!;
  assert.deepEqual(before.evidence.verified, ["protocol-verified"]);
  now.t = new Date("2027-01-09T00:00:00Z");
  const after = (await api.query(["public"], { q: "invoice create" })).results.find((x) => x.id === createId)!;
  assert.deepEqual(after.evidence.verified, []);
  assert.deepEqual(after.evidence.expired, ["protocol-verified"]);
  assert.ok(after.labels.includes("unverified"));
  assert.equal((await api.query(["public"], { q: "invoice", filters: { labels: ["protocol-verified"] } })).results.length, 0, "label filters use the same rule");
  const cap = await api.capability(["public"], { id: createId });
  assert.equal(cap.evidence.checks[0]!.state, "expired");
  assert.ok(cap.evidence.notChecked.some((x) => /expired/.test(x)));
  assert.equal(cap.next.available, false, "an expired reference check is not presented as ready to use");
});

test("capability inspection: contract with sources, providers, what was and was not checked, next steps", async () => {
  const { api, createId } = await seed({ t: new Date("2026-12-02T00:00:00Z") });
  const cap = await api.capability(["public"], { id: createId });
  assert.equal(cap.name, "invoice.create");
  assert.deepEqual(cap.contract.inputSchema?.value, CREATE_INPUT);
  assert.equal(cap.contract.inputSchema?.source.adapter, "appport-discovery");
  assert.equal(cap.providers.length, 1);
  assert.equal(cap.providers[0]!.type, "service");
  assert.deepEqual(cap.requirements.permissions?.value, ["invoices.write"]);
  assert.match(cap.requirements.authority, /Search grants nothing/);
  assert.ok(cap.evidence.checked[0]!.startsWith("AppPort reference check"));
  assert.ok(cap.evidence.notChecked.includes("that the capability does what its description says"));
  assert.equal(cap.next.via, "appport");
  assert.equal(cap.next.available, true);
  assert.deepEqual((cap.next as { target: unknown }).target, { origin: ORIGIN, applicationId: "dev.example.invoicing", capability: "invoice.create", version: 1 });
  const getId = (await api.discover(["public"], { intent: "read invoice" })).results.find((x) => x.title === "invoice.get")!.id;
  const get = await api.capability(["public"], { id: getId });
  assert.equal(get.contract.outputSchema, null, "no output schema was stated, so none is shown");
  assert.equal(get.requirements.authentication.value, null);
  const tool = (await api.discover(["public"], { intent: "weather forecast" })).results.find((x) => x.type === "capability")!;
  const toolView = await api.capability(["public"], { id: tool.id });
  assert.equal(toolView.next.via, "mcp");
  assert.equal(toolView.next.available, false);
  await assert.rejects(api.capability(["public"], { id: cap.providers[0]!.id }), /not a capability/);
});

test("24: private capabilities stay out of public discovery, inspection and relationships", async () => {
  const { api, l } = await seed({ t: new Date("2026-12-02T00:00:00Z") });
  const pub = await api.discover(["public"], { intent: "void invoice" });
  assert.ok(!pub.results.some((x) => x.title === "invoice.void"));
  assert.ok(!(pub.coverage.byType["capability"]! > 4), "totals count only visible documents");
  const priv = await api.discover(["org:acme"], { intent: "void invoice" });
  assert.equal(priv.results[0]!.title, "invoice.void");
  const id = priv.results[0]!.id;
  await assert.rejects(api.capability(["public"], { id }), /not found/);
  assert.ok((await api.capability(["org:acme"], { id })).name === "invoice.void");
  assert.ok(await l.describe(id, ACME));
});
