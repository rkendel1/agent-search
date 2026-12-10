import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { DiscoveryService, DiscoveryWorker, VerificationService, a2aAdapter, contractDiff, contractOf, type VerificationLimits } from "../src/index.js";
import { A2A_1_CARD, OPENAPI_31 } from "./fixtures.js";

/**
 * Independent verification, end to end through real retrieval against local HTTP fixtures:
 * descriptor checks per protocol, contract change detection, unavailability, budgets, the
 * due watermark, relationships, and the invariant that a check never contacts an endpoint
 * the description names, never sends credentials and never writes anything but evidence.
 */

type Static = { status?: number; type?: string; body?: unknown; headers?: Record<string, string> };
const routes = new Map<string, Static | (() => Static)>();
const requests: { host: string; path: string; method: string; headers: IncomingMessage["headers"] }[] = [];
let site: Server;
let port = 0;

before(async () => {
  site = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0]!;
    const path = new URL(req.url!, "http://x").pathname;
    requests.push({ host, path, method: req.method!, headers: req.headers });
    const route = routes.get(`${host}${path}`);
    const r = route ? (typeof route === "function" ? route() : route) : { status: 404, body: { error: "not found" } };
    const body = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    res.writeHead(r.status ?? 200, { "content-type": r.type ?? "application/json", ...r.headers });
    res.end(body);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  port = (site.address() as AddressInfo).port;
});
after(() => site.close());

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const origin = (host: string) => `http://${host}:${port}`;
const cardUrl = (host: string) => `${origin(host)}/.well-known/agent-card.json`;
const ns = () => `v${Math.random().toString(36).slice(2)}`;

