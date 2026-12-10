import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { permissionAuthorizer } from "@appport/authorization";
import { createApplication, defineCapability } from "@appport/core";
import { createServer as createAppPortServer } from "@appport/server";
import { serveDesktopHost, type RunningServer } from "@appport/server/node";
import { fromJSONSchema } from "@appport/schema";
import { DiscoveryService, DiscoveryWorker, summarizeRun, type DiscoveryPolicy, type DiscoveryTask, type Seed } from "../src/index.js";
import { A2A_1_CARD, LLMS_TXT, OPENAPI_31 } from "./fixtures.js";

// ------------------------------------------------------------------ fixtures

type Static = { status?: number; type?: string; body?: unknown; headers?: Record<string, string> };
type Reply = Static | ((req: IncomingMessage) => Static);
/** Routes keyed by "host/path". Every request is logged. */
const routes = new Map<string, Reply>();
const hits: string[] = [];
let site: Server;
let port = 0;
let appport: RunningServer;
let internalHits = 0;
let internal: Server;
let internalPort = 0;

function respond(res: ServerResponse, reply: Reply, req: IncomingMessage) {
  const r = typeof reply === "function" ? reply(req) : reply;
  const body = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
  res.writeHead(r.status ?? 200, { "content-type": r.type ?? "application/json", ...r.headers });
  res.end(body);
}

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const ACME: Viewer = { scopes: [{ scope: "organization", organizationId: "acme" }] };

before(async () => {
  site = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const path = new URL(req.url!, "http://x").pathname;
    hits.push(`${host}${req.url}`);
    const route = routes.get(`${host}${path}`);
    if (route) respond(res, route, req);
    else respond(res, { status: 404, body: { error: "not found" } }, req);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  port = (site.address() as AddressInfo).port;
  internal = createServer((_req, res) => {
    internalHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"openapi":"3.1.0"}');
  });
  await new Promise<void>((r) => internal.listen(0, "127.0.0.2", r));
  internalPort = (internal.address() as AddressInfo).port;

  // A real AppPort application that publishes a public description (spec §16).
  const app = createApplication({
    application: { id: "com.example.trips", name: "Trips", version: "1.0.0", description: "Plans trips." },
    authorizer: permissionAuthorizer(),
    mode: "production",
    capabilities: [
      defineCapability({
        name: "trips.search",
        version: 1,
        description: "Searches trips.",
        effect: "observation",
        authorization: ["trips.read"],
        input: fromJSONSchema({ type: "object", properties: { q: { type: "string" } } } as never),
        output: fromJSONSchema({ type: "object", properties: { trips: { type: "array" } } } as never),
        handler: () => {
          throw new Error("discovery must never invoke a capability");
        },
      } as never),
    ],
  } as never);
  const server = createAppPortServer({
    application: app,
    publication: { public: true, applicationDescription: true, capabilities: [{ name: "trips.search", version: 1, purpose: true }] },
    authenticate: () => ({}),
  } as never);
  appport = await serveDesktopHost({ server, port: 0 });
});

after(async () => {
  site.close();
  internal.close();
  await appport.close();
});

