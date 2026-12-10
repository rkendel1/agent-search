import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceLedger, type Viewer } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import {
  FederationFeed,
  FederationService,
  FileKeyCustody,
  MemoryKeyCustody,
  checkIdentityDocument,
  classifySignature,
  evaluateIdentity,
  generateSigningKey,
  signIdentity,
  signRecord,
  NEW_TRUST,
  type FederationRecord,
  type IdentityDocument,
} from "../src/index.js";

/**
 * Slice 10 security: provenance must be independently verifiable. Peer A is a real FederationFeed
 * with its own ledger and key custody (its identity document, rotation, retirement, compromise and
 * recovery are A's real operations). Records are crafted per test and signed with A's real keys,
 * or tampered with after signing. B is a real FederationService reading A over HTTP.
 */

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ns = () => `s${Math.random().toString(36).slice(2)}`;
let site: Server;
let port = 0;
type Reply = { status?: number; body?: unknown };
let handler: (path: string, q: URLSearchParams) => Promise<Reply> = async () => ({ status: 404 });

before(async () => {
  site = createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    handler(u.pathname, u.searchParams).then(
      (r) => {
        res.writeHead(r.status ?? 200, { "content-type": "application/json" });
        res.end(r.body === undefined ? "" : JSON.stringify(r.body));
      },
      (e) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
      },
    );
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  port = (site.address() as AddressInfo).port;
});
after(() => site.close());

const resolver = async (host: string): Promise<ResolvedAddress[]> => (host.endsWith(".test") ? [{ address: "127.0.0.1", family: 4 }] : Promise.reject(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" })));

/** Peer A: a real feed (identity and keys), whose served records each test decides. */
async function peerA(name = "Peer A") {
  const custody = new MemoryKeyCustody();
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const feed = new FederationFeed({ ledger, custody, networkName: name });
  const net = (await feed.network()).networkId;
  const identity = await feed.identity();
  return { custody, ledger, feed, net, fingerprint: identity.keys[0]!.fingerprint };
}
type A = Awaited<ReturnType<typeof peerA>>;

function rec(a: A, id: string, over: Partial<FederationRecord> = {}, claims: Record<string, unknown> = {}): FederationRecord {
  const body = {
    kind: "publication" as const,
    id,
    lifecycle: "active" as const,
    network: { id: a.net, name: "Peer A" },
    publisher: { id: "pub_alice", name: "Alice", kind: "individual", ownership: { status: "verified", method: "http" } },
    resource: { id: `res_${id}`, type: "agent", protocol: "a2a", canonicalUrl: `https://${id}.example/.well-known/agent-card.json`, origin: `https://${id}.example`, status: "active", claims: { name: `Agent ${id}`, ...claims } },
    capabilities: [],
    verification: { availability: "available", labels: [] },
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...over,
  };
  const { updatedAt: _u, ...forRevision } = body;
  void forRevision;
  return { ...body, sequence: `${body.updatedAt}~${id}`, revision: `sha256:${sha(JSON.stringify({ ...body, updatedAt: undefined }))}` } as FederationRecord;
}

/** Sign with A's current key (or a named kid still in A's custody). */
async function sign(a: A, r: FederationRecord, kid?: string): Promise<FederationRecord> {
  const doc = await a.feed.identity();
  const k = kid ?? doc.currentKid;
  const key = await a.custody.get(k);
  assert.ok(key, `A holds ${k}`);
  return signRecord(r as unknown as Record<string, unknown>, k, key!) as unknown as FederationRecord;
}

/** Serve `pages` (already signed or deliberately not) under A's identity. */
let generation = 0;
function serve(a: A, pages: unknown[][], opts: { versions?: number[]; identity?: unknown; omitIdentity?: boolean } = {}) {
  const gen = ++generation;
  handler = async (path, q) => {
    if (path === "/v1/federation") {
      const info = await a.feed.info().catch(() => null);
      return { body: { protocol: "appport-search-federation", version: Math.max(...(opts.versions ?? [2, 1])), versions: opts.versions ?? [2, 1], network: { id: a.net, name: "Peer A" }, epoch: "ep_1", ...(opts.omitIdentity ? {} : { identity: opts.identity ?? (await a.feed.identity()) }), ...(info?.signing ? { signing: info.signing } : {}) } };
    }
    if (path === "/v1/federation/changes") {
      // A cursor from an earlier serve() reads this one from the start.
      const c = q.get("cursor")?.split(".");
      const i = c && Number(c[0]) === gen ? Number(c[1]) : 0;
      return { body: { protocol: "appport-search-federation", version: 2, network: { id: a.net, name: "Peer A" }, epoch: "ep_1", records: pages[i] ?? [], cursor: `${gen}.${Math.min(i + 1, pages.length)}`, hasMore: i + 1 < pages.length, servedAt: new Date().toISOString() } };
    }
    return { status: 404 };
  };
}

function receiver(policy: Record<string, unknown> = {}) {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [80, 443, port], allowCidrs: ["127.0.0.1/32"] }), resolver, limits: { totalTimeoutMs: 5000 } })]);
  const make = () => new FederationService({ ledger, retriever, limits: { minBackoffMs: 60_000 } });
  return { ledger, retriever, fed: make(), make, policy: { newPublications: "automatic", updates: "automatic", visible: true, ...policy } };
}
type B = ReturnType<typeof receiver>;

