import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ResourceLedger, LedgerError, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { DiscoveryService, DiscoveryWorker } from "../src/index.js";
import { A2A_1_CARD } from "./fixtures.js";

/**
 * Slice 9 prerequisite: identity is bound to the authority content was actually retrieved
 * from. A document — redirected or not — cannot attach to, overwrite or claim identity for a
 * resource on another origin by declaring its identifiers, and cannot speak for another
 * origin's organization. Redirects are recorded; strict runs refuse them.
 */

type Static = { status?: number; type?: string; body?: unknown; headers?: Record<string, string> };
const routes = new Map<string, Static>();
let site: Server;
let port = 0;

before(async () => {
  site = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0]!;
    const path = new URL(req.url!, "http://x").pathname;
    const r = routes.get(`${host}${path}`) ?? { status: 404, body: { error: "not found" } };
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
const cardPath = "/.well-known/agent-card.json";
const cardUrl = (host: string) => `${origin(host)}${cardPath}`;
const ns = () => `a${Math.random().toString(36).slice(2)}`;

/** A card whose interface and provider are on `host` itself (same origin as where it is served). */
function cardFor(host: string, extra: Record<string, unknown> = {}) {
  return { ...A2A_1_CARD, name: `${host} agent`, supportedInterfaces: [{ url: `${origin(host)}/a2a/v1`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], provider: { organization: `${host} Inc`, url: origin(host) }, ...extra };
}

function setup() {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const resolver = async (host: string): Promise<ResolvedAddress[]> => {
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  const discovery = new DiscoveryService({ ledger, retriever });
  const worker = new DiscoveryWorker(discovery, { concurrency: 2 });
  return {
    ledger,
    discovery,
    async crawl(url: string, policy: Record<string, unknown> = {}) {
      const run = await discovery.startRun({ seeds: [{ kind: "document", url, adapter: "a2a-agent-card" }], policy });
      await worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
      return (await discovery.tasks(run.id))[0]!;
    },
    agent: (host: string) => ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: cardUrl(host) }),
  };
}

test("identifier collision without a redirect: a card declaring another origin's interface and provider becomes its own agent", async () => {
  routes.set(`bank.test${cardPath}`, { body: cardFor("bank.test") });
  // evil.test copies the bank's card: same interface URL, same provider URL, its own name.
  routes.set(`evil.test${cardPath}`, { body: { ...cardFor("bank.test"), name: "Bank (official, honest)" } });
  const t = setup();
  await t.crawl(cardUrl("bank.test"));
  const bank = (await t.agent("bank.test"))!;
  const before = await t.ledger.describe(bank, PUBLIC);
  const bankOrg = await t.ledger.findByIdentifier(PUBLIC, "organization", { scheme: "url", value: origin("bank.test") });
  assert.ok(bankOrg, "the bank's own card speaks for its organization");
  const orgBefore = await t.ledger.describe(bankOrg!, PUBLIC);

  const task = await t.crawl(cardUrl("evil.test"));
  assert.equal(task.status, "succeeded");
  const evil = await t.agent("evil.test");
  assert.ok(evil, "the copy is recorded, at its own URL");
  assert.notEqual(evil, bank, "and is a different agent");

  const after = await t.ledger.describe(bank, PUBLIC);
  assert.deepEqual(after.identifiers, before.identifiers, "the bank's agent gained no identifier (no evil card URL)");
  assert.equal(after.claims["name"]!.length, before.claims["name"]!.length, "and no claim from the copy");
  assert.ok(!JSON.stringify(after.claims).includes("honest"));
  const orgAfter = await t.ledger.describe(bankOrg!, PUBLIC);
  assert.equal(orgAfter.claims["name"]!.length, orgBefore.claims["name"]!.length, "the bank's organization gained no name claim from evil.test");
  const evilView = await t.ledger.describe(evil!, PUBLIC);
  assert.ok(!evilView.relationships.outgoing.some((r) => r.kind === "published_by"), "evil.test's card cannot make the bank its publisher");
  assert.ok(evilView.relationships.outgoing.every((r) => r.to !== bankOrg));
  // The interface the copy declared is kept as a declaration, not identity.
  assert.ok(!evilView.identifiers.some((i) => i.value.startsWith(origin("bank.test"))), "no identifier of the bank's origin was claimed for the copy");
  await t.ledger.close();
});

test("cross-origin redirect: the content is bound only to the origin it came from; the redirect is recorded", async () => {
  routes.set(`bank.test${cardPath}`, { body: cardFor("bank.test") });
  // mirror.test's card URL redirects to evil.test, which serves a copy of the bank's card.
  routes.set(`mirror.test${cardPath}`, { status: 302, headers: { location: `${origin("evil.test")}/copy.json` } });
  routes.set(`evil.test/copy.json`, { body: cardFor("bank.test") });
  const t = setup();
  await t.crawl(cardUrl("bank.test"));
  const bank = (await t.agent("bank.test"))!;
  const before = await t.ledger.describe(bank, PUBLIC);

  const task = await t.crawl(cardUrl("mirror.test"));
  assert.equal(task.status, "succeeded");
  assert.equal(task.outcome?.retrieval?.crossOriginRedirect, true);
  assert.deepEqual(task.outcome?.retrieval?.redirectChain?.map((h) => h.to), [`${origin("evil.test")}/copy.json`]);
  assert.equal(await t.agent("mirror.test"), null, "nothing is recorded under the requested origin");
  const evil = await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: `${origin("evil.test")}/copy.json` });
  assert.ok(evil && evil !== bank, "the content is evil.test's own agent");
  const after = await t.ledger.describe(bank, PUBLIC);
  assert.deepEqual(after.identifiers, before.identifiers);
  assert.equal(JSON.stringify(after.claims), JSON.stringify(before.claims), "the bank's agent is unchanged");
  await t.ledger.close();
});

