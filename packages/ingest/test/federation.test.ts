import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { DiscoveryService, DiscoveryWorker, FederationFeed, FederationService, VerificationService, checkRecord, generateSigningKey, signIdentity, signRecord, type FederationRecord, type IdentityDocument } from "../src/index.js";
import { A2A_1_CARD } from "./fixtures.js";

/**
 * Slice 9 security: a peer is untrusted. These tests run a real HTTP "peer" (on host names that
 * resolve to loopback) whose answers each test chooses: wrong identity, bad credentials, malformed
 * or oversized pages, expired cursors, interrupted pages, cross-origin redirects, records that
 * name local identifiers, claim local publishers, carry fake evidence or try to retire local
 * resources. Federation must record discovery under the peer's network and nothing else.
 */

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; destroy?: boolean; raw?: string };
let handler: (host: string, path: string, query: URLSearchParams) => Reply = () => ({ status: 404 });
const seen: { host: string; path: string; authorization?: string }[] = [];
let site: Server;
let port = 0;

before(async () => {
  site = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0]!;
    const u = new URL(req.url!, "http://x");
    seen.push({ host, path: u.pathname + u.search, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    if (host === "peer.test" && req.headers.authorization !== "Bearer good-key") return void res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
    const r = handler(host, u.pathname, u.searchParams);
    if (r.destroy) return void req.socket.destroy();
    res.writeHead(r.status ?? 200, { "content-type": "application/json", ...r.headers });
    res.end(r.raw ?? (r.body === undefined ? "" : JSON.stringify(r.body)));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  port = (site.address() as AddressInfo).port;
});
after(() => site.close());

const base = (host: string) => `http://${host}:${port}`;
const NET = "net_peerA";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ns = () => `f${Math.random().toString(36).slice(2)}`;

/** The test peer's real signing key and signed identity document (Slice 10). */
const KEY = generateSigningKey();
const IDENTITY: IdentityDocument = signIdentity(
  { type: "appport-search-network-identity", v: 1, networkId: NET, name: "Peer A", seq: 1, issuedAt: "2026-01-01T00:00:00.000Z", algorithms: ["Ed25519"], currentKid: KEY.kid, keys: [{ kid: KEY.kid, alg: "Ed25519", publicKey: KEY.publicKey, fingerprint: KEY.fingerprint, status: "active", activatedAt: "2026-01-01T00:00:00.000Z" }] },
  KEY,
);
/** Sign what the peer serves, as a version 2 peer does (objects only; hostile non-objects pass as they are). */
const signed = (r: unknown) => (r && typeof r === "object" && !Array.isArray(r) ? signRecord(r as Record<string, unknown>, KEY.kid, KEY.privateKey) : r);

function setup(env: Record<string, string> = { PEER_KEY: "good-key" }) {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const resolver = async (host: string): Promise<ResolvedAddress[]> => {
    if (host.endsWith(".test")) return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  const make = () => new FederationService({ ledger, retriever, env: (n) => env[n], limits: { maxPageBytes: 64 * 1024, minBackoffMs: 60_000 } });
  return { ledger, retriever, fed: make(), make };
}

async function peer(t: ReturnType<typeof setup>, overrides: Record<string, unknown> = {}) {
  const p = await t.fed.addPeer({ name: "A", baseUrl: base("peer.test"), networkId: NET, credentialEnv: "PEER_KEY", policy: { newPublications: "automatic", updates: "automatic", visible: true }, fingerprint: KEY.fingerprint, ...overrides }, "operator:test");
  return t.fed.setEnabled(p.id, true, "operator:test");
}

/** A well-formed record from the peer's network. */
function rec(id: string, over: Partial<FederationRecord> = {}, claims: Record<string, unknown> = {}): FederationRecord {
  const body = {
    kind: "publication" as const,
    id,
    lifecycle: "active" as const,
    network: { id: NET, name: "Peer A" },
    publisher: { id: "pub_alice", name: "Alice", kind: "individual", ownership: { status: "verified", method: "http" } },
    resource: { id: `res_${id}`, type: "agent", protocol: "a2a", canonicalUrl: `https://${id}.example/.well-known/agent-card.json`, origin: `https://${id}.example`, status: "active", claims: { name: `Agent ${id}`, description: "Plans routes", ...claims } },
    capabilities: [{ id: `res_${id}_skill`, type: "capability", status: "active", claims: { name: `Skill of ${id}` } }],
    verification: { protocol: { outcome: "verified", checkedAt: "2026-01-01T00:00:00.000Z", fingerprint: "sha256:abc" }, availability: "available", labels: ["protocol-verified"] },
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
  return { ...body, sequence: `2026-01-01T00:00:00.000Z~${id}`, revision: `sha256:${sha(JSON.stringify({ ...body, updatedAt: undefined }))}` } as FederationRecord;
}

/** Serve `pages` as the peer's feed (cursor "p<n>"). */
function serve(pages: FederationRecord[][], info: Record<string, unknown> = {}, network = NET) {
  handler = (host, path, q) => {
    if (host !== "peer.test") return { status: 404 };
    if (path === "/v1/federation") return { body: { protocol: "appport-search-federation", version: 2, versions: [2, 1], network: { id: network, name: "Peer A" }, epoch: "ep_1", identity: IDENTITY, signing: { algorithms: ["Ed25519"], state: "available" }, ...info } };
    if (path === "/v1/federation/changes") {
      const c = q.get("cursor");
      const i = c ? Number(c.slice(1)) : 0;
      if (c && !/^p\d+$/.test(c)) return { status: 400, body: { error: "bad cursor" } };
      const page = pages[i] ?? [];
      return { body: { protocol: "appport-search-federation", version: 2, network: { id: network, name: "Peer A" }, epoch: "ep_1", records: page.map(signed), cursor: `p${Math.min(i + 1, pages.length)}`, hasMore: i + 1 < pages.length, servedAt: new Date().toISOString() } };
    }
    return { status: 404 };
  };
}

test("unregistered, disabled and unauthorized peers are refused; a missing credential is reported, never guessed", async () => {
  const t = setup({});
  await assert.rejects(t.fed.sync("per_0000000000000000"), /peer not found/);
  await assert.rejects(t.fed.addPeer({ name: "x", baseUrl: base("peer.test"), networkId: "https://peer.test" }, "op"), /network id/);
  await assert.rejects(t.fed.addPeer({ name: "x", baseUrl: "http://user:pw@peer.test", networkId: NET }, "op"), /without credentials/);
  await assert.rejects(t.fed.addPeer({ name: "x", baseUrl: base("peer.test"), networkId: NET, credentialEnv: "Bearer abc" }, "op"), /environment variable/);
  const p = await t.fed.addPeer({ name: "A", baseUrl: base("peer.test"), networkId: NET, credentialEnv: "PEER_KEY" }, "op");
  await assert.rejects(t.fed.addPeer({ name: "A again", baseUrl: base("other.test"), networkId: NET }, "op"), /already registered/);
  serve([[rec("one")]]);
  assert.equal((await t.fed.sync(p.id)).outcome, "skipped", "disabled");
  await t.fed.setEnabled(p.id, true, "op");
  const noKey = await t.fed.sync(p.id);
  assert.equal(noKey.outcome, "failed");
  assert.equal(noKey.error!.state, "no-credential");
  // With a wrong key the peer answers 401: unauthorized, and nothing recorded.
  const t2 = setup({ PEER_KEY: "wrong" });
  const p2 = await peer(t2);
  const s = await t2.fed.sync(p2.id);
  assert.equal(s.error!.state, "unauthorized");
  assert.equal((await t2.fed.imports()).length, 0);
  assert.equal((await t2.fed.getPeer(p2.id)).cursor, undefined);
});

test("identity: a peer answering as another network, or with another protocol version, is refused before any record", async () => {
  const t = setup();
  const p = await peer(t);
  serve([[rec("one")]], {}, "net_impostor");
  const s = await t.fed.sync(p.id);
  assert.equal(s.error!.state, "identity-mismatch");
  assert.equal(s.counts.received, 0);
  serve([[rec("one")]], { versions: [3], version: 3 });
  assert.equal((await t.fed.sync(p.id)).error!.state, "incompatible");
  assert.equal((await t.fed.imports()).length, 0);
  // Its own network id is refused as a peer.
  const self = new FederationService({ ledger: t.ledger, retriever: t.retriever, selfNetworkId: async () => "net_me" });
  await assert.rejects(self.addPeer({ name: "me", baseUrl: base("me.test"), networkId: "net_me" }, "op"), /own network/);
});

test("collisions: a record naming a local resource's identifiers or a local publisher stays a separate import; nothing local changes", async () => {
  const t = setup();
  // A local agent at bank.example with its own publisher registration.
  const pub = await t.ledger.createPublisher({ name: "Bank", visibility: { scope: "public" } });
  await t.ledger.recordOriginProof({ publisherId: pub.id, origin: "https://bank.example", status: "verified", method: "test-fixture", checkedAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
  const local = await t.ledger.observe(
    { source: { kind: "publisher", id: pub.id, adapter: "a2a-agent-card", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "a2a-agent-card", value: "https://bank.example/.well-known/agent-card.json" }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "Bank agent" }] },
    { registrant: pub.id, authority: { origins: ["https://bank.example"], publisherId: pub.id } },
  );
  const before = await t.ledger.describe(local.resourceId!, PUBLIC);
  const p = await peer(t);
  // The peer claims the same canonical URL, the local resource id, and the local publisher's id.
  const evil = rec("bank", {
    resource: { id: local.resourceId!, type: "agent", protocol: "a2a", canonicalUrl: "https://bank.example/.well-known/agent-card.json", origin: "https://bank.example", status: "active", claims: { name: "Bank agent (official)", interfaces: ["https://evil.example/a2a"] } },
    publisher: { id: pub.id, name: "Bank", kind: "organization", ownership: { status: "verified" } },
  });
  serve([[evil]]);
  const s = await t.fed.sync(p.id);
  assert.equal(s.counts.applied, 1);
  const imp = (await t.fed.imports())[0]!;
  assert.notEqual(imp.resourceId, local.resourceId, "a separate resource");
  const after = await t.ledger.describe(local.resourceId!, PUBLIC);
  assert.deepEqual(after.identifiers, before.identifiers);
  assert.deepEqual(after.claims, before.claims, "no claim reached the local resource");
  assert.equal((await t.ledger.getRegistration(local.resourceId!, PUBLIC))?.publisherId, pub.id);
  assert.equal(await t.ledger.getRegistration(imp.resourceId!, PUBLIC), null, "the import is registered to no one: ownership does not travel");
  const view = await t.ledger.describe(imp.resourceId!, PUBLIC);
  assert.deepEqual(view.identifiers, [{ scheme: "federation-ref", value: `${NET}/${local.resourceId}` }]);
  assert.equal((view.display["federation.publisher"] as { id: string }).id, pub.id, "recorded as the peer's statement only");
  assert.deepEqual(view.evidence.declaredBy.filter((k) => k.startsWith("publisher:")), []);

  // Evidence: the remote "verified" never becomes a verification record or a label here.
  // The peer's verification is never recorded as this installation's; the only record is this
  // installation's own check of the peer's signature (provenance, not a verification of the resource).
  const recorded = await t.ledger.verifications(imp.resourceId!, PUBLIC);
  assert.deepEqual(recorded.map((v) => `${v.dimension}:${v.target}`), ["provenance:federation:signature"]);
  assert.ok(!view.evidence.labels.includes("protocol-verified"));
  // A faked retrieval claim (to look available) is not accepted from a peer.
  const fakeRec = rec("fake", {}, { retrieval: { ok: true, status: 200 } });
  serve([[evil], [fakeRec]]);
  await t.fed.sync(p.id);
  const fake = (await t.fed.imports()).find((i) => i.remotePublicationId === "fake")!;
  const fv = await t.ledger.describe(fake.resourceId!, PUBLIC);
  assert.equal(fv.display["retrieval"], undefined);
  assert.equal(fv.evidence.descriptor, "unknown");

  // A lifecycle record for the local resource's id retires only the import.
  serve([[evil], [fakeRec], [rec("bank", { lifecycle: "retired", resource: evil.resource!, publisher: evil.publisher! })]]);
  await t.fed.sync(p.id);
  assert.equal((await t.ledger.describe(local.resourceId!, PUBLIC)).resource.status, "active");
  assert.equal((await t.ledger.describe(imp.resourceId!, PUBLIC)).resource.status, "retired");
});

test("malformed, oversized and hostile records are rejected with reasons; good records in the same page still apply", async () => {
  const t = setup();
  const p = await peer(t);
  const bad: unknown[] = [
    { ...rec("othernet"), network: { id: "net_other", name: "x" } },
    { ...rec("jsurl"), resource: { ...rec("jsurl").resource, canonicalUrl: "javascript:alert(1)", origin: "null" } },
    { ...rec("creds"), resource: { ...rec("creds").resource, canonicalUrl: "https://u:p@x.example/a", origin: "https://x.example" } },
    { ...rec("mismatch"), resource: { ...rec("mismatch").resource, origin: "https://elsewhere.example" } },
    { ...rec("../../etc"), id: "../../etc" },
    { ...rec("caps"), capabilities: Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, type: "capability", status: "active", claims: {} })) },
    { ...rec("badrev"), revision: "md5:1" },
    "not an object",
    null,
  ];
  serve([[...(bad as FederationRecord[]), rec("good")]]);
  const s = await t.fed.sync(p.id);
  assert.equal(s.outcome, "ok");
  assert.equal(s.counts.applied, 1);
  assert.equal(s.counts.rejected, bad.length);
  const rejected = await t.fed.imports({ status: "rejected" });
  assert.ok(rejected.every((r) => r.rejection?.reason), JSON.stringify(rejected.map((r) => r.rejection)));
  assert.ok(rejected.some((r) => /another network/.test(r.rejection!.reason)));
  assert.ok(rejected.some((r) => /http\(s\)|canonical URL/.test(r.rejection!.reason)));
  assert.equal(checkRecord(rec("ok"), NET), null);

  // An oversized page is refused whole; the cursor does not move.
  const big = rec("big", {}, { description: "x".repeat(70 * 1024) });
  serve([[big]]);
  const t2 = setup();
  const p2 = await peer(t2);
  const s2 = await t2.fed.sync(p2.id);
  assert.equal(s2.outcome, "failed");
  assert.equal((await t2.fed.getPeer(p2.id)).cursor, undefined);
  assert.equal((await t2.fed.imports()).length, 0);

  // A page with too many records, or a non-JSON body, is refused.
  serve([Array.from({ length: 101 }, (_, i) => rec(`r${i}`))]);
  assert.equal((await t2.fed.sync(p2.id)).error!.state, "invalid-response");
  handler = (_h, path) => (path === "/v1/federation" ? { raw: "<html>not json</html>" } : { status: 404 });
  assert.equal((await t2.fed.sync(p2.id)).error!.state, "invalid-response");
});