function retriever() {
  const resolver = async (host: string): Promise<ResolvedAddress[]> => {
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  return new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
}

/** A ledger, discovery and a verifier with a controllable clock. */
function setup(limits: Partial<VerificationLimits> = {}, ledger?: ResourceLedger) {
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const l = ledger ?? new ResourceLedger({ path: "memory", namespace: ns(), now });
  const discovery = new DiscoveryService({ ledger: l, retriever: retriever(), now });
  const verifier = new VerificationService({ ledger: l, discovery, now, limits: { maxAttempts: 2, ...limits } });
  const worker = new DiscoveryWorker(discovery, { concurrency: 4 });
  return {
    ledger: l,
    discovery,
    verifier,
    worker,
    advance: (ms: number) => {
      offset += ms;
    },
    /** One full check cycle: start what is due, run the retrievals, settle. */
    async cycle() {
      const first = await verifier.tick();
      for (const run of await discovery.runningRuns()) await worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
      const second = await verifier.tick();
      return { first, second };
    },
    async crawl(url: string, adapter: string) {
      const run = await discovery.startRun({ seeds: [{ kind: "document", url, adapter }] });
      await worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
    },
  };
}

/** The specification sample card with interfaces of its own host: each host is a distinct agent. */
function cardFor(host: string, extra: Record<string, unknown> = {}) {
  return { ...A2A_1_CARD, supportedInterfaces: [{ url: `https://${host}/a2a/v1`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], ...extra };
}

function serveCard(host: string, card: unknown = cardFor(host)) {
  routes.set(`${host}/.well-known/agent-card.json`, { body: card });
}

test("A2A: a descriptor check retrieves only the card, records a fingerprinted pass with provenance, and contacts nothing else", async () => {
  serveCard("agent.test");
  const t = setup();
  await t.crawl(cardUrl("agent.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("agent.test") }))!;
  const enrolled = await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  assert.equal(enrolled.supported, true);
  assert.equal(enrolled.protocol, "a2a");

  const before = requests.length;
  await t.cycle();
  const sent = requests.slice(before);
  assert.ok(sent.every((r) => r.method === "GET"), "only GET requests");
  assert.deepEqual([...new Set(sent.map((r) => r.path))].filter((p) => p !== "/robots.txt"), ["/.well-known/agent-card.json"], "only the card (and robots.txt) is retrieved; no interface is contacted");
  assert.ok(sent.every((r) => r.host === "agent.test"), "no other host is contacted");
  assert.ok(sent.every((r) => !r.headers["authorization"] && !r.headers["cookie"]), "no credentials are sent");

  const status = await t.verifier.status(id, PUBLIC);
  const check = status.checks.find((c) => c["target"] === "a2a:descriptor")!;
  assert.equal(check["result"], "passed");
  assert.equal(check["method"], "search.verify.descriptor");
  assert.ok(check["expiresAt"], "a pass expires");
  const contract = check["contract"] as { fingerprint: string; version: string; items: number; complete: boolean };
  assert.match(contract.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(contract.version, "2.1.0");
  assert.equal(contract.complete, true);
  // The card's provider (example.com) is another origin: the card states it (inside the card's
  // own item) but cannot speak for that organization, so no separate organization item.
  assert.equal(contract.items, 3, "the card and its two skills");
  assert.equal((status.schedule as { state: string }).state, "waiting");

  const history = await t.verifier.history(id, PUBLIC);
  const rec = history.records[0]!;
  assert.ok(rec.startedAt && rec.checkedAt >= rec.startedAt);
  assert.match(rec.correlationId!, /^vrq_/);
  assert.ok(rec.references?.run && rec.references.task && rec.references.observations?.length, "references the run, task and observations");
  assert.deepEqual(rec.verifier, { kind: "protocol-probe", id: "appport-search", adapter: "search-verifier", adapterVersion: "1.0.0", originalId: cardUrl("agent.test") });

  // The ledger's evidence summary now says protocol-verified; ownership is untouched.
  const view = await t.ledger.describe(id, PUBLIC);
  assert.ok(view.evidence.labels.includes("protocol-verified"));
  assert.equal(view.evidence.dimensions.ownership.state, "unverified");
  await t.ledger.close();
});

test("A2A: a changed card is detected as a contract change (item-level diff); a reformatted card is not", async () => {
  serveCard("change.test");
  const t = setup();
  await t.crawl(cardUrl("change.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("change.test") }))!;
  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  await t.cycle();

  // Same content, different bytes: no contract change.
  routes.set("change.test/.well-known/agent-card.json", { body: JSON.stringify(cardFor("change.test"), null, 4) });
  t.advance(25 * 3600_000);
  await t.cycle();
  let changes = await t.verifier.changes(id, PUBLIC);
  assert.equal(changes.versions.length, 1, "reformatting is not a contract change");
  assert.equal(changes.changes.length, 0);

  // A new skill and a new version: a change, attributed to items.
  const changed = cardFor("change.test", { version: "2.2.0", skills: [...A2A_1_CARD.skills, { id: "visa-check", name: "Visa check", description: "Checks visa requirements.", tags: ["visa"] }] });
  serveCard("change.test", changed);
  t.advance(25 * 3600_000);
  await t.cycle();
  changes = await t.verifier.changes(id, PUBLIC);
  assert.equal(changes.versions.length, 2);
  assert.equal(changes.changes.length, 1);
  const c = changes.changes[0]!;
  assert.equal(c.added.length, 1);
  assert.match(c.added[0]!, /visa-check/);
  assert.equal(c.removed.length, 0);
  assert.ok(c.changed.length >= 1, "the card item changed (version)");
  assert.equal(changes.versions[1]!.version, "2.2.0");
  // History keeps every check; the newest pass supersedes in the summary.
  const history = await t.verifier.history(id, PUBLIC);
  assert.equal(history.records.filter((r) => r.target === "a2a:descriptor").length, 3);
  assert.ok((history.records[0]!.evidence.data as { contractChange?: unknown }).contractChange, "the change is in the record's evidence");
  await t.ledger.close();
});

test("unavailable, absent and invalid are distinct; none retires the resource and a later pass is kept as last success", async () => {
  let mode: "ok" | "down" | "gone" | "garbage" = "ok";
  routes.set("flap.test/.well-known/agent-card.json", () => (mode === "ok" ? { body: cardFor("flap.test") } : mode === "down" ? { status: 503, body: {} } : mode === "gone" ? { status: 404, body: {} } : { body: "{ not json" }));
  const t = setup();
  await t.crawl(cardUrl("flap.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("flap.test") }))!;
  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  await t.cycle();

  const results: string[] = [];
  for (const m of ["down", "gone", "garbage"] as const) {
    mode = m;
    t.advance(8 * 24 * 3600_000);
    await t.cycle();
    const s = await t.verifier.status(id, PUBLIC);
    const check = s.checks.find((c) => c["target"] === "a2a:descriptor")!;
    results.push(`${check["result"]}:${(check["failure"] as { category: string }).category}`);
    assert.ok(check["lastPassedAt"], "the last pass stays visible");
  }
  assert.deepEqual(results, ["unavailable:server-error", "failed:descriptor-absent", "failed:invalid-document"]);
  const view = await t.ledger.describe(id, PUBLIC);
  assert.equal(view.resource.status, "active", "no check retires anything");
  assert.ok(view.evidence.labels.includes("verification-failed"));
  assert.ok(!view.evidence.labels.includes("protocol-verified"));

  const availability = await t.verifier.availability(id, PUBLIC);
  assert.equal(availability.withdrawn, false);
  assert.deepEqual(availability.summary, { attempts: 4, reachable: 2, unreachable: 2, undecided: 0 });

  // Back: passes again; backoff reset.
  mode = "ok";
  t.advance(30 * 24 * 3600_000);
  await t.cycle();
  const s = await t.verifier.status(id, PUBLIC);
  assert.equal(s.checks.find((c) => c["target"] === "a2a:descriptor")!["result"], "passed");
  assert.equal((s.schedule as { consecutiveFailures: number }).consecutiveFailures, 0);
  await t.ledger.close();
});

test("OpenAPI: valid document passes with version, protocol version and operations; remote $ref marks it incomplete; Swagger 2.0 is unverifiable, not failed", async () => {
  // The specification fixture has one remote $ref; the first version replaces it with a local one.
  const withRemote = { ...OPENAPI_31, servers: [{ url: "https://api.example.com/v1" }] };
  const doc = JSON.parse(JSON.stringify(withRemote).replace("https://schemas.example.org/itinerary.json", "#/components/schemas/Itinerary"));
  routes.set("oas.test/openapi.json", { body: doc });
  const t = setup();
  const url = `${origin("oas.test")}/openapi.json`;
  await t.crawl(url, "openapi");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: url }))!;
  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  await t.cycle();
  let check = (await t.verifier.status(id, PUBLIC)).checks.find((c) => c["target"] === "openapi:descriptor")!;
  assert.equal(check["result"], "passed");
  const contract = check["contract"] as { version: string; protocolVersion: string; complete: boolean; items: number };
  assert.equal(contract.version, "1.0.0");
  assert.equal(contract.protocolVersion, "3.1.0");
  assert.equal(contract.complete, true);
  assert.ok(contract.items > 1, "the API and its operations");

  // A remote reference: still a valid document, but the contract is not completely checked.
  routes.set("oas.test/openapi.json", { body: withRemote });
  t.advance(25 * 3600_000);
  await t.cycle();
  check = (await t.verifier.status(id, PUBLIC)).checks.find((c) => c["target"] === "openapi:descriptor")!;
  assert.equal(check["result"], "passed");
  assert.equal((check["contract"] as { complete: boolean }).complete, false);
  assert.ok(!requests.some((r) => r.host === "schemas.example.org"), "remote references are never fetched");
  assert.equal((await t.verifier.changes(id, PUBLIC)).changes.length, 1, "the changed reference is a contract change");

  routes.set("oas.test/openapi.json", { body: { swagger: "2.0", info: { title: "Old", version: "1" }, paths: {} } });
  t.advance(25 * 3600_000);
  await t.cycle();
  const s = await t.verifier.status(id, PUBLIC);
  check = s.checks.find((c) => c["target"] === "openapi:descriptor")!;
  assert.equal(check["result"], "unverifiable");
  assert.equal((check["failure"] as { category: string }).category, "unsupported-version");
  assert.equal((s.schedule as { state: string }).state, "stopped", "an unverifiable result is not retried on a schedule");
  assert.ok(!(await t.ledger.describe(id, PUBLIC)).evidence.labels.includes("verification-failed"), "unsupported is not a failure");
  await t.ledger.close();
});

test("robots.txt refusal is inconclusive; size limits fail the check; neither is a pass", async () => {
  routes.set("robots.test/robots.txt", { type: "text/plain", body: "User-agent: *\nDisallow: /.well-known/\n" });
  const t = setup();
  serveCard("robots.test");
  // Discovered while allowed; then the site forbids the path.
  const allowed = routes.get("robots.test/robots.txt");
  routes.delete("robots.test/robots.txt");
  await t.crawl(cardUrl("robots.test"), "a2a-agent-card");
  routes.set("robots.test/robots.txt", allowed!);
  const robotsId = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("robots.test") }))!;
  // A fresh discovery service: robots.txt is cached per process.
  const t2 = setup({}, t.ledger);
  await t2.verifier.enroll(robotsId, PUBLIC, { by: "operator:test" });
  await t2.cycle();
  const r = (await t2.verifier.status(robotsId, PUBLIC)).checks.find((c) => c["target"] === "a2a:descriptor")!;
  assert.equal(r["result"], "inconclusive");
  assert.equal((r["failure"] as { category: string }).category, "robots-disallowed");

  // Size: the retriever's limit applies to verification exactly as to discovery.
  serveCard("big.test");
  await t2.crawl(cardUrl("big.test"), "a2a-agent-card");
  const bigId = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("big.test") }))!;
  routes.set("big.test/.well-known/agent-card.json", { body: cardFor("big.test", { description: "x".repeat(3 * 1024 * 1024) }) });
  await t2.verifier.enroll(bigId, PUBLIC, { by: "operator:test" });
  await t2.cycle();
  const b = (await t2.verifier.status(bigId, PUBLIC)).checks.find((c) => c["target"] === "a2a:descriptor")!;
  assert.equal(b["result"], "failed", JSON.stringify(b));
  assert.equal((b["failure"] as { category: string }).category, "too-large");
  await t.ledger.close();
});