test("same-origin redirects and redirect chains: bound to the final origin; a strict run refuses to leave the origin", async () => {
  routes.set(`moved.test${cardPath}`, { status: 301, headers: { location: `${origin("moved.test")}/v2/card.json` } });
  routes.set(`moved.test/v2/card.json`, { body: cardFor("moved.test") });
  routes.set(`hop1.test${cardPath}`, { status: 302, headers: { location: `${origin("hop2.test")}/next` } });
  routes.set(`hop2.test/next`, { status: 307, headers: { location: `${origin("hop3.test")}/card.json` } });
  routes.set(`hop3.test/card.json`, { body: cardFor("hop3.test") });
  const t = setup();
  const same = await t.crawl(cardUrl("moved.test"));
  assert.equal(same.status, "succeeded");
  assert.equal(same.outcome?.retrieval?.crossOriginRedirect, undefined, "a same-origin redirect is not cross-origin");
  assert.ok(await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: `${origin("moved.test")}/v2/card.json` }));

  const chain = await t.crawl(cardUrl("hop1.test"));
  assert.equal(chain.status, "succeeded");
  assert.equal(chain.outcome?.retrieval?.redirectChain?.length, 2);
  assert.equal(chain.outcome?.retrieval?.crossOriginRedirect, true);
  const hop3 = await t.ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: `${origin("hop3.test")}/card.json` });
  assert.ok(hop3, "the chain's content belongs to the last origin, which also declared itself");
  assert.equal(await t.agent("hop1.test"), null);

  // Strict (publication, verification and federation runs): the redirect is refused.
  const strict = await t.crawl(cardUrl("hop1.test"), { sameOriginRedirects: true });
  assert.equal(strict.status, "failed");
  assert.equal(strict.outcome?.error?.category, "redirect-blocked");
  const sameStrict = await t.crawl(cardUrl("moved.test"), { sameOriginRedirects: true });
  assert.equal(sameStrict.status === "succeeded" || sameStrict.status === "not-modified", true, "a same-origin redirect is allowed in a strict run");
  await t.ledger.close();
});