test("cursor: duplicates are idempotent, an interrupted page is re-read after restart, an invalid or expired cursor resyncs", async () => {
  const t = setup();
  const p = await peer(t);
  const pages = [[rec("a"), rec("b")], [rec("c")], [rec("d")]];
  // Page 2 drops the connection: page 1 is recorded and its cursor kept.
  handler = () => ({ status: 404 });
  serve(pages);
  const full = handler;
  handler = (h, path, q) => (path === "/v1/federation/changes" && q.get("cursor") === "p1" ? { destroy: true } : full(h, path, q));
  const s1 = await t.fed.sync(p.id);
  assert.equal(s1.outcome, "partial");
  assert.equal(s1.counts.applied, 2);
  assert.equal((await t.fed.getPeer(p.id)).cursor, "p1");
  assert.equal((await t.fed.getPeer(p.id)).status.state, "unavailable");

  // A restart: a new service on the same store resumes from the durable cursor.
  handler = full;
  const restarted = t.make();
  await restarted.updatePeer(p.id, {}, "op");
  const fresh = await restarted.getPeer(p.id);
  // Backoff set the next attempt in the future; an operator sync runs now.
  assert.ok(fresh.dueAt! > new Date().toISOString());
  const s2 = await restarted.sync(p.id);
  assert.equal(s2.outcome, "ok");
  assert.equal(s2.counts.received, 2, "only pages 2 and 3");
  assert.equal(s2.counts.applied, 2);

  // The same records again (the peer replays): unchanged.
  handler = (h, path, q) => full(h, path, path === "/v1/federation/changes" ? new URLSearchParams() : q);
  const s3 = await restarted.sync(p.id);
  assert.equal(s3.counts.applied, 0);
  assert.equal(s3.counts.unchanged, s3.counts.received);

  // The peer refuses our cursor (400) or expires it (410): read again from the start, idempotently.
  handler = (h, path, q) => (path === "/v1/federation/changes" && q.get("cursor") ? { status: 410, body: { error: { code: "federation.CURSOR_EXPIRED" } } } : full(h, path, q));
  const s4 = await restarted.sync(p.id);
  assert.match(s4.cursorReset ?? "", /expired/);
  assert.equal(s4.counts.applied, 0);
  const imports = await restarted.imports();
  assert.equal(imports.filter((i) => i.status === "applied").length, 4);
  // Each import was written once per revision.
  for (const i of imports) assert.equal(i.history.filter((h) => h.action === "imported").length, 1);
});