test("a descriptor that redirects to another origin fails, even when the content there names the same agent", async () => {
  const t = setup();
  serveCard("moved.test");
  await t.crawl(cardUrl("moved.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("moved.test") }))!;
  // Another origin serves an identical card (same interfaces); the original URL now redirects there.
  routes.set("elsewhere.test/card.json", { body: cardFor("moved.test") });
  routes.set("moved.test/.well-known/agent-card.json", { status: 302, headers: { location: `${origin("elsewhere.test")}/card.json` }, body: "" });
  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  await t.cycle();
  const check = (await t.verifier.status(id, PUBLIC)).checks.find((c) => c["target"] === "a2a:descriptor")!;
  assert.equal(check["result"], "failed");
  assert.equal((check["failure"] as { category: string }).category, "cross-origin-redirect");
  await t.ledger.close();
});

test("MCP cannot be checked: a request records an unverifiable result with the reason and queues nothing", async () => {
  const t = setup();
  const r = await t.ledger.observe({
    source: { kind: "directory", id: "registry.test", adapter: "mcp-server-json", adapterVersion: "1" },
    network: "web",
    visibility: { scope: "public" },
    resourceType: "mcp_server",
    identifiers: [{ scheme: "mcp-endpoint", value: "https://mcp.example.com/mcp" }],
    basis: "declared",
    observedAt: new Date().toISOString(),
    statements: [{ predicate: "name", value: "Example MCP" }],
  });
  const out = await t.verifier.request(r.resourceId!, PUBLIC, { requestedBy: "operator:test" });
  assert.equal(out.queued, false);
  assert.equal(out.supported, false);
  assert.match(out.reason!, /tools\/list/);
  const s = await t.verifier.status(r.resourceId!, PUBLIC);
  assert.equal(s.support.supported, false);
  assert.equal(s.checks[0]!["result"], "unverifiable");
  assert.equal(await t.verifier.tick().then((x) => x.started), 0);
  await t.ledger.close();
});

test("scheduler: the due watermark skips scans while nothing is due; budgets hold one check per host per pass", async () => {
  serveCard("a.budget.test");
  const t = setup({ maxPerPass: 10, maxPerHost: 1 });
  // Two agents on one host (two card paths) and one on another host.
  routes.set("a.budget.test/agents/two.json", { body: cardFor("two.a.budget.test", { name: "Second" }) });
  serveCard("b.budget.test");
  const urls = [cardUrl("a.budget.test"), `${origin("a.budget.test")}/agents/two.json`, cardUrl("b.budget.test")];
  for (const u of urls) await t.crawl(u, "a2a-agent-card");
  const ids = await Promise.all(urls.map((u) => t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: u })));
  for (const id of ids) await t.verifier.enroll(id!, PUBLIC, { by: "operator:test" });

  const first = await t.verifier.tick();
  assert.equal(first.started, 2, "one per host: the second agent on a.budget.test waits");
  for (const run of await t.discovery.runningRuns()) await t.worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
  const second = await t.verifier.tick();
  assert.equal(second.settled, 2);
  assert.equal(second.started, 1, "the waiting one starts once its host is free");
  for (const run of await t.discovery.runningRuns()) await t.worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
  await t.verifier.tick();
  // Nothing due for 24 h: passes read no schedule.
  const idle = await t.verifier.tick();
  assert.equal(idle.scanned, false);
  t.advance(24 * 3600_000 + 1000);
  const due = await t.verifier.tick();
  assert.equal(due.scanned, true);
  assert.equal(due.started, 2);
  await t.ledger.close();
});

