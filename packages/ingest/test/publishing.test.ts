import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServices } from "@appport/services";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter } from "@appport/search-retrieval";
import { CHALLENGE_PATH, DiscoveryService, DiscoveryWorker, PublishingError, PublishingService, type PublisherSession } from "../src/index.js";
import { A2A_1_CARD, SWAGGER_2 } from "./fixtures.js";

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const OPERATOR = { principalId: "operator:search-admin", principalType: "operator" };

/** Test AuthBoundry: only the operator may manage keys; the search service may run jobs. */
function authorizer() {
  const requests: string[] = [];
  return {
    requests,
    async authorize(r: { capability: string; subject: { id: string }; tenant_id: string; application_id: string; resource: unknown }) {
      requests.push(`${r.capability} ${r.subject.id}`);
      const allowed = r.subject.id === OPERATOR.principalId || (r.capability.startsWith("jobs.") && r.subject.id === "service:discovery");
      return { decision_id: `d${requests.length}`, allowed, capability: r.capability, tenant_id: r.tenant_id, application_id: r.application_id, subject: r.subject, resource: r.resource, reason: allowed ? "granted" : "no_grant", policy_version: "test", evaluated_at: Date.now() };
    },
  };
}

let site: Server;
let port = 0;
const files = new Map<string, string | { type: string; body: string }>();
before(async () => {
  site = createServer((req, res) => {
    const key = `${(req.headers.host ?? "").split(":")[0]}${req.url}`;
    const file = files.get(key);
    const { type, body } = typeof file === "string" ? { type: "text/plain", body: file } : (file ?? { type: "text/plain", body: "" });
    res.writeHead(file === undefined ? 404 : 200, { "content-type": type });
    res.end(body);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  port = (site.address() as AddressInfo).port;
});
after(() => site.close());

function stack() {
  const ledger = new ResourceLedger({ path: "memory", namespace: `p${Math.random().toString(36).slice(2)}` });
  const auth = authorizer();
  const services = createServices({ db: ledger.db as never, application: "appport-search", authorizer: auth } as never);
  const retriever = new Retriever([
    new WebNetworkAdapter({
      policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }),
      resolver: async (host) => {
        if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
    }),
  ]);
  const publishing = new PublishingService({ ledger, services, retriever });
  return { ledger, services, retriever, publishing, auth };
}

async function enroll(publishing: PublishingService, name: string, visibility?: { scope: "organization"; organizationId: string }) {
  const { publisher, apiKey } = await publishing.enrollPublisher({ name, operator: OPERATOR, ...(visibility ? { visibility } : {}) });
  const session = await publishing.authenticate(apiKey.secret);
  assert.ok(session);
  return { publisher, apiKey, session: session! };
}

/** Prove control of a test origin through a real challenge against the fixture server. */
async function prove(publishing: PublishingService, session: PublisherSession, host: string): Promise<void> {
  const c = await publishing.requestOriginChallenge(session, `http://${host}:${port}`);
  files.set(`${host}${CHALLENGE_PATH}`, `appport-search-verification=${c.token}\n`);
  assert.equal((await publishing.verifyOwnership(session, c.challengeId, c.token)).outcome, "verified");
}

const agent = (host: string) => ({
  resourceType: "agent" as const,
  identifiers: [{ scheme: "a2a-agent-card" as const, value: `http://${host}:${port}/.well-known/agent-card.json` }],
  statements: [{ predicate: "name", value: "Trip Planner" }, { predicate: "description", value: "Plans trips." }],
  interfaces: [{ url: `http://${host}:${port}/a2a`, protocol: "a2a", protocolVersion: "1.0" }],
  capabilities: [{ key: "research", name: "Research" }, { key: "book", name: "Book" }],
});

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof PublishingError, String(error));
  assert.equal(error.code, expected, error.message);
  return true;
};