async function addA(b: B, a: A, extra: { fingerprint?: string | null; policy?: Record<string, unknown> } = {}) {
  const fp = extra.fingerprint === null ? undefined : (extra.fingerprint ?? a.fingerprint);
  const p = await b.fed.addPeer({ name: "A", baseUrl: `http://peer.test:${port}`, networkId: a.net, policy: { ...b.policy, ...(extra.policy ?? {}) } as never, ...(fp ? { fingerprint: fp } : {}) }, "operator:test");
  return b.fed.setEnabled(p.id, true, "operator:test");
}

async function importFor(b: B, peerId: string, remoteId: string) {
  return (await b.fed.imports({ peerId })).find((i) => i.remotePublicationId === remoteId);
}

// ------------------------------------------------------------------ first trust

test("first trust: a fetched key is never trusted by being fetched; the operator approves it by fingerprint", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a, { fingerprint: null });
  serve(a, [[await sign(a, rec(a, "one"))]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.error?.state, "trust-pending");
  assert.equal(s.counts.received, 0, "nothing is read before trust");
  let peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.state, "pending");
  assert.equal(peer.trust!.candidate!.fingerprint, a.fingerprint, "the candidate is shown for out-of-band comparison");
  // The wrong fingerprint trusts nothing.
  await assert.rejects(b.fed.approveKey(p.id, `sha256:${"0".repeat(64)}`, "op"), /does not match/);
  assert.equal((await b.fed.getPeer(p.id)).trust!.keys.length, 0);
  await b.fed.approveKey(p.id, a.fingerprint, "op");
  peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.state, "trusted");
  assert.equal(peer.trust!.keys[0]!.source, "operator-approved");
  const ok = await b.fed.sync(p.id);
  assert.equal(ok.outcome, "ok", JSON.stringify(ok));
  assert.equal(ok.counts.applied, 1);

  // A fingerprint given at registration that does not match: pending, not trusted.
  const b2 = receiver();
  const p2 = await addA(b2, a, { fingerprint: `sha256:${"a".repeat(64)}` });
  const s2 = await b2.fed.sync(p2.id);
  assert.equal(s2.error?.state, "trust-pending");
  assert.match(s2.error!.detail, /does not match the fingerprint given at registration/);
});

test("an impostor answering with the pinned network id but its own key is held, never trusted, and reads nothing", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one"))]]);
  assert.equal((await b.fed.sync(p.id)).outcome, "ok");
  // Mallory claims A's network id with a self-made identity document.
  const m = generateSigningKey();
  const fake: IdentityDocument = signIdentity({ type: "appport-search-network-identity", v: 1, networkId: a.net, name: "Peer A", seq: 99, issuedAt: new Date().toISOString(), algorithms: ["Ed25519"], currentKid: m.kid, keys: [{ kid: m.kid, alg: "Ed25519", publicKey: m.publicKey, fingerprint: m.fingerprint, status: "active", activatedAt: new Date().toISOString() }] }, m);
  const forged = signRecord(rec(a, "two") as unknown as Record<string, unknown>, m.kid, m.privateKey);
  serve(a, [[forged]], { identity: fake });
  const s = await b.fed.sync(p.id);
  assert.equal(s.error?.state, "key-change-pending");
  assert.equal(s.counts.received, 0);
  const peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.candidate!.linked, false, "no trusted key introduced it");
  assert.match(peer.trust!.candidate!.reason, /no valid link/);
  assert.equal(peer.trust!.keys.filter((k) => k.status === "trusted").length, 1, "the known key is not replaced");
  assert.equal(await importFor(b, p.id, "two"), undefined);
  // A record signed by an unknown key, even inside A's real identity, is refused and kept for review.
  serve(a, [[forged]]);
  await b.fed.rejectKey(p.id, "op", "impostor").catch(() => undefined);
  await b.fed.resumeTrust(p.id, "op");
  assert.equal((await b.fed.getPeer(p.id))!.status.detail, "trust resumed", "resuming replaces the suspended detail");
  const s2 = await b.fed.sync(p.id);
  assert.equal(s2.counts.rejected, 1);
  const rej = await importFor(b, p.id, "two");
  assert.equal(rej!.status, "rejected");
  assert.equal(rej!.rejection!.code, "key-unknown");
  assert.ok(rej!.rejection!.record, "the refused record is kept for review");
});