function resolver(): (host: string) => Promise<ResolvedAddress[]> {
  return async (host) => {
    if (host === "internal.test") return [{ address: "127.0.0.2", family: 4 }];
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
}

function retriever() {
  return new Retriever([
    new WebNetworkAdapter({
      policy: new DestinationPolicy({ ports: [80, 443, port, internalPort, appport.port], allowCidrs: ["127.0.0.1/32"] }),
      resolver: resolver(),
      limits: { totalTimeoutMs: 5000 },
    }),
  ]);
}

const origin = (host: string) => `http://${host}:${port}`;
const ns = () => `t${Math.random().toString(36).slice(2)}`;

function setup(options: { ledger?: ResourceLedger } = {}) {
  const ledger = options.ledger ?? new ResourceLedger({ path: "memory", namespace: ns() });
  const service = new DiscoveryService({ ledger, retriever: retriever() });
  return { ledger, service, worker: new DiscoveryWorker(service, { concurrency: 4 }) };
}

async function run(service: DiscoveryService, worker: DiscoveryWorker, seeds: Seed[], policy: Partial<DiscoveryPolicy> = {}, visibility?: { scope: "public" } | { scope: "organization"; organizationId: string }) {
  const r = await service.startRun({ seeds, policy, ...(visibility ? { visibility } : {}) });
  const tasks = await worker.drain(r.id, { timeoutMs: 30_000, pollMs: 50 });
  return { run: r, tasks, byRule: (rule: string) => tasks.find((t) => t.rule === rule) as DiscoveryTask };
}

/** A site that publishes an Agent Card, llms.txt (pointing to an OpenAPI document) and a homepage. */
function publishSite(host: string, card: unknown = A2A_1_CARD) {
  const o = origin(host);
  routes.set(`${host}/.well-known/agent-card.json`, { body: card, headers: { etag: '"c1"' } });
  routes.set(`${host}/llms.txt`, { type: "text/plain", body: LLMS_TXT.replaceAll("https://example.com", o) });
  routes.set(`${host}/openapi.json`, { body: { ...OPENAPI_31, servers: [{ url: `${o}/v1` }] } });
  routes.set(`${host}/`, { type: "text/html", body: "<html><head><title>Site</title></head><body></body></html>" });
}

const cardUrl = (host: string) => `${origin(host)}/.well-known/agent-card.json`;

// ------------------------------------------------------------------ tests

test("origin probe discovers an agent, its skills and an API via an approved follow-up", async () => {
  publishSite("trips.test");
  const { ledger, service, worker } = setup();
  const { tasks, byRule } = await run(service, worker, [{ kind: "origin", url: origin("trips.test") }]);

  assert.equal(byRule("origin-probe:a2a").status, "succeeded");
  assert.equal(byRule("origin-probe:appport").status, "absent", "no AppPort document is not a failure");
  assert.equal(byRule("origin-probe:api-catalog").status, "absent");
  assert.equal(byRule("follow:openapi-document").status, "succeeded");
  assert.equal(byRule("follow:openapi-document").discoveredFrom, `${origin("trips.test")}/llms.txt`);
  assert.equal(byRule("follow:openapi-document").depth, 1);
  assert.equal(summarizeRun(tasks).pending, 0);

  const agentId = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("trips.test") });
  assert.ok(agentId);
  const view = await ledger.describe(agentId!, PUBLIC);
  assert.equal(view.display["name"], "Trip Planner");
  assert.equal(view.evidence.descriptor, "available");
  assert.ok(!view.evidence.labels.some((l) => l.endsWith("-verified")), "a parsed card is not verification");
  assert.equal(view.relationships.outgoing.filter((r) => r.kind === "implements").length, 2);

  const apiId = await ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: `${origin("trips.test")}/openapi.json` });
  assert.ok(apiId, "API discovered through llms.txt follow-up");

  // Provenance: run, task, rule, adapter, protocol, content hash, retained original.
  const { observations } = await ledger.history(agentId!, PUBLIC);
  const card = observations.find((o) => o.source.adapter === "a2a-agent-card")!;
  assert.equal(card.discovery?.rule, "origin-probe:a2a");
  assert.match(card.content?.hash ?? "", /^sha256:/);
  assert.equal(card.protocol?.name, "a2a");
  const original = await service.originalDocument(card.content!.ref!);
  assert.equal(JSON.parse(Buffer.from(original!.body).toString("utf8")).name, "Trip Planner");
  await ledger.close();
});

test("re-discovery is idempotent in identity, appends history, and uses conditional retrieval", async () => {
  publishSite("repeat.test");
  routes.set("repeat.test/.well-known/agent-card.json", (req) =>
    req.headers["if-none-match"] === '"c1"' ? { status: 304, headers: { etag: '"c1"' } } : { body: A2A_1_CARD, headers: { etag: '"c1"' } },
  );
  const { ledger, service, worker } = setup();
  const seed: Seed = { kind: "document", url: cardUrl("repeat.test"), adapter: "a2a-agent-card" };
  const first = await run(service, worker, [seed]);
  const second = await run(service, worker, [seed]);
  assert.equal(first.tasks[0]!.status, "succeeded");
  assert.equal(second.tasks[0]!.status, "not-modified");
  const id = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("repeat.test") });
  assert.deepEqual(second.tasks[0]!.outcome?.resourceIds, [id], "304 is recorded against the same resource");

  // Content changes: a new observation, same identity, history kept.
  routes.set("repeat.test/.well-known/agent-card.json", { body: { ...A2A_1_CARD, version: "3.0.0" }, headers: { etag: '"c2"' } });
  const third = await run(service, worker, [seed]);
  assert.equal(third.tasks[0]!.status, "succeeded");
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("repeat.test") }), id);
  const view = await ledger.describe(id!, PUBLIC);
  assert.equal(view.display["version"], "3.0.0");
  const { observations } = await ledger.history(id!, PUBLIC);
  const versions = observations.filter((o) => o.source.adapter === "a2a-agent-card").length;
  assert.equal(versions, 2, "both card versions remain in history");
  await ledger.close();
});