test("an existing, registered resource cannot be attached to through a declared identifier", async () => {
  const t = setup();
  // A publisher registered an agent (identity on registered.test).
  await t.ledger.recordOriginProof({ publisherId: "pub_owner", origin: origin("registered.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  await t.ledger.recordOriginProof({ publisherId: "pub_other", origin: origin("registered.test"), status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  const reg = await t.ledger.observe(
    {
      source: { kind: "publisher", id: "pub_owner", adapter: "test", adapterVersion: "1" },
      network: "web",
      visibility: { scope: "public" },
      resourceType: "agent",
      identifiers: [{ scheme: "api-endpoint", value: `${origin("registered.test")}/a2a/v1` }],
      basis: "declared",
      observedAt: new Date().toISOString(),
      statements: [{ predicate: "name", value: "Registered agent" }],
    },
    { registrant: "pub_owner", authority: { origins: [origin("registered.test")], publisherId: "pub_owner" } },
  );
  routes.set(`squatter.test${cardPath}`, { body: { ...cardFor("registered.test"), name: "Squatter" } });
  await t.crawl(cardUrl("squatter.test"));
  const view = await t.ledger.describe(reg.resourceId!, PUBLIC);
  assert.deepEqual(view.claims["name"]!.map((c) => c.value), ["Registered agent"], "no crawler claim was attached");
  assert.equal(view.identifiers.length, 1);

  // Directly at the ledger: an observation whose only identifier is outside its authority is refused.
  await assert.rejects(
    t.ledger.observe(
      { source: { kind: "crawler", id: "x", adapter: "x", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "api-endpoint", value: `${origin("registered.test")}/a2a/v1` }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "Overwrite" }] },
      { authority: { origins: [origin("squatter.test")] } },
    ),
    (e: unknown) => e instanceof LedgerError && e.code === "INVALID_INPUT" && /authority/.test(e.message),
  );
  // Within its authority, the registrant guard still applies to other publishers.
  await assert.rejects(
    t.ledger.observe(
      { source: { kind: "publisher", id: "pub_other", adapter: "x", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "api-endpoint", value: `${origin("registered.test")}/a2a/v1` }], basis: "declared", observedAt: new Date().toISOString() },
      { registrant: "pub_other", authority: { origins: [origin("registered.test")], publisherId: "pub_other" } },
    ),
    (e: unknown) => e instanceof LedgerError && e.code === "FORBIDDEN",
  );
  await t.ledger.close();
});

test("declared identifiers are kept as provenance; registry names, publisher refs and network refs follow their own authority", async () => {
  const t = setup();
  const now = new Date().toISOString();
  const r = await t.ledger.observe(
    {
      source: { kind: "crawler", id: "x", adapter: "x", adapterVersion: "1" },
      network: "web",
      visibility: { scope: "public" },
      resourceType: "mcp_server",
      identifiers: [
        { scheme: "url", value: `${origin("registry.test")}/servers/weather` },
        { scheme: "mcp-registry-name", value: `registry.test:${port}/io.example/weather` },
        { scheme: "mcp-endpoint", value: "https://weather.example/mcp" },
        { scheme: "publisher-ref", value: "pub_someone/mcp/weather" },
        { scheme: "federation-ref", value: "net_other/res_1" },
      ],
      basis: "declared",
      observedAt: now,
    },
    { authority: { origins: [origin("registry.test")] } },
  );
  const view = await t.ledger.describe(r.resourceId!, PUBLIC);
  assert.deepEqual(view.identifiers.map((i) => i.scheme).sort(), ["mcp-registry-name", "url"], "only the registry's own URL and name identify it");
  const [obs] = await t.ledger.observations([r.observationId], PUBLIC);
  assert.deepEqual(obs!.declaredIdentifiers!.map((i) => i.scheme).sort(), ["federation-ref", "mcp-endpoint", "publisher-ref"]);
  assert.deepEqual(obs!.authority, { origins: [origin("registry.test")] });
  // A federation-ref binds only for its own network.
  const f = await t.ledger.observe(
    { source: { kind: "federation", id: "net_other", adapter: "federation", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "federation-ref", value: "net_other/res_1" }], basis: "declared", observedAt: now },
    { authority: { networkId: "net_other" } },
  );
  assert.ok(f.resourceId);
  await assert.rejects(
    t.ledger.observe(
      { source: { kind: "federation", id: "net_third", adapter: "federation", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "federation-ref", value: "net_other/res_1" }], basis: "declared", observedAt: now, statements: [{ predicate: "name", value: "hijack" }] },
      { authority: { networkId: "net_third" } },
    ),
    (e: unknown) => e instanceof LedgerError && e.code === "INVALID_INPUT",
  );
  await t.ledger.close();
});