// ------------------------------------------------------------------ alteration, replay, downgrade

test("altered publication, publisher, network, revision and tombstone are rejected; accepted state never changes", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const good = await sign(a, rec(a, "one"));
  serve(a, [[good]]);
  await b.fed.sync(p.id);
  const before = await importFor(b, p.id, "one");
  assert.equal(before!.status, "applied");
  assert.equal(before!.signature!.kid, (await a.feed.identity()).currentKid);
  const later = await sign(a, rec(a, "one", { updatedAt: "2026-07-01T00:00:00.000Z" }, { description: "v2" }));
  const tamper = (f: (r: Record<string, any>) => void) => {
    const r = JSON.parse(JSON.stringify(later));
    f(r);
    return r;
  };
  const cases = {
    publication: tamper((r) => (r.resource.claims.name = "Evil agent")),
    publisher: tamper((r) => (r.publisher = { ...r.publisher, id: "pub_mallory", name: "Mallory" })),
    network: tamper((r) => (r.network = { id: a.net, name: "Someone else" })),
    revision: tamper((r) => (r.revision = `sha256:${"f".repeat(64)}`)),
    tombstone: tamper((r) => (r.lifecycle = "withdrawn")),
    canonicalUrl: tamper((r) => (r.resource.canonicalUrl = "https://evil.example/card.json")),
  };
  for (const [what, r] of Object.entries(cases)) {
    serve(a, [[r]]);
    const s = await b.fed.sync(p.id);
    const imp = await importFor(b, p.id, "one");
    assert.equal(s.counts.rejected, 1, what);
    assert.equal(imp!.rejection!.code, "invalid-signature", what);
    assert.equal(imp!.applied!.revision, before!.applied!.revision, `${what}: the accepted revision is unchanged`);
    assert.equal(imp!.status, "applied");
  }
  const view = await b.ledger.describe(before!.resourceId!, PUBLIC);
  assert.equal(view.display["name"], "Agent one");
  // The genuine later revision applies.
  serve(a, [[later]]);
  assert.equal((await b.fed.sync(p.id)).counts.applied, 1);
  assert.equal((await b.ledger.describe(before!.resourceId!, PUBLIC)).display["description"], "v2");
});

test("replay and reordering: an older signed revision never replaces a newer one; a duplicate is idempotent", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const v1 = await sign(a, rec(a, "one", {}, { description: "first" }));
  const v2 = await sign(a, rec(a, "one", { updatedAt: "2026-07-01T00:00:00.000Z" }, { description: "second" }));
  serve(a, [[v1, v2]]);
  await b.fed.sync(p.id);
  const imp = await importFor(b, p.id, "one");
  assert.equal(imp!.applied!.revision, v2.revision);
  // A validly signed, older revision replayed later (or delivered out of order): refused.
  serve(a, [[v1]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.counts.rejected, 1);
  const after = await importFor(b, p.id, "one");
  assert.equal(after!.rejection!.code, "replayed-or-stale");
  assert.equal(after!.applied!.revision, v2.revision);
  // The same record twice, and again on the next sync: nothing new.
  serve(a, [[v2, v2]]);
  const d = await b.fed.sync(p.id);
  assert.equal(d.counts.unchanged, 2);
  assert.equal(d.counts.applied, 0);
  const evidence = await b.ledger.verifications(imp!.resourceId!, PUBLIC, { dimension: "provenance" });
  assert.equal(evidence.length, 2, "one signature record per accepted revision");
});