test("an endpoint that disappears is marked unavailable, never deleted; a failure never creates a resource", async () => {
  publishSite("gone.test");
  const { ledger, service, worker } = setup();
  const seed: Seed = { kind: "document", url: cardUrl("gone.test"), adapter: "a2a-agent-card" };
  await run(service, worker, [seed]);
  const id = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("gone.test") });
  routes.delete("gone.test/.well-known/agent-card.json");
  const later = await run(service, worker, [seed], { followUps: [] });
  assert.equal(later.tasks[0]!.status, "absent");
  const view = await ledger.describe(id!, PUBLIC);
  assert.equal(view.resource.status, "active");
  assert.equal(view.evidence.descriptor, "unavailable");
  assert.ok(view.evidence.labels.includes("unavailable"));
  assert.equal(view.display["name"], "Trip Planner", "earlier claims are kept");

  // Never seen before and failing: no resource.
  const never = await run(service, worker, [{ kind: "document", url: cardUrl("never.test"), adapter: "a2a-agent-card" }], { followUps: [] });
  assert.equal(never.tasks[0]!.status, "absent");
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("never.test") }), null);
  // Malformed card: failed with findings, no resource.
  routes.set("bad.test/.well-known/agent-card.json", { body: { name: "x", skills: [] } });
  const bad = await run(service, worker, [{ kind: "document", url: cardUrl("bad.test"), adapter: "a2a-agent-card" }]);
  assert.equal(bad.tasks[0]!.status, "failed");
  assert.equal(bad.tasks[0]!.outcome?.error?.category, "invalid-document");
  assert.ok(bad.tasks[0]!.outcome?.findings?.some((f) => f.code === "a2a.no-interface"));
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("bad.test") }), null);
  await ledger.close();
});

test("retryable failures retry through the job system, then succeed without duplicates", async () => {
  let n = 0;
  routes.set("flaky.test/.well-known/agent-card.json", () => (++n === 1 ? { status: 503, body: {} } : { body: A2A_1_CARD }));
  const { ledger, service, worker } = setup();
  const { tasks } = await run(service, worker, [{ kind: "document", url: cardUrl("flaky.test"), adapter: "a2a-agent-card" }], { maxAttempts: 3 });
  assert.equal(tasks[0]!.status, "succeeded");
  assert.equal(tasks[0]!.attempts, 2);
  assert.equal(n, 2);
  const id = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("flaky.test") });
  const { observations } = await ledger.history(id!, PUBLIC);
  assert.equal(observations.filter((o) => o.source.adapter === "a2a-agent-card").length, 1);
  await ledger.close();
});

test("exhausted retries are dead-lettered with evidence and create nothing", async () => {
  let n = 0;
  routes.set("down.test/.well-known/agent-card.json", () => (n++, { status: 503, body: {} }));
  const { ledger, service, worker } = setup();
  const { tasks } = await run(service, worker, [{ kind: "document", url: cardUrl("down.test"), adapter: "a2a-agent-card" }], { maxAttempts: 2 });
  assert.equal(tasks[0]!.status, "dead-letter");
  assert.equal(tasks[0]!.outcome?.error?.category, "server-error");
  assert.equal(tasks[0]!.outcome?.error?.retryable, true);
  assert.equal(tasks[0]!.outcome?.retrieval?.status, 503);
  assert.equal(n, 2);
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("down.test") }), null);
  await ledger.close();
});