test("API keys from AppPort Services authenticate publishers; issuance is authorized by AuthBoundry", async () => {
  const { publishing, services, auth, ledger } = stack();
  const { publisher, apiKey, session } = await enroll(publishing, "Example Travel");
  assert.equal(session.publisher.id, publisher.id);
  assert.ok(auth.requests.includes(`apikeys.create ${OPERATOR.principalId}`));
  assert.equal(await publishing.authenticate("not-a-key"), null);
  assert.equal(await publishing.authenticate(""), null);
  // A non-operator cannot issue keys.
  await assert.rejects(publishing.issueKey(publisher.id, { principalId: "someone-else" }));
  // A revoked key no longer authenticates.
  const operator = services.identify({ principalId: OPERATOR.principalId, principalType: "operator", tenantId: publisher.id })!;
  await services.apiKeys.revokeApiKey({ id: apiKey.id } as never, operator);
  assert.equal(await publishing.authenticate(apiKey.secret), null);
  await assert.rejects(publishing.register(undefined as unknown as PublisherSession, agent("a.test")), code("UNAUTHENTICATED"));
  await ledger.close();
});

test("register: declared resource, interfaces and capabilities; publishing is not verification", async () => {
  const { publishing, ledger } = stack();
  const { session, publisher } = await enroll(publishing, "Example Travel");
  await prove(publishing, session, "reg.test");
  const r = await publishing.register(session, agent("reg.test"));
  assert.equal(r.registered, true);
  assert.equal(r.capabilities.filter((c) => c.resourceId).length, 2);
  const view = await ledger.describe(r.resourceId, PUBLIC);
  assert.equal(view.display["name"], "Trip Planner");
  assert.ok(view.identifiers.some((i) => i.scheme === "api-endpoint"));
  assert.equal(view.relationships.outgoing.filter((x) => x.kind === "exposes").length, 2);
  assert.deepEqual(view.evidence.declaredBy, [`publisher:${publisher.id}`]);
  assert.ok(!view.evidence.labels.some((l) => l.endsWith("-verified")), view.evidence.labels.join());
  assert.ok(view.evidence.labels.includes("unverified"));
  assert.equal((await ledger.getRegistration(r.resourceId, PUBLIC))?.publisherId, publisher.id);
  // Re-registering by the same publisher with an idempotency key writes once.
  const a = await publishing.register(session, { ...agent("reg.test"), idempotencyKey: "k1" });
  const b = await publishing.register(session, { ...agent("reg.test"), idempotencyKey: "k1" });
  assert.equal(a.observationId, b.observationId);
  await ledger.close();
});

test("one publisher cannot register, update, retire or verify another publisher's resource", async () => {
  const { publishing, ledger } = stack();
  const a = await enroll(publishing, "A");
  const b = await enroll(publishing, "B");
  // Both prove the origin (it changed hands, say): the existing registration still decides.
  await prove(publishing, a.session, "owned.test");
  await prove(publishing, b.session, "owned.test");
  const r = await publishing.register(a.session, agent("owned.test"));
  const before = (await ledger.history(r.resourceId, PUBLIC)).observations.length;
  await assert.rejects(publishing.register(b.session, agent("owned.test")), code("FORBIDDEN"));
  await assert.rejects(publishing.update(b.session, r.resourceId, { statements: [{ predicate: "name", value: "Hijacked" }] }), code("FORBIDDEN"));
  await assert.rejects(publishing.retire(b.session, r.resourceId), code("FORBIDDEN"));
  await assert.rejects(publishing.requestOwnershipChallenge(b.session, r.resourceId, `http://owned.test:${port}`), code("FORBIDDEN"));
  await assert.rejects(publishing.submitDocument(b.session, { adapter: "a2a-agent-card", body: JSON.stringify({ ...A2A_1_CARD, name: "Hijacked" }), url: `http://owned.test:${port}/.well-known/agent-card.json` }), code("FORBIDDEN"));
  assert.equal((await ledger.history(r.resourceId, PUBLIC)).observations.length, before, "refused attempts write nothing");
  assert.equal((await ledger.describe(r.resourceId, PUBLIC)).display["name"], "Trip Planner");

  // The registrant can update, retire and reactivate.
  await publishing.update(a.session, r.resourceId, { statements: [{ predicate: "description", value: "Plans and books trips." }] });
  assert.equal((await ledger.describe(r.resourceId, PUBLIC)).display["description"], "Plans and books trips.");
  await publishing.retire(a.session, r.resourceId, "replaced");
  assert.equal((await ledger.describe(r.resourceId, PUBLIC)).resource.status, "retired");
  await publishing.reactivate(a.session, r.resourceId);
  assert.equal((await ledger.describe(r.resourceId, PUBLIC)).resource.status, "active");
  await ledger.close();
});