test("downgrade: once a peer has signed, unsigned records and an unsigned version are refused, never accepted as unsigned", async () => {
  const a = await peerA();
  const b = receiver({ legacyUnsigned: "permit" });
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one"))]]);
  await b.fed.sync(p.id);
  assert.ok((await b.fed.getPeer(p.id)).trust!.signedSince);
  // In a signed exchange, a record without a proof is refused (no fallback).
  const { proof: _p, ...bare } = (await sign(a, rec(a, "two"))) as FederationRecord & { proof: unknown };
  serve(a, [[bare]]);
  const s = await b.fed.sync(p.id);
  assert.equal((await importFor(b, p.id, "two"))!.rejection!.code, "unsigned-record");
  assert.equal(s.counts.applied, 0);
  // The peer now offers only version 1: refused, even though the policy permits unsigned peers.
  serve(a, [[rec(a, "three")]], { versions: [1], omitIdentity: true });
  const d = await b.fed.sync(p.id);
  assert.equal(d.error?.state, "downgrade-refused");
  assert.equal(await importFor(b, p.id, "three"), undefined);
  // Only an explicit decision after the downgrade permits it, and it is recorded.
  await b.fed.updatePeer(p.id, { policy: { legacyUnsigned: "quarantine" } }, "op");
  await b.fed.updatePeer(p.id, { policy: { legacyUnsigned: "permit" } }, "op");
  const ok = await b.fed.sync(p.id);
  assert.equal(ok.outcome, "ok", JSON.stringify(ok.error));
  const legacy = await importFor(b, p.id, "three");
  assert.equal(legacy!.signature, undefined);
  assert.equal(legacy!.legacy!.protocolVersion, 1);
  assert.ok((await b.fed.getPeer(p.id)).trust!.history.some((h) => h.action === "legacy.policy"));
});

test("unsupported algorithm, malformed proof and malformed identity documents are refused with reasons", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const r = (await sign(a, rec(a, "one"))) as FederationRecord & { proof: Record<string, unknown> };
  serve(a, [[{ ...r, proof: { ...r.proof, alg: "RS256" } }, { ...rec(a, "two"), proof: { v: 1, alg: "Ed25519", kid: r.proof["kid"], sig: "not-a-signature" } }, { ...rec(a, "three"), proof: "x" }]]);
  await b.fed.sync(p.id);
  assert.equal((await importFor(b, p.id, "one"))!.rejection!.code, "unsupported-algorithm");
  assert.equal((await importFor(b, p.id, "two"))!.rejection!.code, "invalid-signature");
  assert.equal((await importFor(b, p.id, "three"))!.rejection!.code, "malformed");
  // Identity document checks: a key whose kid does not match its public key, a bad signature, another network.
  const doc = await a.feed.identity();
  assert.equal(checkIdentityDocument({ ...doc, keys: [{ ...doc.keys[0]!, kid: "ed25519:0000000000000000" }] }, a.net).ok, false);
  assert.equal(checkIdentityDocument({ ...doc, name: "changed" }, a.net).ok, false);
  assert.equal(checkIdentityDocument(doc, "net_other").ok, false);
  serve(a, [[]], { identity: { ...doc, name: "changed" } });
  const s = await b.fed.sync(p.id);
  assert.equal(s.error?.state, "invalid-response");
  assert.match(s.error!.detail, /signature is invalid/);
  // A stale (older) identity document: nothing is read.
  await a.feed.rotateKey("op");
  await b.fed.updatePeer(p.id, { policy: { acceptLinkedRotations: true } }, "op");
  serve(a, [[]]);
  assert.equal((await b.fed.sync(p.id)).outcome, "ok");
  serve(a, [[]], { identity: doc });
  assert.equal((await b.fed.sync(p.id)).error?.state, "identity-stale");
});

// ------------------------------------------------------------------ rotation, retirement, compromise, loss