test("a check survives a verifier restart: a new instance settles the run the old one started", async () => {
  serveCard("restart.test");
  const t = setup();
  await t.crawl(cardUrl("restart.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("restart.test") }))!;
  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  assert.equal((await t.verifier.tick()).started, 1);
  // The process "dies" here: a new discovery service, worker and verifier on the same store.
  const t2 = setup({}, t.ledger);
  for (const run of await t2.discovery.runningRuns()) await t2.worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
  assert.equal((await t2.verifier.tick()).settled, 1);
  assert.equal((await t2.verifier.status(id, PUBLIC)).checks[0]!["result"], "passed");
  await t.ledger.close();
});

test("relationships: identical contracts at two URLs are same-contract (exact); a shared server is shares-endpoint (strong); different publishers make it disputed; a change supersedes; nothing merges", async () => {
  const doc = { ...OPENAPI_31, servers: [{ url: "https://shared.example.com/v1" }] };
  routes.set("one.test/openapi.json", { body: doc });
  routes.set("two.test/openapi.json", { body: doc });
  const t = setup();
  const u1 = `${origin("one.test")}/openapi.json`;
  const u2 = `${origin("two.test")}/openapi.json`;
  await t.crawl(u1, "openapi");
  await t.crawl(u2, "openapi");
  const id1 = (await t.ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: u1 }))!;
  const id2 = (await t.ledger.findByIdentifier(PUBLIC, "api", { scheme: "openapi-document", value: u2 }))!;
  assert.notEqual(id1, id2);
  const p1 = await t.ledger.createPublisher({ name: "One", visibility: { scope: "public" } });
  const p2 = await t.ledger.createPublisher({ name: "Two", visibility: { scope: "public" } });
  await t.ledger.recordOriginProof({ publisherId: p1.id, origin: origin("one.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await t.ledger.recordOriginProof({ publisherId: p2.id, origin: origin("two.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await t.ledger.register(id1, PUBLIC, p1.id, "test");
  await t.ledger.register(id2, PUBLIC, p2.id, "test");
  await t.verifier.enroll(id1, PUBLIC, { by: "operator:test" });
  await t.verifier.enroll(id2, PUBLIC, { by: "operator:test" });
  await t.cycle();
  await t.cycle();

  let rel = await t.verifier.relationships(id1, PUBLIC);
  const same = rel.associations.find((a) => a.kind === "same-contract");
  const shared = rel.associations.find((a) => a.kind === "shares-endpoint");
  assert.equal(same?.other, id2);
  assert.equal(same?.strength, "exact");
  assert.equal(same?.status, "disputed", "held by two different publishers");
  assert.equal(shared?.basis, "https://shared.example.com/v1");
  assert.equal(shared?.strength, "strong");
  // Never merged, never re-registered.
  assert.equal((await t.ledger.describe(id1, PUBLIC)).resource.status, "active");
  assert.equal((await t.ledger.getRegistration(id2, PUBLIC))!.publisherId, p2.id);

  // Two changes its contract and server: both associations are superseded, history kept.
  routes.set("two.test/openapi.json", { body: { ...doc, info: { ...doc.info, version: "2.0.0" }, servers: [{ url: "https://two.example.com/v2" }] } });
  t.advance(25 * 3600_000);
  await t.cycle();
  await t.cycle();
  rel = await t.verifier.relationships(id1, PUBLIC);
  for (const a of rel.associations) assert.equal(a.status, "superseded", `${a.kind} no longer supported`);
  assert.ok(rel.associations.every((a) => a.history.length >= 2 && a.firstObservedAt <= a.lastObservedAt));
  await t.ledger.close();
});

test("declared vs observed: a publisher's submitted card that differs from the live card fails consistency without touching either source's claims", async () => {
  serveCard("decl.test");
  const t = setup();
  await t.crawl(cardUrl("decl.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("decl.test") }))!;
  const p = await t.ledger.createPublisher({ name: "Decl", visibility: { scope: "public" } });
  await t.ledger.recordOriginProof({ publisherId: p.id, origin: origin("decl.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await t.ledger.register(id, PUBLIC, p.id, "test");
  // The publisher submitted an older card with one skill fewer.
  const submitted = { ...A2A_1_CARD, skills: A2A_1_CARD.skills.slice(0, 1) };
  const out = a2aAdapter.parse(new TextEncoder().encode(JSON.stringify(submitted)), { url: cardUrl("decl.test"), network: "web", visibility: { scope: "public" }, observedAt: new Date().toISOString(), origin: { kind: "submitted", publisherId: p.id } });
  for (const o of out.observations) await t.ledger.observe(o.input);

  await t.verifier.enroll(id, PUBLIC, { by: "operator:test" });
  await t.cycle();
  const s = await t.verifier.status(id, PUBLIC);
  const consistency = s.checks.find((c) => c["target"] === "a2a:declared-consistency")!;
  assert.equal(consistency["result"], "failed");
  assert.equal((consistency["failure"] as { category: string }).category, "declared-contract-mismatch");
  const rec = (await t.verifier.history(id, PUBLIC)).records.find((r) => r.target === "a2a:declared-consistency")!;
  assert.equal((rec.evidence.data as { observedOnly: string[] }).observedOnly.length, 1);
  // The descriptor itself still passes: the two questions are kept apart.
  assert.equal(s.checks.find((c) => c["target"] === "a2a:descriptor")!["result"], "passed");
  // Both sources' claims are intact.
  const view = await t.ledger.describe(id, PUBLIC);
  assert.ok(view.evidence.declaredBy.includes(`publisher:${p.id}`));
  await t.ledger.close();
});

test("a publisher may request checks only of its own resources; a retired subject is not checked and keeps its history", async () => {
  serveCard("own.test");
  const t = setup();
  await t.crawl(cardUrl("own.test"), "a2a-agent-card");
  const id = (await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl("own.test") }))!;
  const owner = await t.ledger.createPublisher({ name: "Owner", visibility: { scope: "public" } });
  const other = await t.ledger.createPublisher({ name: "Other", visibility: { scope: "public" } });
  await t.ledger.recordOriginProof({ publisherId: owner.id, origin: origin("own.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await t.ledger.register(id, PUBLIC, owner.id, "test");
  await assert.rejects(t.verifier.request(id, PUBLIC, { requestedBy: `publisher:${other.id}`, publisherId: other.id }), /registered to it/);
  const q = await t.verifier.request(id, PUBLIC, { requestedBy: `publisher:${owner.id}`, publisherId: owner.id });
  assert.equal(q.queued, true);
  await t.cycle();
  await assert.rejects(t.verifier.request(id, PUBLIC, { requestedBy: `publisher:${owner.id}`, publisherId: owner.id }), /requested less than/);
  const before = (await t.verifier.history(id, PUBLIC)).total;
  assert.equal(before, 1);

  await t.ledger.retire(id, PUBLIC, `publisher:${owner.id}`, "withdrawn");
  t.advance(25 * 3600_000);
  const requestsBefore = requests.length;
  await t.cycle();
  assert.equal(requests.length, requestsBefore, "a retired resource is not retrieved");
  assert.equal((await t.verifier.history(id, PUBLIC)).total, 1, "history is kept");
  assert.equal(((await t.verifier.status(id, PUBLIC)).schedule as { state: string }).state, "stopped");
  await t.ledger.close();
});

test("contract fingerprint is pure: same observations give the same fingerprint; diff names items", () => {
  const obs = (skill: string, url = "https://x.test/card.json") => [
    { resourceType: "agent" as const, identifiers: [{ scheme: "a2a-agent-card" as const, value: url }], statements: [{ predicate: "name", value: "A" }], relationships: [], source: { kind: "crawler" as const, id: "c", adapter: "a2a-agent-card", adapterVersion: "1" } },
    { resourceType: "capability" as const, identifiers: [{ scheme: "capability-ref" as const, value: `${url}#a2a-skill=${skill}` }], statements: [{ predicate: "name", value: skill }], relationships: [], source: { kind: "crawler" as const, id: "c", adapter: "a2a-agent-card", adapterVersion: "1" } },
  ];
  const a = contractOf(obs("one"));
  assert.deepEqual(contractOf(obs("one")), a);
  assert.equal(contractOf(obs("one", "https://y.test/card.json"), { documentUrl: "https://y.test/card.json" }).fingerprint, contractOf(obs("one"), { documentUrl: "https://x.test/card.json" }).fingerprint, "location-independent");
  const b = contractOf(obs("two"));
  assert.notEqual(a.fingerprint, b.fingerprint);
  const d = contractDiff(a.items, b.items);
  assert.equal(d.added.length, 1);
  assert.equal(d.removed.length, 1);
});