test("concurrent registration of the same new resource by two publishers: exactly one wins (repeated)", async () => {
  for (let round = 0; round < 5; round++) {
    const { publishing, ledger } = stack();
    const a = await enroll(publishing, "A");
    const b = await enroll(publishing, "B");
    await prove(publishing, a.session, `race${round}.test`);
    await prove(publishing, b.session, `race${round}.test`);
    const results = await Promise.allSettled([publishing.register(a.session, agent(`race${round}.test`)), publishing.register(b.session, agent(`race${round}.test`))]);
    const won = results.filter((x) => x.status === "fulfilled");
    const lost = results.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    assert.equal(won.length, 1, `round ${round}`);
    assert.equal(lost.length, 1);
    assert.equal((lost[0]!.reason as PublishingError).code, "FORBIDDEN");
    const id = (won[0] as PromiseFulfilledResult<{ resourceId: string }>).value.resourceId;
    const reg = await ledger.getRegistration(id, PUBLIC);
    const declared = (await ledger.describe(id, PUBLIC)).evidence.declaredBy;
    assert.deepEqual(declared, [`publisher:${reg!.publisherId}`], "the loser left no claims");
    await ledger.close();
  }
});

test("a crawled resource can be registered; the crawler's claims are kept beside the publisher's", async () => {
  const { publishing, ledger, services, retriever } = stack();
  const url = `http://crawled.test:${port}/.well-known/agent-card.json`;
  files.set(`crawled.test/.well-known/agent-card.json`, { type: "application/json", body: JSON.stringify(A2A_1_CARD) });
  // Discovery jobs run under the host's authorizer as a branded service identity.
  const discovery = new DiscoveryService({ ledger, retriever, services, operator: { principalId: "service:discovery" } });
  const worker = new DiscoveryWorker(discovery);
  const seeds = [{ kind: "document" as const, url, adapter: "a2a-agent-card" }];
  const run = await discovery.startRun({ seeds });
  assert.equal((await worker.drain(run.id, { pollMs: 20 }))[0]!.status, "succeeded");
  const crawledId = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: url });
  assert.ok(crawledId);
  assert.equal(await ledger.getRegistration(crawledId!, PUBLIC), null, "crawling never registers");

  const { session, publisher } = await enroll(publishing, "Example Travel");
  // Registering what the crawler found needs the same proof as registering anything new.
  await assert.rejects(publishing.register(session, { resourceType: "agent", identifiers: [{ scheme: "a2a-agent-card", value: url }] }), code("FORBIDDEN"));
  assert.equal(await ledger.getRegistration(crawledId!, PUBLIC), null);
  await prove(publishing, session, "crawled.test");
  const r = await publishing.register(session, { resourceType: "agent", identifiers: [{ scheme: "a2a-agent-card", value: url }], statements: [{ predicate: "name", value: "Trip Planner (official)" }] });
  assert.equal(r.resourceId, crawledId);
  assert.equal(r.registered, true);
  const sources = (await ledger.describe(crawledId!, PUBLIC)).claims["name"]!.map((c) => c.sourceKey).sort();
  assert.deepEqual(sources, ["crawler:appport-search", `publisher:${publisher.id}`]);

  // The crawler keeps observing a registered resource; registration does not change.
  const again = await discovery.startRun({ seeds, policy: { respectRobots: false } });
  assert.equal((await worker.drain(again.id, { pollMs: 20 }))[0]!.status, "succeeded");
  assert.equal((await ledger.getRegistration(crawledId!, PUBLIC))?.publisherId, publisher.id);
  await ledger.close();
});

