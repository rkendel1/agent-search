import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppPort, discoverApplication, type AppPortClient } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";
import { capabilityDigest } from "@appport/protocol";
import { SearchClient, SearchApiError, SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";
import { appportTarget, compareContract } from "../src/appport.js";
import type { CapabilityView, DiscoverOutput } from "../src/client.js";

/**
 * Real AppPort interoperability, end to end, with no Search fixture standing in for AppPort:
 * the application is examples/appport-adoption/invoicing-app.mjs, built with @appport/core,
 * @appport/server and @appport/authorization; the client is @appport/client with
 * @appport/transport-http. Search runs as the product does, with loopback retrieval enabled
 * only through its documented development setting.
 */

interface InvoicingApp {
  origin: string;
  port: number;
  release: string;
  authority: { issueGrant(g: { worker: string; actor: { type: string; id: string }; capabilities: string[] }): { ref: string }; revokeGrant(ref: string): void };
  calls: string[];
  requests: { method: string; path: string; authorization: "present" | "absent" }[];
  publish(release: string): Promise<void>;
  close(): Promise<void>;
}
const example = new URL("../../../../examples/appport-adoption/invoicing-app.mjs", import.meta.url).href;
const { startInvoicingApp } = (await import(example)) as { startInvoicingApp: (o?: Record<string, unknown>) => Promise<InvoicingApp> };

const WORKER = "Bearer example-worker-token";
const READER = "Bearer example-reader-token";
const transports = { http: createHttpTransport };

let app: InvoicingApp;
let privateApp: InvoicingApp;
let docs: Server;
let D = 0;
let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
let admin: SearchClient;
let reader: SearchClient;
let acme: SearchClient;
let readerSecret = "";
let adminSecret = "";

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function ingest(client: SearchClient, input: Parameters<SearchClient["ingest"]>[0]): Promise<{ run: { id: string; status: string }; tasks: Record<string, number>; details: unknown[] }> {
  const { run } = await client.ingest(input);
  return until(async () => {
    const s = await client.ingestion(run.id);
    return s.run.status === "completed" ? s : undefined;
  }, "ingestion run");
}

const byName = (out: DiscoverOutput, name: string) => out.results.find((r) => r.title === name || r.capability?.name === name);

/** Ids of the current capabilities Search found for an intent, by capability name. */
async function found(client: SearchClient, intent: string): Promise<Record<string, string>> {
  const out = await client.discover({ intent, types: ["capability"], limit: 50 });
  return Object.fromEntries(out.results.map((r) => [r.capability?.name ?? r.title, r.id]));
}

// Other protocols, served as plain documents so their discovery runs through the real adapters.
const openapi = {
  openapi: "3.1.0",
  info: { title: "Ledger Export API", version: "2.0.0", description: "Exports accounting ledgers." },
  servers: [{ url: "https://ledger.example/api" }],
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } } },
  paths: {
    "/exports": {
      post: {
        operationId: "createExport",
        summary: "Start a ledger export as CSV",
        security: [{ key: [] }],
        requestBody: { content: { "application/json": { schema: { type: "object", required: ["from"], properties: { from: { type: "string", format: "date" } } } } } },
        responses: { "202": { description: "accepted", content: { "text/csv": { schema: { type: "string" } } } } },
      },
    },
    "/exports/{id}": { get: { operationId: "getExport", summary: "Read an export", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok" } } } },
  },
};
const agentCard = () => ({
  name: "Bookkeeping Agent",
  description: "Answers bookkeeping questions and reconciles statements.",
  version: "1.0.0",
  supportedInterfaces: [{ url: `http://127.0.0.1:${D}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [
    { id: "reconcile", name: "Reconcile a bank statement", description: "Matches statement lines to ledger entries.", tags: ["bookkeeping"] },
    { id: "explain", name: "Explain a ledger entry", description: "Explains why an entry was booked.", tags: ["bookkeeping"] },
  ],
});

before(async () => {
  app = await startInvoicingApp({ release: "1" });
  privateApp = await startInvoicingApp({ release: "1", application: { id: "dev.example.acme-internal-billing", name: "Acme Internal Billing", description: "Quarantined zebra ledger for Acme staff." } });
  docs = createServer((req, res) => {
    const json = (b: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(b));
    };
    if (req.url === "/openapi.json") return json(openapi);
    if (req.url === "/.well-known/agent-card.json") return json(agentCard());
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => docs.listen(0, "127.0.0.1", r));
  D = (docs.address() as AddressInfo).port;

  dir = mkdtempSync(join(tmpdir(), "appport-search-adoption-"));
  initDataDir(dir);
  // The documented development setting, through the environment as an operator would set it.
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${app.port},${privateApp.port},${D}` }, { dataDir: dir });
  config.log = "silent";
  assert.deepEqual(config.devLoopbackPorts, [app.port, privateApp.port, D]);
  rt = await SearchRuntime.open(config, { log: () => {} });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  await rt.projector.rebuild();
  const key = async (input: Parameters<SearchRuntime["keys"]["create"]>[0]) => (await rt.keys.create(input)).secret;
  adminSecret = await key({ name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.browse", "search.admin"] });
  readerSecret = await key({ name: "reader", owner: "app", permissions: ["search.read"] });
  const acmeSecret = await key({ name: "acme", owner: "acme", permissions: ["search.read", "search.ingest"], scopes: ["org:acme", "public"] });
  admin = new SearchClient({ baseUrl: http.url, apiKey: adminSecret });
  reader = new SearchClient({ baseUrl: http.url, apiKey: readerSecret });
  acme = new SearchClient({ baseUrl: http.url, apiKey: acmeSecret });
});

after(async () => {
  await http?.close().catch(() => {});
  await worker?.stop().catch(() => {});
  await rt?.close().catch(() => {});
  await app?.close().catch(() => {});
  await privateApp?.close().catch(() => {});
  docs?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

let createView: CapabilityView;
let getView: CapabilityView;
let ingestedAt = "";

test("interop 1-4 / acceptance 1-3, 7-11: Search ingests a real AppPort app and finds, explains and describes its capabilities", async () => {
  // 1. The application is discoverable by AppPort's own public discovery, before Search is involved.
  const pub = await discoverApplication({ origin: app.origin });
  assert.equal(pub.state, "reference-verified");
  assert.deepEqual(pub.capabilities.map((c) => c.name).sort(), ["invoice.create", "invoice.get"]);
  app.requests.length = 0;

  // 2. Search ingests the published manifest.
  const run = await ingest(admin, { seeds: [{ kind: "origin", url: app.origin }] });
  assert.equal(run.run.status, "completed");
  ingestedAt = new Date().toISOString();
  // Search read public documents only: GETs, no credentials, no capability executed.
  assert.ok(app.requests.length > 0);
  assert.ok(app.requests.every((r) => r.method === "GET" && r.authorization === "absent"), JSON.stringify(app.requests));
  assert.deepEqual(app.calls, []);

  // 3. Intent discovery finds the application's capabilities and explains why, deterministically.
  const out = await until(async () => {
    const o = await reader.discover({ intent: "Create and send an invoice" });
    return byName(o, "invoice.create") ? o : undefined;
  }, "capability in the index");
  const create = byName(out, "invoice.create")!;
  assert.equal(out.results[0]!.id, create.id, "the exact capability ranks first");
  assert.equal(create.type, "capability");
  assert.equal(out.interpretation.method, "keywords");
  assert.ok(["exact", "name"].includes(create.match.kind));
  assert.deepEqual(create.match.fields.name.sort(), ["create", "invoice"]);
  // AppPort verified the reference (digest); the text itself is still the publisher's declaration.
  assert.deepEqual(create.match.evidence.verified, ["protocol-verified"]);
  assert.equal(create.match.evidence.selfDeclared, true);
  assert.deepEqual(await reader.discover({ intent: "Create and send an invoice" }), out, "the same index answers the same way");
  assert.ok(!("confidence" in create.match));

  // Multiple capabilities of one application stay distinct resources.
  const ids = await found(reader, "invoice");
  assert.ok(ids["invoice.create"] && ids["invoice.get"]);
  assert.notEqual(ids["invoice.create"], ids["invoice.get"]);

  // A constraint the record states: the reader capability takes an id, the creator an email.
  const csvLess = await reader.discover({ intent: "invoice", types: ["capability"], filters: { effects: ["observation"] } });
  assert.deepEqual(csvLess.results.map((r) => r.capability?.name), ["invoice.get"]);

  // 4. Inspection: identity, provider, protocol, schemas, requirements, evidence, provenance.
  createView = await reader.capability(ids["invoice.create"]!);
  getView = await reader.capability(ids["invoice.get"]!);
  const manifest = await (await AppPort.discover({ origin: app.origin, transports })).load();
  const live = manifest.capabilities.find((c) => c.name === "invoice.create")!.definitions[0]!;
  assert.equal(createView.status, "active");
  assert.equal(createView.name, "invoice.create");
  assert.equal(String(createView.version), "1");
  assert.deepEqual(createView.protocols, ["appport"]);
  assert.ok(createView.identifiers.some((i) => i.scheme === "capability-ref" && i.value.startsWith(`${app.origin}/.well-known/appport#capability=`)));
  assert.equal(createView.providers[0]!.appportApplicationId, "dev.example.invoicing");
  assert.ok(createView.providers[0]!.identifiers.some((i) => i.value === app.origin));
  assert.deepEqual(createView.contract.inputSchema!.value, live.inputSchema, "input schema preserved exactly");
  assert.deepEqual(createView.contract.outputSchema!.value, live.outputSchema, "output schema preserved exactly");
  assert.deepEqual(createView.contract.inputs.filter((f) => f.required).map((f) => f.name).sort(), ["amountCents", "currency", "customerEmail"]);
  assert.equal(createView.contract.inputSchema!.source.kind, "crawler");
  assert.deepEqual(createView.requirements.permissions!.value, ["invoices.write"]);
  assert.equal(createView.requirements.effect!.value, "consequential");
  assert.equal(getView.requirements.effect!.value, "observation");
  assert.match(createView.requirements.authority, /grants nothing/i);
  assert.equal(createView.descriptionIsPublisherText, true);
  assert.equal(createView.contract.appportDigest!.value, capabilityDigest(manifest, "invoice.create", 1));
  // Evidence: a reference check Search ran, with its expiry; publisher claims kept apart.
  const check = createView.evidence.checks.find((c) => c.state === "verified")!;
  assert.ok(check, JSON.stringify(createView.evidence.checks));
  assert.ok(check.expiresAt && Date.parse(check.expiresAt) > Date.now());
  assert.deepEqual(createView.evidence.expired, []);
  assert.ok(createView.evidence.notChecked.length > 0, "what was not checked is stated");
  assert.ok(!createView.evidence.labels.includes("publisher-verified"));
  assert.ok(createView.history.observations >= 1 && createView.history.firstObservedAt);
  // Search offers the next steps through AppPort; it does not take them.
  assert.equal(createView.next.via, "appport");
  assert.equal(createView.next.available, true);
  assert.deepEqual(appportTarget(createView), { origin: app.origin, applicationId: "dev.example.invoicing", capability: "invoice.create", version: 1, digest: capabilityDigest(manifest, "invoice.create", 1) });
});

test("interop 5-11 / acceptance 14-20: the real AppPort client connects, compares, and only the application's authority allows the call", async () => {
  // 5/6. AppPort's client discovers the application and reads its contract.
  const target = appportTarget(createView);
  const client: AppPortClient = await AppPort.discover({ origin: target.origin, transports, headers: { authorization: WORKER } });
  const manifest = await client.load();
  assert.equal(manifest.application.id, target.applicationId);
  // 7. Search's record and the live contract agree.
  const cmp = compareContract(createView, manifest);
  assert.equal(cmp.status, "match", JSON.stringify(cmp));
  assert.equal(compareContract(getView, manifest).status, "match");
  app.calls.length = 0;

  // 9. A permitted principal without a delegated grant is refused by the application.
  await assert.rejects(client.call("invoice.create", { customerEmail: "a@example.com", amountCents: 1200, currency: "EUR" }), (e: any) => e.code === "FORBIDDEN" && e.details?.reason === "GRANT_REQUIRED");
  // A principal without the permission is refused even with a grant.
  const grant = app.authority.issueGrant({ worker: "billing-worker", actor: { type: "user", id: "owner-1" }, capabilities: ["invoice.create"] });
  const readerClient = await AppPort.discover({ origin: target.origin, transports, headers: { authorization: READER } });
  await assert.rejects(readerClient.call("invoice.create", { customerEmail: "a@example.com", amountCents: 1200, currency: "EUR" }, { invocation: { grantRef: grant.ref, actor: { type: "user", id: "owner-1" } } }), (e: any) => e.code === "FORBIDDEN");
  // 20. A Search API key is not a credential at the application, whatever it can do in Search.
  const withSearchKey = await AppPort.discover({ origin: target.origin, transports, headers: { authorization: `Bearer ${adminSecret}` } });
  await assert.rejects(withSearchKey.call("invoice.get", { id: "inv_1" }), (e: any) => e.code === "UNAUTHORIZED");
  assert.deepEqual(app.calls, [], "nothing ran");

  // 8. With the permission and a grant from the application's own authority, the call succeeds.
  const created = (await client.call("invoice.create", { customerEmail: "a@example.com", amountCents: 1200, currency: "EUR" }, { invocation: { grantRef: grant.ref, actor: { type: "user", id: "owner-1" } } })) as { id: string; status: string };
  assert.equal(created.status, "sent");
  assert.deepEqual(await readerClient.call("invoice.get", { id: created.id }), { id: created.id, status: "sent" });
  assert.deepEqual(app.calls, ["invoice.create", "invoice.get"]);
  // A revoked grant stops working: the authority is the application's, not Search's.
  app.authority.revokeGrant(grant.ref);
  await assert.rejects(client.call("invoice.create", { customerEmail: "b@example.com", amountCents: 5, currency: "EUR" }, { invocation: { grantRef: grant.ref, actor: { type: "user", id: "owner-1" } } }), (e: any) => e.code === "FORBIDDEN" && e.details?.reason === "GRANT_REVOKED");
});

test("interop 10-11 / acceptance 19-20: Search never invokes a discovered capability and has nothing that grants one", async () => {
  const before = app.calls.length;
  // Search's own AppPort binding does not route to discovered capabilities.
  const res = await fetch(`${http.url}/appport`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminSecret}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: "x1", capability: { name: "invoice.create", version: 1 }, input: { customerEmail: "a@example.com", amountCents: 1, currency: "EUR" } }),
  });
  const body = (await res.json()) as { ok: boolean; error?: { code: string } };
  assert.equal(body.ok, false);
  assert.equal(body.error?.code, "UNKNOWN_CAPABILITY");
  // No Search capability or route invokes, grants or proxies.
  const own = (await (await fetch(`${http.url}/appport/public`)).json()) as { capabilities: { name: string }[] };
  assert.ok(own.capabilities.every((c) => c.name.startsWith("search.")));
  assert.ok(!own.capabilities.some((c) => /invoke|grant|authori[sz]e|call|proxy/i.test(c.name)));
  // Reading a capability, even as an admin, never reaches the application's invocation endpoint.
  app.requests.length = 0;
  await admin.capability(createView.id);
  await admin.discover({ intent: "send invoice" });
  assert.deepEqual(app.requests, []);
  assert.equal(app.calls.length, before);
  // The REST surface has no route for executing a discovered capability.
  const r = await fetch(`${http.url}/v1/capabilities/${encodeURIComponent(createView.id)}/invoke`, { method: "POST", headers: { authorization: `Bearer ${adminSecret}` } });
  assert.equal(r.status, 404);
});

test("interop 12-14 / acceptance 21-23: a new release is reported as a difference, then reflected after re-ingestion with history kept", async () => {
  await app.publish("2");
  // Search's record still says release 1 until someone looks again; the comparison says what changed.
  const live = await (await AppPort.discover({ origin: app.origin, transports })).load();
  const changed = compareContract(createView, live);
  assert.equal(changed.status, "changed");
  assert.ok(changed.status === "changed" && changed.differences.some((d) => /inputSchema/.test(d)) && changed.differences.some((d) => /description/.test(d)), JSON.stringify(changed));
  const gone = compareContract(getView, live);
  assert.equal(gone.status, "missing");
  assert.equal((await reader.capability(createView.id)).description, createView.description, "nothing was overwritten by the comparison");

  await ingest(admin, { seeds: [{ kind: "origin", url: app.origin }] });
  // 12. The new contract is current.
  const now = await until(async () => {
    const v = await reader.capability(createView.id);
    return v.contract.inputs.some((f) => f.name === "dueDate") ? v : undefined;
  }, "updated contract");
  assert.equal(compareContract(now, live).status, "match");
  assert.match(now.description!, /due date/);
  const ids = await until(async () => {
    const f = await found(reader, "invoice");
    return f["invoice.void"] && !f["invoice.get"] ? f : undefined;
  }, "void added and get retired in the index");
  assert.equal(ids["invoice.create"], createView.id, "the same capability, updated in place");

  // 14. The removed capability is retired: not current, not offered, but not deleted.
  const retired = await reader.capability(getView.id);
  assert.equal(retired.status, "retired");
  assert.equal(retired.next.available, false);
  assert.ok(retired.history.events.some((e) => e.to === "retired" && /^appport: no longer in the application's published capabilities/.test(e.reason ?? "")), JSON.stringify(retired.history.events));
  const discovered = await reader.discover({ intent: "read an invoice by id" });
  assert.ok(!discovered.results.some((r) => r.id === getView.id));

  // 13. The earlier contract is still readable as of when it was observed.
  const then = await reader.capability(createView.id, { asOf: ingestedAt });
  assert.ok(!then.contract.inputs.some((f) => f.name === "dueDate"));
  assert.equal(then.description, createView.description);
  assert.ok(now.history.observations > then.history.observations);

  // The capability that came back in a later release would be reactivated by the same rule.
  await app.publish("1");
  await ingest(admin, { seeds: [{ kind: "origin", url: app.origin }] });
  const back = await until(async () => {
    const v = await reader.capability(getView.id);
    return v.status === "active" ? v : undefined;
  }, "reactivation");
  assert.ok(back.history.events.some((e) => e.to === "active"));
  assert.equal((await reader.capability(ids["invoice.void"]!)).status, "retired");
});

test("security: an unreachable application stays discoverable with an accurate availability, and reachability is not correctness", async () => {
  const known = await found(reader, "invoice");
  await app.close();
  const run = await ingest(admin, { seeds: [{ kind: "origin", url: app.origin }] });
  assert.equal(run.run.status, "completed");
  const v = await reader.capability(known["invoice.create"]!);
  assert.equal(v.status, "active", "a failed check does not retire what the application published");
  const svc = await reader.get(v.providers[0]!.id);
  // The failed retrieval is recorded on the application's service, as observed, with its category.
  const observed = (svc as { evidence: { observed: { predicate: string; value: { ok: boolean; category?: string }; observedAt: string }[] } }).evidence.observed;
  const latest = observed.filter((o) => o.predicate === "retrieval").sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0]!;
  assert.deepEqual([latest.value.ok, latest.value.category], [false, "connect-failure"]);
  // A reachable endpoint was never evidence that a capability works: no check says it was run.
  assert.ok(!v.evidence.checks.some((c) => /invoc|execut|works/i.test(c.dimension)));
  assert.ok(v.evidence.notChecked.includes("that the capability does what its description says"));
  assert.ok(v.evidence.notChecked.includes("whether you are authorized to invoke it"));
  app = await startInvoicingApp({ port: app.port, release: "1" });
});

test("interop 15 / acceptance 24: a privately ingested application never reaches other keys", async () => {
  await ingest(acme, { seeds: [{ kind: "origin", url: privateApp.origin }], visibility: "org:acme" });
  const mine = await until(async () => {
    const o = await acme.discover({ intent: "zebra ledger", limit: 50 });
    return o.results.length ? o : undefined;
  }, "private application in the org scope");
  const privateIds = new Set<string>();
  for (const r of mine.results) privateIds.add(r.id);
  const privCaps = await acme.discover({ intent: "invoice", types: ["capability"], limit: 50 });
  const privateCreate = privCaps.results.find((r) => r.capability?.name === "invoice.create" && r.id !== createView.id);
  assert.ok(privateCreate, "the org sees its own copy");
  privateIds.add(privateCreate.id);

  const pub = await reader.discover({ intent: "zebra ledger", limit: 50 });
  assert.equal(pub.total, 0);
  assert.deepEqual(pub.results, []);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await reader.discover({ intent: "invoice", limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(...page.results.map((x) => x.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(!seen.some((id) => privateIds.has(id)));
  await assert.rejects(reader.capability(privateCreate.id), (e: unknown) => e instanceof SearchApiError && e.status === 404);
  await assert.rejects(reader.related(privateCreate.id), (e: unknown) => e instanceof SearchApiError && e.status === 404);
  const rel = await reader.related(createView.providers[0]!.id, { limit: 50 });
  assert.ok(!rel.related.some((r) => privateIds.has(r.resource.id)));
});

test("acceptance 4-6, 9: other protocols keep provider and capability apart, and nothing is invented", async () => {
  await ingest(admin, {
    seeds: [
      { kind: "document", url: `http://127.0.0.1:${D}/openapi.json`, adapter: "openapi" },
      { kind: "origin", url: `http://127.0.0.1:${D}` },
    ],
  });
  const ops = await until(async () => {
    const o = await reader.discover({ intent: "ledger export", types: ["capability"], limit: 20 });
    return o.results.length >= 2 ? o : undefined;
  }, "OpenAPI operations");
  const exp = await reader.capability(ops.results.find((r) => /export/i.test(r.title) && /start/i.test(r.title + (r.description ?? "")))!.id);
  assert.ok(exp.protocols.includes("openapi"));
  assert.equal(exp.providers[0]!.type, "api");
  assert.notEqual(exp.providers[0]!.id, exp.id);
  assert.ok(exp.contract.accepts.includes("application/json") && exp.contract.returns.includes("text/csv"), JSON.stringify(exp.contract));
  assert.equal((exp.requirements.authentication as { value: unknown }).value, true);
  assert.equal(exp.contract.outputSchema === null || typeof exp.contract.outputSchema === "object", true);
  assert.equal(exp.next.via, "openapi");
  // Search describes the native path; it never takes it.
  assert.equal(exp.next.path, "native");
  assert.equal(exp.next.searchConnects, false, "Search offers no OpenAPI invocation path");

  const skills = await until(async () => {
    const o = await reader.discover({ intent: "reconcile bank statement", types: ["capability"], limit: 20 });
    return o.results.length ? o : undefined;
  }, "A2A skills");
  const skill = await reader.capability(skills.results[0]!.id);
  assert.deepEqual(skill.protocols, ["a2a"]);
  assert.equal(skill.providers[0]!.type, "agent");
  // 9. The card states no schemas or authentication for the skill: none are invented.
  assert.equal(skill.contract.inputSchema, null);
  assert.equal(skill.contract.outputSchema, null);
  assert.equal((skill.requirements.authentication as { value: unknown }).value, null);
  assert.equal(skill.requirements.permissions, undefined);
  assert.equal(skill.requirements.effect, undefined);
  const agentId = skill.providers[0]!.id;
  const both = await reader.discover({ intent: "bookkeeping", limit: 20 });
  assert.ok(both.results.some((r) => r.id === agentId) && both.results.some((r) => r.id !== agentId && r.type === "capability"));
});

test("acceptance 26: discovery and inspection use no model", () => {
  assert.ok(!Object.keys(loadConfig({}, { dataDir: dir })).some((k) => /model|llm|embedding|openai|anthropic/i.test(k)));
});

test("acceptance 27: the onboarding walkthrough runs against the real packages and prints each step", async () => {
  const script = fileURLToPath(new URL("../../../../examples/appport-adoption/walkthrough.mjs", import.meta.url));
  const out = await new Promise<string>((resolve, reject) => execFile(process.execPath, [script], { timeout: 60_000 }, (e, stdout, stderr) => (e ? reject(new Error(`${e.message}\n${stderr}`)) : resolve(stdout))));
  assert.match(out, /requests \((\d+) GET\), 0 with credentials, 0 capability calls/);
  const [, total, gets] = /: (\d+) requests \((\d+) GET\)/.exec(out)!;
  assert.equal(total, gets);
  assert.match(out, /discover\("Create and send an invoice"\) -> invoice\.create/);
  assert.match(out, /Search's record vs live contract: match/);
  assert.match(out, /refused without a grant: FORBIDDEN GRANT_REQUIRED/);
  assert.match(out, /invoice\.create -> \{"id":"inv_1","status":"sent"\}/);
  assert.match(out, /capability calls received: \["invoice\.create"\]/);
});

test("the CLI ingests a local AppPort application with the development setting, and refuses it without", async () => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const data = mkdtempSync(join(tmpdir(), "appport-search-cli-"));
  const exec = (args: string[], env: Record<string, string> = {}) =>
    new Promise<string>((resolve, reject) => execFile(process.execPath, [cli, ...args, "--data-dir", data], { timeout: 60_000, env: { PATH: process.env["PATH"] ?? "", ...env } }, (e, stdout, stderr) => (e ? reject(new Error(`${e.message}\n${stderr}`)) : resolve(stdout))));
  try {
    await exec(["init", "--no-key"]);
    const allowed = await exec(["ingest", app.origin, "--wait", "20"], { APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(app.port) });
    assert.match(allowed, /"pending":0,"succeeded":1/);
    const refused = await exec(["ingest", app.origin, "--wait", "20"]);
    assert.match(refused, /"pending":0,"succeeded":0/);
    assert.match(refused, /blocked-port/);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