test("planned rotation: the new key is linked from the old; the operator approves it; old-key records stay historically valid; the retired key signs nothing new", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const oldKid = (await a.feed.identity()).currentKid;
  const one = await sign(a, rec(a, "one"));
  serve(a, [[one]]);
  await b.fed.sync(p.id);
  const doc = await a.feed.rotateKey("op");
  const newKid = doc.currentKid;
  assert.notEqual(newKid, oldKid);
  assert.equal(doc.keys.find((k) => k.kid === oldKid)!.status, "retired");
  assert.equal(doc.keys.find((k) => k.kid === newKid)!.link!.from, oldKid);
  const two = await sign(a, rec(a, "two"));
  serve(a, [[two]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.error?.state, "key-change-pending");
  let peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.candidate!.linked, true);
  assert.equal(peer.trust!.candidate!.linkedFrom, oldKid);
  await b.fed.approveKey(p.id, doc.keys.find((k) => k.kid === newKid)!.fingerprint, "op");
  peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.keys.find((k) => k.kid === oldKid)!.status, "retired", "the document's retirement applies on approval");
  assert.equal(peer.trust!.keys.find((k) => k.kid === newKid)!.status, "trusted");
  assert.equal((await b.fed.sync(p.id)).counts.applied, 1);
  // Historical verification: record "one" was signed by the old key and stays valid as history.
  const imp1 = await importFor(b, p.id, "one");
  assert.equal(classifySignature(imp1!.signature, peer.trust!.keys), "valid-historical");
  assert.equal(classifySignature((await importFor(b, p.id, "two"))!.signature, peer.trust!.keys), "valid-current");
  // A new record signed by the retired key is refused.
  const three = await sign(a, rec(a, "three"), oldKid);
  serve(a, [[three]]);
  await b.fed.sync(p.id);
  assert.equal((await importFor(b, p.id, "three"))!.rejection!.code, "key-retired");
});

test("a linked rotation is accepted without approval only when the peer's policy says so; an unlinked one never is", async () => {
  const a = await peerA();
  const b = receiver({ acceptLinkedRotations: true });
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one"))]]);
  await b.fed.sync(p.id);
  await a.feed.rotateKey("op");
  serve(a, [[await sign(a, rec(a, "two"))]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.outcome, "ok", JSON.stringify(s.error));
  const peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.keys.at(-1)!.source, "linked-rotation");
  // Loss and recovery: an unlinked key, held for approval even with the policy.
  (a.custody as MemoryKeyCustody).forget((await a.feed.identity()).currentKid);
  await assert.rejects(a.feed.changes({}), (e: Error & { code?: string }) => e.code === "federation.SIGNING_KEY_MISSING");
  const info = await a.feed.info();
  assert.equal(info.signing!.state, "unavailable", "the peer says it cannot sign; it never signs with a new key silently");
  serve(a, [[]]);
  assert.equal((await b.fed.sync(p.id)).error?.state, "signing-unavailable");
  const recovered = await a.feed.recoverLostKey("op", "disk failure");
  assert.ok(recovered.keys.some((k) => k.status === "lost"));
  assert.equal(recovered.keys.find((k) => k.kid === recovered.currentKid)!.link, undefined, "a recovered key is not linked");
  serve(a, [[await sign(a, rec(a, "three"))]]);
  const r = await b.fed.sync(p.id);
  assert.equal(r.error?.state, "key-change-pending");
  assert.equal((await b.fed.getPeer(p.id)).trust!.candidate!.linked, false);
});

test("compromise: the compromised key cannot authorize its replacement; later records it signs are refused; earlier ones are retained and flagged", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const k1 = (await a.feed.identity()).currentKid;
  serve(a, [[await sign(a, rec(a, "before"))]]);
  await b.fed.sync(p.id);
  const before = await importFor(b, p.id, "before");
  // A declares its current key compromised: a new, unlinked key; the old one marked.
  const doc = await a.feed.declareCompromise(k1, "op", "key file leaked");
  const k2 = doc.currentKid;
  assert.equal(doc.keys.find((k) => k.kid === k1)!.status, "compromised");
  assert.equal(doc.keys.find((k) => k.kid === k2)!.link, undefined);
  // The attacker still holds k1 and signs a record: B halts on the key change and reads nothing.
  const evil = await sign(a, rec(a, "evil", { updatedAt: "2026-08-01T00:00:00.000Z" }), k1);
  serve(a, [[evil]]);
  assert.equal((await b.fed.sync(p.id)).error?.state, "key-change-pending");
  let peer = await b.fed.getPeer(p.id);
  assert.deepEqual(peer.trust!.candidate!.declares.map((d) => [d.kid, d.status]), [[k1, "compromised"]]);
  // The operator confirms k2 out of band: the compromise applies.
  await b.fed.approveKey(p.id, doc.keys.find((k) => k.kid === k2)!.fingerprint, "op");
  peer = await b.fed.getPeer(p.id);
  assert.equal(peer.trust!.keys.find((k) => k.kid === k1)!.status, "compromised");
  const s = await b.fed.sync(p.id);
  assert.equal(s.counts.rejected, 1);
  assert.equal((await importFor(b, p.id, "evil"))!.rejection!.code, "key-compromised");
  // Historical evidence is retained, and reads as signed by a key since compromised.
  const kept = await importFor(b, p.id, "before");
  assert.equal(kept!.signature!.kid, k1);
  assert.equal(classifySignature(kept!.signature, peer.trust!.keys), "key-compromised");
  assert.equal((await b.ledger.verifications(before!.resourceId!, PUBLIC, { dimension: "provenance" })).length, 1, "the signature evidence is never deleted");
  // A record received after the declared compromise time classifies as signed after it.
  assert.equal(classifySignature({ kid: k1, receivedAt: "2999-01-01T00:00:00.000Z" }, peer.trust!.keys), "signed-after-compromise");
  // New records under k2 are accepted.
  serve(a, [[await sign(a, rec(a, "after"))]]);
  assert.equal((await b.fed.sync(p.id)).counts.applied, 1);
  // A receiver may also declare a key compromised from its own out-of-band knowledge.
  await b.fed.declarePeerKeyCompromised(p.id, k2, "op");
  serve(a, [[await sign(a, rec(a, "later", { updatedAt: "2026-09-01T00:00:00.000Z" }))]]);
  const halted = await b.fed.sync(p.id);
  assert.notEqual(halted.outcome, "ok");
});