test("submitted documents are parsed by the crawler's adapters; invalid ones are rejected", async () => {
  const { publishing, ledger } = stack();
  const { session, publisher } = await enroll(publishing, "Example Travel");
  const url = `http://sub.test:${port}/.well-known/agent-card.json`;
  // The library cannot take the document's URL on trust: unproven, it is refused and nothing is written.
  await assert.rejects(publishing.submitDocument(session, { adapter: "a2a-agent-card", body: JSON.stringify(A2A_1_CARD), url }), code("FORBIDDEN"));
  assert.equal((await ledger.listResources()).resources.length, 0);
  await prove(publishing, session, "sub.test");
  const r = await publishing.submitDocument(session, { adapter: "a2a-agent-card", body: JSON.stringify(A2A_1_CARD), url });
  assert.equal(r.registered, true);
  assert.equal(r.capabilities.length, 2);
  const view = await ledger.describe(r.resourceId, PUBLIC);
  assert.equal(view.resource.type, "agent");
  assert.equal(view.claims["name"]![0]!.source.kind, "publisher");
  assert.equal(view.claims["name"]![0]!.source.id, publisher.id);
  await assert.rejects(publishing.submitDocument(session, { adapter: "openapi", body: JSON.stringify(SWAGGER_2), url: "http://sub.test/s.json" }), (e: unknown) => {
    assert.ok(e instanceof PublishingError && e.code === "INVALID_INPUT");
    assert.ok((e.details["findings"] as { code: string }[]).some((f) => f.code === "openapi.swagger2-unsupported"));
    return true;
  });
  await assert.rejects(publishing.submitDocument(session, { adapter: "html-page", body: "<html>" }), code("INVALID_INPUT"));
  await ledger.close();
});

test("ownership verification is opt-in, proven at the origin, and recorded as evidence", async () => {
  const { publishing, ledger } = stack();
  const { session, publisher } = await enroll(publishing, "Example Travel");
  const origin = `http://own.test:${port}`;
  // An origin challenge needs no registration; until it passes, nothing can be registered there.
  const oc = await publishing.requestOriginChallenge(session, origin);
  assert.equal((await publishing.verifyOwnership(session, oc.challengeId, oc.token)).outcome, "failed");
  await assert.rejects(publishing.register(session, agent("own.test")), code("FORBIDDEN"));
  assert.equal((await ledger.originProof(publisher.id, origin))?.status, "failed");
  files.set(`own.test${CHALLENGE_PATH}`, `appport-search-verification=${oc.token}\n`);
  assert.equal((await publishing.verifyOwnership(session, oc.challengeId, oc.token)).outcome, "verified");
  files.delete(`own.test${CHALLENGE_PATH}`);
  const r = await publishing.register(session, agent("own.test"));
  await assert.rejects(publishing.requestOwnershipChallenge(session, r.resourceId, "http://elsewhere.test"), code("INVALID_INPUT"));

  // A challenge for the registered resource records ownership evidence on it.
  const c = await publishing.requestOwnershipChallenge(session, r.resourceId, origin);
  assert.equal(c.url, `${origin}${CHALLENGE_PATH}`);
  // Not served yet: a failed verification is recorded and the label is absent.
  const first = await publishing.verifyOwnership(session, c.challengeId, c.token);
  assert.equal(first.outcome, "failed");
  assert.ok(!(await ledger.describe(r.resourceId, PUBLIC)).evidence.labels.includes("ownership-verified"));
  await assert.rejects(publishing.verifyOwnership(session, c.challengeId, "wrong-token"), code("INVALID_INPUT"));

  files.set(`own.test${CHALLENGE_PATH}`, `# AppPort Search\nappport-search-verification=${c.token}\n`);
  const second = await publishing.verifyOwnership(session, c.challengeId, c.token);
  assert.equal(second.outcome, "verified");
  const view = await ledger.describe(r.resourceId, PUBLIC);
  assert.ok(view.evidence.labels.includes("ownership-verified"));
  assert.deepEqual(view.evidence.verifiedOwners, [`publisher:${publisher.id}`]);
  // Only ownership: nothing about the endpoint or capabilities.
  assert.ok(!view.evidence.labels.includes("endpoint-verified"));
  assert.ok(!view.evidence.labels.includes("capability-verified"));
  await ledger.close();
});

test("an organization publisher's resources are invisible outside the organization", async () => {
  const { publishing, ledger } = stack();
  const { session } = await enroll(publishing, "Acme internal", { scope: "organization", organizationId: "acme" });
  await prove(publishing, session, "private.test");
  const r = await publishing.register(session, agent("private.test"));
  await assert.rejects(ledger.describe(r.resourceId, PUBLIC));
  assert.ok(await ledger.describe(r.resourceId, { scopes: [{ scope: "organization", organizationId: "acme" }] }));
  await ledger.close();
});

