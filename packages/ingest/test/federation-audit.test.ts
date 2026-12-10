/**
 * Regressions for the release-hardening security audit (docs/architecture/0012, section 2).
 * Each test reproduces a defect the audit demonstrated against the pre-fix code and asserts the fixed behaviour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceLedger } from "@appport/search-core";
import { FederationFeed, FederationService, FileKeyCustody, MemoryKeyCustody, signRecord, type FederationRecord } from "../src/index.js";

const PUBLIC = { scopes: [{ scope: "public" }] } as never;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ns = () => "audit" + Date.now() + Math.random().toString(36).slice(2);

async function peerA() {
  const custody = new MemoryKeyCustody();
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const feed = new FederationFeed({ ledger, custody, networkName: "Peer A" });
  const net = (await feed.network()).networkId;
  const identity = await feed.identity();
  return { custody, ledger, feed, net, fingerprint: identity.keys[0]!.fingerprint };
}
type A = Awaited<ReturnType<typeof peerA>>;

function rec(a: A, id: string, over: Record<string, unknown> = {}, claims: Record<string, unknown> = {}): FederationRecord {
  const body: Record<string, unknown> = {
    kind: "publication", id, lifecycle: "active", network: { id: a.net, name: "Peer A" },
    publisher: { id: "pub_alice", name: "Alice", kind: "individual", ownership: { status: "verified", method: "http" } },
    resource: { id: `res_${id}`, type: "agent", protocol: "a2a", canonicalUrl: `https://${id}.example/.well-known/agent-card.json`, origin: `https://${id}.example`, status: "active", claims: { name: `Agent ${id}`, ...claims } },
    capabilities: [], verification: { availability: "available", labels: [] }, updatedAt: "2026-06-01T00:00:00.000Z", ...over,
  };
  if (body.lifecycle === "withdrawn") {
    const t = { kind: "publication", id, lifecycle: "withdrawn", network: body.network, updatedAt: body.updatedAt };
    return { ...t, sequence: `${t.updatedAt}~${id}`, revision: `sha256:${sha(JSON.stringify(t))}` } as unknown as FederationRecord;
  }
  return { ...body, sequence: `${body.updatedAt}~${id}`, revision: `sha256:${sha(JSON.stringify({ ...body, updatedAt: undefined }))}` } as unknown as FederationRecord;
}

async function sign(a: A, r: FederationRecord): Promise<FederationRecord> {
  const doc = await a.feed.identity();
  return signRecord(r as unknown as Record<string, unknown>, doc.currentKid, (await a.custody.get(doc.currentKid))!) as unknown as FederationRecord;
}

/** A retriever double serving A's info and one page per sync of whatever `state.page` holds. No network. */
type State = { versions: number[]; page: FederationRecord[]; n: number };
function retrieverFor(a: A, state: State) {
  return {
    async retrieve(req: { url: string }) {
      const u = new URL(req.url);
      let body: unknown;
      if (u.pathname === "/v1/federation") {
        body = { protocol: "appport-search-federation", version: Math.max(...state.versions), versions: state.versions, network: { id: a.net, name: "Peer A" }, epoch: "ep_1", ...(state.versions.includes(2) ? { identity: await a.feed.identity(), signing: { state: "available", algorithms: ["Ed25519"] } } : {}) };
      } else if (u.pathname === "/v1/federation/changes") {
        body = { protocol: "appport-search-federation", version: 2, network: { id: a.net, name: "Peer A" }, epoch: "ep_1", records: state.page, cursor: "c" + ++state.n, hasMore: false };
      } else return { ok: false, category: "http-error", status: 404, message: "not found" };
      return { ok: true, status: 200, body: new TextEncoder().encode(JSON.stringify(body)), charset: "utf-8" };
    },
  };
}

async function receiver(a: A, policy: Record<string, unknown>, state: State) {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const fed = new FederationService({ ledger, retriever: retrieverFor(a, state) as never });
  const p = await fed.addPeer({ name: "A", baseUrl: "https://a.test", networkId: a.net, fingerprint: a.fingerprint, policy: policy as never }, "op");
  await fed.setEnabled(p.id, true, "op");
  return { ledger, fed, peerId: p.id };
}
const AUTO = { newPublications: "automatic", updates: "automatic", visible: true, requireLocalVerification: false };