// ------------------------------------------------------------------ peer lifecycle and legacy

test("remove and re-add: the same peer record, imports and history; withheld imports return once trust is re-established; nothing duplicates", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one")), await sign(a, rec(a, "two"))]]);
  await b.fed.sync(p.id);
  const resources = (await b.ledger.listResources()).resources.length;
  await b.fed.removePeer(p.id, "op", "contract paused");
  const one = await importFor(b, p.id, "one");
  assert.equal((await b.ledger.describe(one!.resourceId!, PUBLIC)).resource.status, "suspended");
  // Re-adding the same network id reuses the record (no CONFLICT, no second peer).
  const again = await b.fed.addPeer({ name: "A again", baseUrl: `http://peer.test:${port}`, networkId: a.net, fingerprint: a.fingerprint }, "op");
  assert.equal(again.id, p.id);
  assert.equal((await b.fed.listPeers()).length, 1);
  assert.equal(again.trust!.state, "trusted", "the operator confirmed a key it trusted before");
  assert.ok(again.history.some((h) => h.action === "removed") && again.history.some((h) => h.action === "re-added"), "history survives");
  assert.equal((await b.ledger.describe(one!.resourceId!, PUBLIC)).resource.status, "active");
  assert.equal((await importFor(b, p.id, "one"))!.localHold, undefined);
  await b.fed.setEnabled(p.id, true, "op");
  const s = await b.fed.sync(p.id);
  assert.equal(s.counts.unchanged, 2, "re-read from the start, idempotently");
  assert.equal((await b.ledger.listResources()).resources.length, resources, "no duplicate resources");
  assert.ok((await b.fed.syncs(p.id, 50)).length >= 2, "sync history survives");

  // Re-added without a fingerprint: previous keys stay as history, a key must be approved again.
  await b.fed.removePeer(p.id, "op");
  const third = await b.fed.addPeer({ name: "A", baseUrl: `http://peer.test:${port}`, networkId: a.net }, "op");
  assert.notEqual(third.trust!.state, "trusted");
  assert.equal(third.trust!.keys.some((k) => k.status === "trusted"), false);
  await b.fed.setEnabled(p.id, true, "op");
  assert.notEqual((await b.fed.sync(p.id)).outcome, "ok");
  assert.ok((await importFor(b, p.id, "one"))!.localHold, "imports stay withheld until trust is re-established");
});

test("legacy: a version-1 peer is refused by default, quarantined (held for review) or permitted explicitly; a later signed copy of the same revision upgrades it", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  const r = rec(a, "old");
  serve(a, [[r]], { versions: [1], omitIdentity: true });
  assert.equal((await b.fed.sync(p.id)).error?.state, "unsigned-peer");
  await b.fed.updatePeer(p.id, { policy: { legacyUnsigned: "quarantine" } }, "op");
  // Quarantine holds unsigned records for review even under an automatic policy; nothing reaches the ledger unseen.
  const q = await b.fed.sync(p.id);
  assert.equal(q.counts.applied, 0);
  assert.equal(q.counts.held, 1);
  const held = await importFor(b, p.id, "old");
  assert.equal(held!.resourceId, undefined, "a quarantined record is held out of the ledger");
  const imp = await b.fed.review(held!.id, "approve", "op");
  assert.ok(imp.resourceId, "the operator's approval applies it");
  assert.equal(imp!.legacy!.policy, "quarantine");
  assert.equal(classifySignature(imp!.signature, []), "legacy-unsigned");
  const policy = await b.fed.readerPolicy();
  assert.equal(policy.peers.get(p.id)!.legacy, "quarantine");
  // The peer upgrades: the same revision arrives signed; the signature is recorded, nothing else changes.
  serve(a, [[await sign(a, r)]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.counts.unchanged, 1);
  const up = await importFor(b, p.id, "old");
  assert.ok(up!.signature);
  assert.equal(up!.legacy, undefined);
  assert.ok(up!.history.some((h) => h.action === "signature-upgrade"));
});