test("policy: budgets, depth, robots.txt and cross-origin follow-ups bound the work", async () => {
  publishSite("bounded.test");
  routes.set("bounded.test/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /llms.txt\n" });
  const { ledger, service, worker } = setup();
  const before = hits.length;
  const { tasks, byRule } = await run(service, worker, [{ kind: "origin", url: origin("bounded.test") }]);
  assert.equal(byRule("origin-probe:llms-txt").status, "skipped");
  assert.equal(byRule("origin-probe:llms-txt").outcome?.error?.category, "robots-disallowed");
  assert.ok(!hits.slice(before).some((h) => h.startsWith("bounded.test/llms.txt")), "a disallowed path is never requested");
  assert.ok(!tasks.some((t) => t.rule === "follow:openapi-document"));
  routes.delete("bounded.test/robots.txt");

  // A request budget smaller than the probe set: the rest are refused at scheduling.
  const small = await service.startRun({ seeds: [{ kind: "origin", url: origin("tiny.test") }], policy: { maxRequests: 4 } });
  assert.equal((await service.tasks(small.id)).length, 2, "appport (3) + one document (1)");
  assert.equal((await service.getRun(small.id))!.budget.requests, 4);

  // Host budget: the second host is refused.
  const hosts = await service.startRun({ seeds: [{ kind: "document", url: cardUrl("h1.test"), adapter: "a2a-agent-card" }, { kind: "document", url: cardUrl("h2.test"), adapter: "a2a-agent-card" }], policy: { maxHosts: 1 } });
  assert.equal((await service.tasks(hosts.id)).length, 1);

  // Cross-origin follow-up proposed by a document is refused; a disabled rule is refused.
  routes.set("cross.test/llms.txt", { type: "text/plain", body: `# X\n\n- [OpenAPI](http://internal.test:${internalPort}/openapi.json): api\n- [Local](${origin("cross.test")}/openapi.json): api\n` });
  const cross = await run(service, worker, [{ kind: "document", url: `${origin("cross.test")}/llms.txt`, adapter: "llms-txt" }], { followUps: ["mcp-registry-page"] });
  const proposals = cross.tasks[0]!.outcome?.followUps ?? [];
  assert.ok(proposals.every((p) => !p.accepted), JSON.stringify(proposals));
  assert.equal(cross.tasks.length, 1);
  await ledger.close();
});

test("SSRF: a follow-up to an internal address is blocked at retrieval and never reaches it", async () => {
  routes.set("ssrf.test/.well-known/api-catalog", { type: "application/linkset+json", body: { linkset: [{ anchor: "http://ssrf.test/", "service-desc": [{ href: `http://internal.test:${internalPort}/openapi.json` }] }] } });
  const { ledger, service, worker } = setup();
  const before = internalHits;
  const { tasks } = await run(service, worker, [{ kind: "document", url: `${origin("ssrf.test")}/.well-known/api-catalog`, adapter: "api-catalog" }], { crossOriginFollowUps: true });
  const follow = tasks.find((t) => t.rule === "follow:openapi-document");
  assert.ok(follow, "the follow-up was scheduled (cross-origin allowed for this run)");
  assert.equal(follow!.status, "failed");
  assert.equal(follow!.outcome?.error?.category, "blocked-destination");
  assert.equal(internalHits, before);
  await ledger.close();
});

test("AppPort discovery reuses @appport/client: advertised capabilities with protocol evidence, never invoked", async () => {
  const { ledger, service, worker } = setup();
  const appOrigin = `http://app.test:${appport.port}`;
  const { byRule } = await run(service, worker, [{ kind: "origin", url: appOrigin }]);
  const task = byRule("origin-probe:appport");
  assert.equal(task.status, "succeeded", JSON.stringify(task.outcome));
  const serviceId = await ledger.findByIdentifier(PUBLIC, "service", { scheme: "appport-origin", value: appOrigin });
  assert.ok(serviceId);
  const view = await ledger.describe(serviceId!, PUBLIC);
  assert.equal(view.relationships.outgoing.filter((r) => r.kind === "exposes").length, 1);
  assert.ok(view.evidence.labels.includes("protocol-verified"), "reference-verified is protocol evidence");
  assert.ok(!view.evidence.labels.includes("capability-verified"), "fulfillment is not verified by discovery");
  assert.ok(!view.evidence.labels.includes("ownership-verified"));
  await ledger.close();
});

test("visibility: a private run's resources are invisible to public viewers", async () => {
  publishSite("private.test");
  const { ledger, service, worker } = setup();
  await run(service, worker, [{ kind: "document", url: cardUrl("private.test"), adapter: "a2a-agent-card" }], {}, { scope: "organization", organizationId: "acme" });
  const ident = { scheme: "a2a-agent-card", value: cardUrl("private.test") } as const;
  assert.ok(await ledger.findByIdentifier(ACME, "agent", ident));
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", ident), null);
  await ledger.close();
});