test("audit 1: a peer cannot retract the receiver's own federation.* provenance statements by sending and then dropping those keys", async () => {
  const a = await peerA();
  const state: State = { versions: [2, 1], page: [], n: 0 };
  const b = await receiver(a, AUTO, state);
  const forged = { "federation.provenance": "x", "federation.publisher": "x", "federation.remoteVerification": "x" };
  state.page = [await sign(a, rec(a, "pbl_t", {}, forged))];
  await b.fed.sync(b.peerId);
  const imp = (await b.fed.imports({ peerId: b.peerId }))[0]!;
  const before = await b.ledger.describe(imp.resourceId!, PUBLIC);
  assert.ok("federation.provenance" in before.display, "the receiver records provenance");
  state.page = [await sign(a, rec(a, "pbl_t", { updatedAt: "2026-06-02T00:00:00.000Z" }, { v: 1 }))];
  assert.equal((await b.fed.sync(b.peerId)).counts.applied, 1);
  const after = await b.ledger.describe(imp.resourceId!, PUBLIC);
  assert.ok("federation.provenance" in after.display, "provenance survives the peer's update");
  const prov = after.display["federation.provenance"] as { networkId: string; revision: string };
  assert.equal(prov.networkId, a.net, "still attributed to the originating network");
  assert.equal(prov.revision, state.page[0]!.revision, "re-asserted for the new revision");
  assert.ok(!("federation.remoteVerification" in after.display) || (after.display["federation.remoteVerification"] as { assertedBy?: string }).assertedBy === a.net, "the receiver's own statement, not the peer's forged string");
});

test("audit 2: a replayed, validly signed record older than an applied tombstone never resurrects the publication", async () => {
  for (const updates of ["automatic", "review"]) {
    const a = await peerA();
    const state: State = { versions: [2, 1], page: [], n: 0 };
    const b = await receiver(a, { ...AUTO, updates }, state);
    const r1 = await sign(a, rec(a, "pbl_r"));
    const tomb = await sign(a, rec(a, "pbl_r", { lifecycle: "withdrawn", updatedAt: "2026-06-03T00:00:00.000Z" }));
    state.page = [r1];
    await b.fed.sync(b.peerId);
    state.page = [tomb];
    await b.fed.sync(b.peerId);
    let imp = (await b.fed.imports({ peerId: b.peerId }))[0]!;
    assert.equal(imp.lifecycle, "withdrawn", updates);
    state.page = [r1];
    const s = await b.fed.sync(b.peerId);
    imp = (await b.fed.imports({ peerId: b.peerId }))[0]!;
    assert.equal(s.counts.applied, 0, updates);
    assert.equal(imp.lifecycle, "withdrawn", updates);
    assert.equal(imp.pending, undefined, `${updates}: nothing queued for review either`);
    const stillRetired = (await b.ledger.describe(imp.resourceId!, PUBLIC)).resource.status;
    assert.notEqual(stillRetired, "active", `${updates}: the ledger resource stays withdrawn (${stillRetired})`);
    assert.equal(imp.rejection?.code, "replayed-or-stale", updates);
  }
});

test("audit 3: a peer whose signing key is trusted cannot be downgraded to unsigned before any signed record was applied", async () => {
  const a = await peerA();
  const state: State = { versions: [2, 1], page: [], n: 0 };
  const b = await receiver(a, { ...AUTO, newPublications: "review", updates: "review", legacyUnsigned: "quarantine" }, state);
  state.page = [await sign(a, rec(a, "pbl_d1"))];
  assert.equal((await b.fed.sync(b.peerId)).counts.held, 1);
  const peer = await b.fed.getPeer(b.peerId);
  assert.equal(peer.trust!.signedSince, undefined, "precondition: nothing signed has been applied yet");
  // An in-path relay strips version 2 and serves unsigned forged content.
  state.versions = [1];
  state.page = [rec(a, "pbl_forged", {}, { name: "forged by relay" })];
  const s = await b.fed.sync(b.peerId);
  assert.equal(s.error?.state, "downgrade-refused");
  assert.equal((await b.fed.imports({ peerId: b.peerId })).some((i) => i.remotePublicationId === "pbl_forged"), false);
});

test("audit 4: quarantine holds every unsigned record for review even under an automatic policy", async () => {
  const a = await peerA();
  const state: State = { versions: [1], page: [], n: 0 };
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const fed = new FederationService({ ledger, retriever: retrieverFor(a, state) as never });
  const p = await fed.addPeer({ name: "A", baseUrl: "https://a.test", networkId: a.net, policy: { ...AUTO, legacyUnsigned: "quarantine" } as never }, "op");
  await fed.setEnabled(p.id, true, "op");
  state.page = [rec(a, "pbl_q")];
  const s = await fed.sync(p.id);
  assert.equal(s.counts.applied, 0);
  assert.equal(s.counts.held, 1);
  const imp = (await fed.imports({ peerId: p.id }))[0]!;
  assert.equal(imp.resourceId, undefined);
  const approved = await fed.review(imp.id, "approve", "op");
  assert.ok(approved.resourceId);
  assert.equal(approved.legacy!.policy, "quarantine");
});

test("audit 5: re-adding a removed peer with the fingerprint of a key declared compromised is refused, not re-trusted", async () => {
  const a = await peerA();
  const state: State = { versions: [2, 1], page: [], n: 0 };
  const b = await receiver(a, AUTO, state);
  state.page = [await sign(a, rec(a, "pbl_c"))];
  await b.fed.sync(b.peerId);
  const kid = (await b.fed.getPeer(b.peerId)).trust!.keys[0]!.kid;
  await b.fed.declarePeerKeyCompromised(b.peerId, kid, "op");
  await b.fed.removePeer(b.peerId, "op");
  await assert.rejects(
    b.fed.addPeer({ name: "A", baseUrl: "https://a.test", networkId: a.net, fingerprint: a.fingerprint }, "op"),
    (e: Error & { code?: string }) => e.code === "INVALID_INPUT" && /compromised|cannot be trusted/i.test(e.message),
  );
  // Re-adding without the fingerprint keeps the peer and its compromised key as they were.
  const p = await b.fed.addPeer({ name: "A", baseUrl: "https://a.test", networkId: a.net }, "op");
  const key = p.trust!.keys.find((k) => k.kid === kid)!;
  assert.equal(key.status, "compromised");
  assert.notEqual(p.trust!.state, "trusted");
});