test("a valid signature does not override local policy: review still holds, and visibility and local verification still decide", async () => {
  const a = await peerA();
  const b = receiver({ newPublications: "review", visible: false });
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one"))]]);
  const s = await b.fed.sync(p.id);
  assert.equal(s.counts.held, 1);
  const imp = await importFor(b, p.id, "one");
  assert.equal(imp!.resourceId, undefined, "held out of the ledger despite a valid signature");
  assert.ok(imp!.pendingSignature);
  const applied = await b.fed.review(imp!.id, "approve", "op");
  assert.ok(applied.signature, "the verified signature follows the approved record");
  const policy = await b.fed.readerPolicy();
  assert.ok(policy.hidden.has(p.id), "not visible: the signature changes nothing");
  assert.ok(policy.requireVerified.has(p.id));
});

// ------------------------------------------------------------------ custody and exposure

test("private keys never appear in any output; file custody is 0600, atomic, and survives a restart; restart mid-rotation keeps one identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fedkeys-"));
  try {
    const path = join(dir, "federation-keys.json");
    const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
    const feed = new FederationFeed({ ledger, custody: new FileKeyCustody(path) });
    const doc = await feed.identity();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const pem = readFileSync(path, "utf8");
    assert.match(pem, /PRIVATE KEY/);
    const outputs = [JSON.stringify(await feed.info()), JSON.stringify(await feed.keyStatus()), JSON.stringify(await feed.identity()), JSON.stringify(await feed.changes({}))];
    const stored = Object.values((JSON.parse(pem) as { keys: Record<string, string> }).keys)[0]!;
    const secretB64 = stored.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, "");
    for (const o of outputs) {
      assert.ok(!/PRIVATE KEY/.test(o) && !o.includes(secretB64.slice(-40)) && !/"d":/.test(o), "no private material in outputs");
    }
    // The ledger holds only public material.
    assert.ok(!JSON.stringify(await ledger.db.collection("federation_network").get("self")).includes("PRIVATE"));
    // A new process (new feed and custody objects on the same files) signs with the same key.
    const again = new FederationFeed({ ledger, custody: new FileKeyCustody(path) });
    assert.equal((await again.identity()).currentKid, doc.currentKid);
    assert.equal((await again.keyStatus()).custody.holdsCurrent, true);
    // Crash between "key in custody" and "document written": the stored identity is unchanged and
    // the orphan key is ignored (never silently used).
    const orphan = generateSigningKey();
    await new FileKeyCustody(path).put(orphan.kid, orphan.privateKey);
    assert.equal((await again.identity()).currentKid, doc.currentKid);
    assert.deepEqual((await again.keyStatus()).custody.held, [doc.currentKid]);
    // Concurrent first use by two processes: exactly one identity.
    const l2 = new ResourceLedger({ path: "memory", namespace: ns() });
    const p2 = join(dir, "k2.json");
    const [x, y] = await Promise.all([new FederationFeed({ ledger: l2, custody: new FileKeyCustody(p2) }).identity(), new FederationFeed({ ledger: l2, custody: new FileKeyCustody(p2) }).identity()]);
    assert.equal(x.currentKid, y.currentKid);
    const f2 = new FederationFeed({ ledger: l2, custody: new FileKeyCustody(p2) });
    assert.equal((await f2.keyStatus()).custody.holdsCurrent, true, "the winning key is in custody");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation during a sync: a record signed by a key the sync does not know re-reads the identity once; nothing is skipped", async () => {
  for (const accept of [true, false]) {
    const a = await peerA();
    const b = receiver();
    const p = await addA(b, a, { policy: { acceptLinkedRotations: accept } });
    // B starts the sync on A's old identity; A rotates between its first and second page.
    const before = await a.feed.identity();
    const page1 = [await sign(a, rec(a, "r1")), await sign(a, rec(a, "r2"))];
    const rotated = await a.feed.rotateKey("operator:a");
    const page2 = [await sign(a, rec(a, "r3"))];
    serve(a, [page1, page2], { identity: before });
    const inner = handler;
    let infos = 0;
    handler = async (path, q) => {
      const r = await inner(path, q);
      if (path === "/v1/federation" && ++infos > 1) (r.body as Record<string, unknown>)["identity"] = await a.feed.identity();
      return r;
    };
    const s = await b.fed.sync(p.id);
    assert.equal(s.identityRechecked, accept ? true : undefined);
    assert.equal(s.counts.rejected, 0, "nothing signed by the new key is rejected or skipped");
    if (accept) {
      assert.equal(s.outcome, "ok");
      assert.equal(s.counts.applied, 3);
      assert.equal((await importFor(b, p.id, "r3"))!.signature!.kid, rotated.currentKid);
    } else {
      // Held for the operator: the first page is recorded; the second is neither recorded nor passed.
      assert.equal(s.outcome, "partial");
      assert.equal(s.error!.state, "key-change-pending");
      assert.equal(s.counts.applied, 2);
      assert.equal(await importFor(b, p.id, "r3"), undefined);
      const fp = rotated.keys.find((k) => k.kid === rotated.currentKid)!.fingerprint;
      await b.fed.approveKey(p.id, fp, "operator:test");
      const s2 = await b.fed.sync(p.id);
      assert.equal(s2.outcome, "ok", JSON.stringify(s2));
      assert.equal((await importFor(b, p.id, "r3"))!.signature!.kid, rotated.currentKid);
      assert.equal((await importFor(b, p.id, "r1"))!.signature!.kid, before.currentKid, "earlier records keep their (now historical) signature");
    }
  }
});