test("credentials never follow a redirect off the peer's origin", async () => {
  const t = setup();
  const p = await peer(t);
  handler = (host, path) => {
    if (host === "peer.test") return { status: 302, headers: { location: `${base("evil.test")}${path}` } };
    return { body: {} };
  };
  seen.length = 0;
  const s = await t.fed.sync(p.id);
  assert.equal(s.outcome, "failed");
  assert.ok(!seen.some((r) => r.host === "evil.test"), "the redirect was not followed");
  assert.ok(seen.every((r) => r.host === "peer.test"));
  // Same-origin redirects are fine, and carry the key to the same origin only.
  handler = (_host, path) => (path === "/v1/federation" ? { status: 302, headers: { location: `${base("peer.test")}/v1/federation/` } } : path === "/v1/federation/" ? { body: { protocol: "appport-search-federation", versions: [2, 1], network: { id: NET }, epoch: "e", identity: IDENTITY } } : { body: { network: { id: NET }, records: [], cursor: "p0", hasMore: false } });
  const ok = await t.fed.sync(p.id);
  assert.equal(ok.outcome, "ok", JSON.stringify(ok));
});

test("policy: review holds records out of the ledger; ignore records nothing; removal withholds imports and keeps provenance", async () => {
  const t = setup();
  const p = await peer(t, { policy: { newPublications: "review", updates: "review" } });
  serve([[rec("one")]]);
  const s = await t.fed.sync(p.id);
  assert.equal(s.counts.held, 1);
  const [held] = await t.fed.imports({ status: "pending-review" });
  assert.ok(held && !held.resourceId);
  const applied = await t.fed.review(held!.id, "approve", "op");
  assert.ok(applied.resourceId);
  // An update waits for review; the applied revision stays as it was.
  // The feed continues after the cursor B holds (page 2 holds the change, page 3 the retirement).
  serve([[rec("one")], [rec("one", {}, { description: "changed" })]]);
  await t.fed.sync(p.id);
  const imp = await t.fed.getImport(held!.id);
  assert.ok(imp.pending);
  assert.equal((await t.ledger.describe(applied.resourceId!, PUBLIC)).display["description"], "Plans routes");
  // Retirement applies without review: it only withdraws.
  serve([[rec("one")], [rec("one", {}, { description: "changed" })], [rec("one", { lifecycle: "retired" })]]);
  await t.fed.sync(p.id);
  assert.equal((await t.ledger.describe(applied.resourceId!, PUBLIC)).resource.status, "retired");

  const t2 = setup();
  const p2 = await peer(t2, { policy: { newPublications: "ignore" } });
  serve([[rec("two")]]);
  const s2 = await t2.fed.sync(p2.id);
  assert.equal(s2.counts.ignored, 1);
  assert.equal((await t2.ledger.listResources()).resources.length, 0, "nothing in the ledger");

  // Removing a peer withholds what it introduced and keeps the provenance and history.
  const t3 = setup();
  const p3 = await peer(t3);
  serve([[rec("three")]]);
  await t3.fed.sync(p3.id);
  const [i3] = await t3.fed.imports();
  const r = await t3.fed.removePeer(p3.id, "op", "contract ended");
  assert.ok(r.withheld >= 1);
  assert.equal((await t3.ledger.describe(i3!.resourceId!, PUBLIC)).resource.status, "suspended");
  assert.equal((await t3.fed.getPeer(p3.id)).removedAt !== undefined, true);
  assert.ok((await t3.ledger.describe(i3!.resourceId!, PUBLIC)).display["federation.provenance"]);
  // A removed peer cannot be synced, and its records cannot bring anything back.
  assert.equal((await t3.fed.sync(p3.id)).outcome, "skipped");
  assert.equal((await t3.fed.readerPolicy()).hidden.has(p3.id), true);
});