test("concurrency: overlapping runs and competing workers never duplicate identities (repeated)", async () => {
  for (let round = 0; round < 5; round++) {
    const host = `race${round}.test`;
    publishSite(host);
    const { ledger, service } = setup();
    const seeds: Seed[] = [{ kind: "origin", url: origin(host) }];
    const [a, b] = await Promise.all([service.startRun({ seeds }), service.startRun({ seeds })]);
    const workers = [new DiscoveryWorker(service, { workerId: "w1" }), new DiscoveryWorker(service, { workerId: "w2" }), new DiscoveryWorker(service, { workerId: "w3" })];
    await Promise.all([workers[0]!.drain(a!.id, { pollMs: 10 }), workers[1]!.drain(a!.id, { pollMs: 10 }), workers[2]!.drain(b!.id, { pollMs: 10 })]);
    const agent = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl(host) });
    assert.ok(agent);
    const view = await ledger.describe(agent!, PUBLIC);
    assert.equal(view.relationships.outgoing.filter((r) => r.kind === "implements").length, 2, `round ${round}`);
    // One card observation per run, never per worker.
    const { observations } = await ledger.history(agent!, PUBLIC);
    assert.equal(observations.filter((o) => o.source.adapter === "a2a-agent-card").length, 2, `round ${round}`);
    const all = [...(await service.tasks(a!.id)), ...(await service.tasks(b!.id))];
    assert.equal(all.filter((t) => t.status === "pending").length, 0);
    await ledger.close();
  }
});

test("restart: a run started before a restart completes after it from durable state", async () => {
  publishSite("restart.test");
  const dir = mkdtempSync(join(tmpdir(), "search-ingest-"));
  try {
    const first = setup({ ledger: new ResourceLedger({ path: join(dir, "db"), namespace: "restart" }) });
    const r = await first.service.startRun({ seeds: [{ kind: "document", url: cardUrl("restart.test"), adapter: "a2a-agent-card" }] });
    await first.ledger.close();

    const second = setup({ ledger: new ResourceLedger({ path: join(dir, "db"), namespace: "restart" }) });
    const tasks = await second.worker.drain(r.id, { pollMs: 50 });
    assert.equal(tasks[0]!.status, "succeeded");
    assert.ok(await second.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("restart.test") }));
    assert.equal((await second.service.getRun(r.id))!.status, "completed");
    // Executing a settled task again changes nothing.
    await second.service.executeTask(tasks[0]!.id);
    assert.equal((await second.service.tasks(r.id))[0]!.updatedAt, tasks[0]!.updatedAt);
    await second.ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the web network is enabled", async () => {
  const { ledger, service } = setup();
  await assert.rejects(service.startRun({ seeds: [{ kind: "origin", url: "http://x.onion" }], network: "tor" }), /not enabled/);
  await ledger.close();
});

test("a browser-rendered page is recorded with browser-html provenance, idempotently", async () => {
  const ledger = new ResourceLedger({ path: "memory", namespace: `r${Math.random().toString(36).slice(2)}` });
  const service = new DiscoveryService({ ledger, retriever: new Retriever([]) });
  const page = {
    finalUrl: "https://spa.example.com/",
    renderedHtml: '<html><head><title>Rendered SPA</title><meta name="description" content="Only after JavaScript"></head><body></body></html>',
    renderedHash: "sha256:abc",
    capturedAt: "2026-12-09T00:00:00.000Z",
  };
  const first = await service.recordRendered(page);
  const again = await service.recordRendered(page);
  assert.equal(first.resourceIds.length, 1);
  assert.deepEqual(again.resourceIds, first.resourceIds);
  const view = await ledger.describe(first.resourceIds[0]!, { scopes: [{ scope: "public" }] });
  assert.equal(view.display.name, "Rendered SPA");
  assert.deepEqual(view.claims.name!.map((c) => c.source.adapter), ["browser-html"]);
  assert.equal((await ledger.history(first.resourceIds[0]!, { scopes: [{ scope: "public" }] })).observations.length, 1);
});

// ------------------------------------------------------------------ Slice 6: what a document advertises is current