test("audit 6: a concurrent rename does not revert a key compromise declaration (network record writes are conditional)", async () => {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const custody = new MemoryKeyCustody();
  const A = new FederationFeed({ ledger, custody, networkName: "Name A" });
  const doc0 = await A.identity();
  // Process B shares the database; its read of the network record is delayed until A has written.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let paused = false;
  const db = (ledger as unknown as { db: Record<string, unknown> }).db;
  const proxyDb = new Proxy(db, {
    get(t, prop) {
      if (prop === "collection")
        return (name: string) => {
          const c = (t.collection as (n: string) => Record<string, unknown>)(name);
          if (name !== "federation_network") return c;
          return new Proxy(c, {
            get(ct, cp) {
              if (cp === "get")
                return async (id: string) => {
                  const v = await (ct.get as (i: string) => Promise<unknown>)(id);
                  if (!paused) { paused = true; await gate; }
                  return v;
                };
              const f = ct[cp as string];
              return typeof f === "function" ? (f as (...x: unknown[]) => unknown).bind(ct) : f;
            },
          });
        };
      const v = t[prop as string];
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  });
  const B = new FederationFeed({ ledger: { db: proxyDb } as never, custody, networkName: "Name B" });
  const pending = B.network();
  await new Promise((r) => setTimeout(r, 20));
  const doc1 = await A.declareCompromise(doc0.currentKid, "op");
  release();
  await pending;
  const now = await A.identity();
  assert.equal(now.seq, doc1.seq, "the compromise declaration stands");
  assert.notEqual(now.currentKid, doc0.currentKid);
  assert.equal(now.keys.find((k) => k.kid === doc0.currentKid)!.status, "compromised");
});

test("audit 7: the public federation info never reveals the key file location or custody detail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-keys-"));
  try {
    const path = join(dir, "federation-keys.json");
    const custody = new FileKeyCustody(path);
    const feed = new FederationFeed({ ledger: new ResourceLedger({ path: "memory", namespace: ns() }), custody });
    const doc = await feed.identity();
    await custody.remove(doc.currentKid);
    const info = await feed.info();
    const text = JSON.stringify(info);
    assert.ok(info.signing, "the signing block is still present");
    assert.ok(!text.includes(dir), "no filesystem path");
    assert.ok(!/APPPORT_SEARCH_FEDERATION_KEY_FILE|federation-keys\.json/.test(text), "no configuration hint");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("audit 9: pages are bounded by bytes as well as records, so large records never exceed a receiver's response cap", async () => {
  const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
  const feed = new FederationFeed({ ledger, custody: new MemoryKeyCustody(), limits: { settleMs: 0 } });
  const ids: string[] = [];
  for (let i = 0; i < 30; i++) {
    const url = `https://big${i}.example/.well-known/agent-card.json`;
    const statements = Array.from({ length: 10 }, (_, k) => ({ predicate: `detail.${k}`, value: "x".repeat(10_000) }));
    const resourceId = (await ledger.observe({ source: { kind: "crawler", id: "c", adapter: "a2a-agent-card", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "a2a-agent-card", value: url }], basis: "observed", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: `Big ${i}` }, ...statements] } as never)).resourceId!;
    const id = `pbl_${i.toString(16).padStart(24, "0")}`;
    const r = { id, publisherId: "pub_x", protocol: "a2a", canonicalUrl: url, origin: `https://big${i}.example`, host: `big${i}.example`, scope: "public", source: { type: "url", adapter: "a2a-agent-card" }, endpoints: [], state: "published", resourceId, refresh: { intervalMs: 1, consecutiveFailures: 0 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z` };
    await ledger.db.collection("publications").insert(r as never, id);
    await feed.touch(r as never);
    ids.push(id);
  }
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await feed.changes({ limit: 50, ...(cursor ? { cursor } : {}) });
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes < 1.5 * 1024 * 1024, `page ${pages} is ${bytes} bytes`);
    assert.ok(page.records.length >= 1 || !page.hasMore, "a page that has more always carries at least one record");
    seen.push(...page.records.map((r) => r.id));
    pages++;
    cursor = page.cursor;
    if (!page.hasMore) break;
    assert.ok(pages < 40, "terminates");
  }
  assert.ok(pages > 1, "the byte budget split the feed into several pages");
  assert.deepEqual([...seen].sort(), [...ids].sort(), "every record exactly once");
  assert.equal(new Set(seen).size, seen.length, "no duplicates");
});