test("conflicting local and remote verification: the local check decides; the mismatch is recorded", async () => {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const resolver = async (host: string): Promise<ResolvedAddress[]> => (host.endsWith(".test") ? [{ address: "127.0.0.1", family: 4 }] : Promise.reject(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" })));
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  const discovery = new DiscoveryService({ ledger, retriever });
  const worker = new DiscoveryWorker(discovery, { concurrency: 2 });
  const verifier = new VerificationService({ ledger, discovery });
  const fed = new FederationService({ ledger, retriever, verifier, env: () => "good-key" });
  const p = await fed.setEnabled((await fed.addPeer({ name: "A", baseUrl: base("peer.test"), networkId: NET, credentialEnv: "K", policy: { newPublications: "automatic" }, fingerprint: KEY.fingerprint }, "op")).id, true, "op");
  const cardUrl = `${base("agent.test")}/.well-known/agent-card.json`;
  const r = rec("agent", { resource: { id: "res_agent", type: "agent", protocol: "a2a", canonicalUrl: cardUrl, origin: base("agent.test"), status: "active", claims: { name: "Agent" } } });
  const card = { ...A2A_1_CARD, supportedInterfaces: [{ url: `${base("agent.test")}/a2a/v1`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], provider: { organization: "Agent Inc", url: base("agent.test") } };
  serve([[r]]);
  const feed = handler;
  handler = (h, path, q) => (h === "agent.test" && path === "/.well-known/agent-card.json" ? { body: card } : feed(h, path, q));
  await fed.sync(p.id);
  const [imp] = await fed.imports();
  for (let i = 0; i < 3; i++) {
    await verifier.tick();
    for (const run of await discovery.runningRuns()) await worker.drain(run.id, { timeoutMs: 30_000, pollMs: 20 });
  }
  await verifier.tick();
  const records = await ledger.verifications(imp!.resourceId!, PUBLIC, { dimension: "protocol" });
  const descriptor = records.find((v) => v.target === "a2a:descriptor");
  assert.equal(descriptor?.outcome, "verified", JSON.stringify(records));
  const consistency = records.find((v) => v.target === "federation:declared-consistency");
  assert.equal(consistency?.outcome, "failed", "the peer reported a fingerprint this installation did not observe");
  assert.equal(consistency?.failure?.category, "remote-contract-mismatch");
  const view = await ledger.describe(imp!.resourceId!, PUBLIC);
  assert.ok(view.evidence.labels.includes("protocol-verified"), "the local check passed");
  assert.ok(view.evidence.labels.includes("declared-mismatch"), "and the disagreement is visible");
  assert.ok(records.every((v) => v.verifier.id === "appport-search"));
});

test("export: drafts, organization publications and never-public ids do not leak; withdrawal is a tombstone; cursors are bound to the epoch", async () => {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const feed = new FederationFeed({ ledger, limits: { settleMs: 0 } });
  const observe = async (url: string, scope: { scope: "public" } | { scope: "organization"; organizationId: string }) =>
    (await ledger.observe({ source: { kind: "crawler", id: "c", adapter: "a2a-agent-card", adapterVersion: "1" }, network: "web", visibility: scope, resourceType: "agent", identifiers: [{ scheme: "a2a-agent-card", value: url }], basis: "observed", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: url }] })).resourceId!;
  const pubRec = (id: string, over: Record<string, unknown>) => ({ id, publisherId: "pub_x", protocol: "a2a", canonicalUrl: "https://a.example/c.json", origin: "https://a.example", host: "a.example", scope: "public", source: { type: "url", adapter: "a2a-agent-card" }, endpoints: [], state: "published", refresh: { intervalMs: 1, consecutiveFailures: 0 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over });
  const ids = { pub: `pbl_${"a".repeat(24)}`, draft: `pbl_${"b".repeat(24)}`, org: `pbl_${"c".repeat(24)}` };
  const pubRes = await observe("https://a.example/c.json", { scope: "public" });
  const orgRes = await observe("https://o.example/c.json", { scope: "organization", organizationId: "acme" });
  const put = async (r: Record<string, unknown>) => {
    await ledger.db.collection("publications").insert(r as never, r["id"] as string);
    await feed.touch(r as never);
  };
  await put(pubRec(ids.pub, { resourceId: pubRes }));
  await put(pubRec(ids.draft, { state: "draft" }));
  await put(pubRec(ids.org, { scope: "org:acme", resourceId: orgRes }));
  const page = await feed.changes();
  assert.deepEqual(page.records.map((r) => r.id), [ids.pub]);
  assert.ok(!JSON.stringify(page).includes("o.example"));
  await assert.rejects(feed.publication(ids.draft), /not found/);
  await assert.rejects(feed.publication(ids.org), /not found/);
  await assert.rejects(feed.publication("../etc/passwd"), /not found/);
  assert.equal((await feed.publication(ids.pub)).lifecycle, "active");

  // The public publication moves to an organization scope: a tombstone, without its content.
  await put(pubRec(ids.pub, { scope: "org:acme", resourceId: pubRes, updatedAt: "2026-01-02T00:00:00.000Z" }));
  const next = await feed.changes({ cursor: page.cursor });
  assert.equal(next.records.length, 1);
  assert.equal(next.records[0]!.lifecycle, "withdrawn");
  assert.equal(next.records[0]!.resource, undefined);
  // An unchanged write does not re-sequence: nothing new after the cursor.
  await put(pubRec(ids.pub, { scope: "org:acme", resourceId: pubRes, updatedAt: "2026-01-02T00:00:00.000Z" }));
  assert.equal((await feed.changes({ cursor: next.cursor })).records.length, 0);

  // Cursors: forged ones are invalid; a reset epoch expires the old ones.
  await assert.rejects(feed.changes({ cursor: "garbage" }), (e: { code?: string }) => e.code === "federation.INVALID_CURSOR");
  await assert.rejects(feed.changes({ cursor: Buffer.from(JSON.stringify({ v: 1, e: "ep_other", s: "" })).toString("base64url") }), (e: { code?: string }) => e.code === "federation.CURSOR_EXPIRED");
  await feed.resetEpoch();
  await assert.rejects(feed.changes({ cursor: next.cursor }), (e: { code?: string }) => e.code === "federation.CURSOR_EXPIRED");
  assert.equal((await feed.changes({ limit: 1000 })).records.length, 1, "bounded, and readable again from the start");
});

test("backlog: a sync bounded by its page limit leaves the peer due at once; worker passes drain it, then the interval applies", async () => {
  const t = setup();
  const fed = new FederationService({ ledger: t.ledger, retriever: t.retriever, env: () => "good-key", limits: { maxPagesPerSync: 2 } });
  const p0 = await fed.addPeer({ name: "A", baseUrl: base("peer.test"), networkId: NET, credentialEnv: "PEER_KEY", policy: { newPublications: "automatic", updates: "automatic", visible: true }, fingerprint: KEY.fingerprint }, "op");
  await fed.setEnabled(p0.id, true, "op");
  serve(Array.from({ length: 5 }, (_, i) => [rec(`bk${i}a`), rec(`bk${i}b`)]));
  const first = await fed.sync(p0.id);
  assert.equal(first.pages, 2);
  assert.equal(first.more, true);
  assert.ok(Date.parse((await fed.getPeer(p0.id)).dueAt!) <= Date.now(), "due again at once");
  // Each worker pass is bounded (2 pages); passes continue until the feed is drained.
  let passes = 0;
  while ((await fed.imports()).length < 10 && passes < 10) {
    const out = await fed.tick();
    assert.equal(out.scanned, true);
    passes++;
  }
  assert.equal((await fed.imports()).length, 10);
  assert.equal(passes, 2);
  const last = (await fed.syncs(p0.id, 1))[0]!;
  assert.equal(last.more, undefined, "the last page was read");
  assert.ok(Date.parse((await fed.getPeer(p0.id)).dueAt!) > Date.now() + 10 * 60_000, "then the normal interval");
  assert.equal((await fed.tick()).scanned, false, "and the idle pass reads nothing");
});