test("a skill dropped from an Agent Card is retired with its history; it is reactivated when the card lists it again", async () => {
  const host = "lifecycle.test";
  const card = { ...A2A_1_CARD, skills: [...A2A_1_CARD.skills] };
  routes.set(`${host}/.well-known/agent-card.json`, { body: card });
  const { ledger, service, worker } = setup();
  const seed: Seed = { kind: "document", url: cardUrl(host), adapter: "a2a-agent-card" };
  await run(service, worker, [seed]);
  const agentId = (await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl(host) }))!;
  const bookId = (await ledger.findByIdentifier(PUBLIC, "capability", { scheme: "capability-ref", value: `${cardUrl(host)}#a2a-skill=book` }))!;
  assert.ok(agentId && bookId);

  // Repeating the same card changes nothing: duplicate ingestion is idempotent.
  const again = await run(service, worker, [seed]);
  assert.equal(again.tasks[0]!.outcome?.lifecycle, undefined);
  assert.equal((await ledger.describe(bookId, PUBLIC)).resource.status, "active");

  // The card drops "book".
  routes.set(`${host}/.well-known/agent-card.json`, { body: { ...card, skills: card.skills.filter((s) => s.id !== "book") } });
  const dropped = await run(service, worker, [seed]);
  assert.deepEqual(dropped.tasks[0]!.outcome?.lifecycle?.retired, [bookId]);
  const book = await ledger.describe(bookId, PUBLIC);
  assert.equal(book.resource.status, "retired");
  assert.deepEqual(book.relationships.incoming, [], "the agent no longer counts as its provider");
  assert.ok(!(await ledger.describe(agentId, PUBLIC)).relationships.outgoing.some((r) => r.to === bookId));
  const { events, observations } = await ledger.history(bookId, PUBLIC);
  assert.match(events.at(-1)!.reason!, /^document: no longer listed in http:\/\/lifecycle\.test:\d+\/\.well-known\/agent-card\.json/);
  assert.equal(events.at(-1)!.actor, "crawler:appport-search");
  assert.ok(observations.length >= 1, "its observations are kept");
  // Point in time: before the drop, the agent provided it.
  const past = await ledger.describe(bookId, PUBLIC, { at: observations[0]!.observedAt });
  assert.ok(past.relationships.incoming.some((r) => r.from === agentId));

  // The card lists it again.
  routes.set(`${host}/.well-known/agent-card.json`, { body: card });
  const back = await run(service, worker, [seed]);
  assert.deepEqual(back.tasks[0]!.outcome?.lifecycle?.reactivated, [bookId]);
  assert.equal((await ledger.describe(bookId, PUBLIC)).resource.status, "active");
  assert.deepEqual((await ledger.history(bookId, PUBLIC)).events.map((e) => e.kind), ["created", "retired", "reactivated"]);
  await ledger.close();
});

test("an operator's retirement is never undone by a document listing the capability again", async () => {
  const host = "operator-retire.test";
  routes.set(`${host}/.well-known/agent-card.json`, { body: A2A_1_CARD });
  const { ledger, service, worker } = setup();
  const seed: Seed = { kind: "document", url: cardUrl(host), adapter: "a2a-agent-card" };
  await run(service, worker, [seed]);
  const id = (await ledger.findByIdentifier(PUBLIC, "capability", { scheme: "capability-ref", value: `${cardUrl(host)}#a2a-skill=research` }))!;
  await ledger.retire(id, PUBLIC, "operator:search-admin", "reported as misleading");
  routes.set(`${host}/.well-known/agent-card.json`, { body: { ...A2A_1_CARD, version: "9.9.9" } });
  await run(service, worker, [seed]);
  assert.equal((await ledger.describe(id, PUBLIC)).resource.status, "retired");
  await ledger.close();
});

test("an OpenAPI operation removed from its document is retired; the other operations stay active", async () => {
  const host = "ops.test";
  const doc = { ...OPENAPI_31, servers: [{ url: `${origin(host)}/v1` }] };
  routes.set(`${host}/openapi.json`, { body: doc });
  const { ledger, service, worker } = setup();
  const seed: Seed = { kind: "document", url: `${origin(host)}/openapi.json`, adapter: "openapi" };
  await run(service, worker, [seed]);
  const apiId = (await ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: `${origin(host)}/openapi.json` }))!;
  const before = (await ledger.describe(apiId, PUBLIC)).relationships.outgoing.map((r) => r.to);
  assert.ok(before.length >= 2);
  const paths: Record<string, unknown> = { ...doc.paths };
  delete paths[Object.keys(paths)[0]!];
  routes.set(`${host}/openapi.json`, { body: { ...doc, paths } });
  const r = await run(service, worker, [seed]);
  const retired = r.tasks[0]!.outcome?.lifecycle?.retired ?? [];
  assert.ok(retired.length >= 1);
  for (const id of before) assert.equal((await ledger.describe(id, PUBLIC)).resource.status, retired.includes(id) ? "retired" : "active");
  await ledger.close();
});