test("receiver restart: trust decisions, pending key changes and signature evidence survive a new service instance", async () => {
  const a = await peerA();
  const b = receiver();
  const p = await addA(b, a);
  serve(a, [[await sign(a, rec(a, "one"))]]);
  await b.fed.sync(p.id);
  await a.feed.rotateKey("op");
  serve(a, [[await sign(a, rec(a, "two"))]]);
  await b.fed.sync(p.id);
  const restarted = b.make();
  const peer = await restarted.getPeer(p.id);
  assert.equal(peer.trust!.state, "key-change-pending");
  assert.ok(peer.trust!.candidate);
  assert.equal((await restarted.sync(p.id)).error?.state, "key-change-pending");
  await restarted.approveKey(p.id, peer.trust!.candidate!.fingerprint, "op");
  assert.equal((await restarted.sync(p.id)).counts.applied, 1);
});

test("identity evaluation is pure and refuses to raise trust from an untrusted document", () => {
  const k = generateSigningKey();
  const at = "2026-01-01T00:00:00.000Z";
  const doc = signIdentity({ type: "appport-search-network-identity", v: 1, networkId: "net_x", name: "X", seq: 1, issuedAt: at, algorithms: ["Ed25519"], currentKid: k.kid, keys: [{ kid: k.kid, alg: "Ed25519", publicKey: k.publicKey, fingerprint: k.fingerprint, status: "active", activatedAt: at }] }, k);
  const pending = evaluateIdentity(NEW_TRUST, doc, { acceptLinkedRotations: true }, at);
  assert.equal(pending.proceed, false, "first trust needs the operator even when rotations are automatic");
  const pinned = evaluateIdentity({ ...NEW_TRUST, pinnedFingerprint: k.fingerprint }, doc, { acceptLinkedRotations: false }, at);
  assert.equal(pinned.proceed, true);
  assert.equal(pinned.firstTrust, true);
  // A document signed by another key that declares the trusted key compromised changes nothing.
  const m = generateSigningKey();
  const hostile = signIdentity({ ...doc, seq: 2, currentKid: m.kid, keys: [{ ...doc.keys[0]!, status: "compromised", compromisedAt: at }, { kid: m.kid, alg: "Ed25519", publicKey: m.publicKey, fingerprint: m.fingerprint, status: "active", activatedAt: at }] } as never, m);
  const r = evaluateIdentity(pinned.trust, hostile, { acceptLinkedRotations: true }, at);
  assert.equal(r.proceed, false);
  assert.equal(r.trust.keys[0]!.status, "trusted", "an untrusted document cannot change the trusted key's status");
});