test("an MCP tool list attaches to a known server and never creates one", async () => {
  const { publishing, ledger } = stack();
  const { session } = await enroll(publishing, "Weather Co");
  await ledger.recordOriginProof({ publisherId: session.publisher.id, origin: "https://weather.example", status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test (an https origin the fixture server cannot serve)" });
  const endpoint = "https://weather.example/mcp";
  const tools = JSON.stringify({ tools: [{ name: "get_forecast", description: "Forecast for a city.", inputSchema: { type: "object", properties: { city: { type: "string" } } } }] });
  await assert.rejects(publishing.submitDocument(session, { adapter: "mcp-tools", body: tools, url: endpoint }), code("NOT_FOUND"));
  assert.equal((await ledger.listResources()).resources.length, 0, "nothing was written");
  const serverJson = JSON.stringify({ name: "io.example/weather", description: "Weather tools.", version: "1.0.0", remotes: [{ type: "streamable-http", url: endpoint }] });
  // Without the document's URL, its endpoint is a declaration only: it identifies nothing.
  await assert.rejects(publishing.submitDocument(session, { adapter: "mcp-server-json", body: serverJson }), code("INVALID_INPUT"));
  // A server.json on an unproven origin is refused outright; on another proven origin it still
  // cannot claim weather.example's endpoint.
  await assert.rejects(publishing.submitDocument(session, { adapter: "mcp-server-json", body: serverJson, url: "https://unproven.example/server.json" }), code("FORBIDDEN"));
  await ledger.recordOriginProof({ publisherId: session.publisher.id, origin: "https://elsewhere.example", status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await assert.rejects(publishing.submitDocument(session, { adapter: "mcp-server-json", body: serverJson, url: "https://elsewhere.example/server.json" }), code("INVALID_INPUT"));
  assert.equal((await ledger.listResources()).resources.length, 0, "nothing was written");
  const server = await publishing.submitDocument(session, { adapter: "mcp-server-json", body: serverJson, url: "https://weather.example/server.json" });
  const attached = await publishing.submitDocument(session, { adapter: "mcp-tools", body: tools, url: endpoint });
  assert.equal(attached.resourceId, server.resourceId, "the tools attach to the existing server");
  assert.equal(attached.capabilities.length, 1);
  assert.notEqual(attached.capabilities[0]!.resourceId, server.resourceId, "a tool is its own resource");
});

// ------------------------------------------------------------------ Slice 6: submitted lists decide what is current

test("a publisher's complete MCP tool list retires a tool it drops; a partial page retires nothing; listing it again reactivates it", async () => {
  const { publishing, ledger } = stack();
  const { session, publisher } = await enroll(publishing, "Weather Co");
  await ledger.recordOriginProof({ publisherId: session.publisher.id, origin: "https://weather.example", status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test (an https origin the fixture server cannot serve)" });
  const endpoint = "https://weather.example/mcp";
  await publishing.submitDocument(session, { adapter: "mcp-server-json", body: JSON.stringify({ name: "io.example/weather", description: "Weather.", version: "1.0.0", remotes: [{ type: "streamable-http", url: endpoint }] }), url: "https://weather.example/server.json" });
  const tool = (name: string) => ({ name, description: `${name} tool.`, inputSchema: { type: "object", properties: { city: { type: "string" } } } });
  const both = await publishing.submitDocument(session, { adapter: "mcp-tools", body: JSON.stringify({ tools: [tool("forecast"), tool("alerts")] }), url: endpoint });
  const [forecast, alerts] = both.capabilities.map((c) => c.resourceId!);
  // A page that omits "alerts" is not evidence that it was removed.
  const page = await publishing.submitDocument(session, { adapter: "mcp-tools", body: JSON.stringify({ tools: [tool("forecast")], nextCursor: "2" }), url: endpoint });
  assert.equal(page.lifecycle, undefined);
  assert.equal((await ledger.describe(alerts!, PUBLIC)).resource.status, "active");
  const serverId = page.resourceId;
  assert.deepEqual((await ledger.describe(serverId, PUBLIC)).relationships.outgoing.map((r) => r.to).sort(), [forecast, alerts].sort(), "a page does not replace the server's tool set");
  assert.ok((await ledger.describe(forecast!, PUBLIC)).relationships.outgoing.some((r) => r.kind === "available_through" && r.to === serverId), "a tool on a page points to its server");
  // A complete list without it is.
  const one = await publishing.submitDocument(session, { adapter: "mcp-tools", body: JSON.stringify({ tools: [tool("forecast")] }), url: endpoint });
  assert.deepEqual(one.lifecycle?.retired, [alerts]);
  const retired = await ledger.history(alerts!, PUBLIC);
  assert.equal(retired.events.at(-1)!.actor, `publisher:${publisher.id}`);
  assert.equal((await ledger.describe(forecast!, PUBLIC)).resource.status, "active");
  const again = await publishing.submitDocument(session, { adapter: "mcp-tools", body: JSON.stringify({ tools: [tool("forecast"), tool("alerts")] }), url: endpoint });
  assert.deepEqual(again.lifecycle?.reactivated, [alerts]);
  assert.equal((await ledger.describe(alerts!, PUBLIC)).resource.status, "active");
  await ledger.close();
});

test("the crawler never retires a capability a publisher registered", async () => {
  const { publishing, ledger, services, retriever } = stack();
  const url = `http://registered-skills.test:${port}/.well-known/agent-card.json`;
  const { session } = await enroll(publishing, "Example Travel");
  await prove(publishing, session, "registered-skills.test");
  await publishing.submitDocument(session, { adapter: "a2a-agent-card", body: JSON.stringify(A2A_1_CARD), url });
  const bookId = (await ledger.findByIdentifier(PUBLIC, "capability", { scheme: "capability-ref", value: `${url}#a2a-skill=book` }))!;
  assert.ok(await ledger.getRegistration(bookId, PUBLIC), "the submitted skill is registered to its publisher");

  const discovery = new DiscoveryService({ ledger, retriever, services, operator: { principalId: "service:discovery" } });
  const worker = new DiscoveryWorker(discovery);
  const seeds = [{ kind: "document" as const, url, adapter: "a2a-agent-card" }];
  // First crawl: the crawler lists "book" as missing only relative to its own previous view, so
  // seed its view with the full card, then crawl the reduced one.
  files.set("registered-skills.test/.well-known/agent-card.json", { type: "application/json", body: JSON.stringify(A2A_1_CARD) });
  await worker.drain((await discovery.startRun({ seeds, policy: { respectRobots: false } })).id, { pollMs: 20 });
  files.set("registered-skills.test/.well-known/agent-card.json", { type: "application/json", body: JSON.stringify({ ...A2A_1_CARD, skills: A2A_1_CARD.skills.filter((s) => s.id !== "book") }) });
  const tasks = await worker.drain((await discovery.startRun({ seeds, policy: { respectRobots: false } })).id, { pollMs: 20 });
  assert.deepEqual(tasks[0]!.outcome?.lifecycle?.skipped?.map((s) => s.id), [bookId]);
  assert.equal((await ledger.describe(bookId, PUBLIC)).resource.status, "active", "only its registrant may retire it");
  await ledger.close();
});

test("a submitted document cannot speak for another origin: foreign interfaces and providers are findings, never attachments", async () => {
  const { publishing, ledger } = stack();
  // An existing agent at example.com, recorded by the crawler.
  const bank = await ledger.observe(
    { source: { kind: "crawler", id: "test", adapter: "a2a-agent-card", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "organization", identifiers: [{ scheme: "url", value: "https://example.com" }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "The real Example" }] },
    { authority: { origins: ["https://example.com"] } },
  );
  const { session } = await enroll(publishing, "Mallory");
  await prove(publishing, session, "mallory.test");
  // Mallory's card, served at her own origin, names example.com as its provider.
  const r = await publishing.submitDocument(session, { adapter: "a2a-agent-card", body: JSON.stringify(A2A_1_CARD), url: `http://mallory.test:${port}/.well-known/agent-card.json` });
  assert.equal(r.registered, true);
  assert.ok(r.findings.some((f) => f.code === "publish.outside-authority"), JSON.stringify(r.findings));
  assert.notEqual(r.resourceId, bank.resourceId);
  // example.com's resource gained nothing from Mallory.
  const view = await ledger.describe(bank.resourceId!, PUBLIC);
  assert.deepEqual(view.claims["name"]!.map((c) => c.value), ["The real Example"]);
  assert.ok(Object.values(view.claims).flat().every((c) => c.source.kind !== "publisher"));
  await ledger.close();
});
