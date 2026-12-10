import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceLedger } from "@appport/search-core";
import { FederationFeed, FederationError, FileKeyCustody, KeyCustodyError, MemoryKeyCustody, generateSigningKey } from "../src/index.js";

/**
 * Release hardening: key custody is bound to exactly one network, and every way it can be wrong
 * stops signing with a distinct, actionable reason. Nothing here generates a replacement key
 * unless the operator explicitly recovers a key that is genuinely missing.
 *
 * Several FederationFeed objects on one ledger stand for several processes sharing one database
 * (the multi-process version, with real processes, is packages/search/test/shared-identity.test.ts).
 */

const ns = () => `k${Math.random().toString(36).slice(2)}`;
const tmp = () => mkdtempSync(join(tmpdir(), "custody-"));
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e: FederationError | KeyCustodyError) => ("code" in e ? (e as FederationError).code : `custody.${(e as KeyCustodyError).problem}`));
const fileOf = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { networkId?: string; keys: Record<string, string> };

test("custody is bound to one network: the key file names it, and another network's file is refused unchanged", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "keys.json");
    const one = new FederationFeed({ ledger: new ResourceLedger({ path: "memory", namespace: ns() }), custody: new FileKeyCustody(path) });
    const doc = await one.identity();
    assert.equal(fileOf(path).networkId, doc.networkId);
    // A second, unrelated database (a fresh install, or a restore of the wrong backup) with this key file.
    const other = new FederationFeed({ ledger: new ResourceLedger({ path: "memory", namespace: ns() }), custody: new FileKeyCustody(path) });
    const before = readFileSync(path, "utf8");
    assert.equal(await code(other.identity()), "federation.KEY_CUSTODY_FOREIGN");
    assert.equal((await other.signingState()).state, "foreign");
    assert.match((await other.signingState()).detail!, /belongs to network net_/);
    assert.equal(readFileSync(path, "utf8"), before, "the other network's key file is not modified");
    assert.equal((await other.network()).identity, undefined, "no identity was created for the second network");
    // The memory implementation keeps the same contract.
    const m = new MemoryKeyCustody();
    await m.claim("net_a");
    assert.equal(await code(m.claim("net_b")), "custody.foreign");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key file written before files named their network is bound on first use (upgrade path)", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "keys.json");
    const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
    const feed = new FederationFeed({ ledger, custody: new FileKeyCustody(path) });
    const doc = await feed.identity();
    // Rewrite the file in the Slice 10 format: no networkId.
    const f = fileOf(path);
    writeFileSync(path, JSON.stringify({ note: "old", keys: f.keys }), { mode: 0o600 });
    const restarted = new FederationFeed({ ledger, custody: new FileKeyCustody(path) });
    assert.equal((await restarted.signingState()).state, "available");
    assert.equal(fileOf(path).networkId, doc.networkId);
    assert.deepEqual(Object.keys(fileOf(path).keys), Object.keys(f.keys), "keys kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unsafe or broken key files stop signing with a distinct reason; none is repaired by making a new key", async () => {
  const dir = tmp();
  try {
    const path = join(dir, "keys.json");
    const ledger = new ResourceLedger({ path: "memory", namespace: ns() });
    const feed = () => new FederationFeed({ ledger, custody: new FileKeyCustody(path) });
    const doc = await feed().identity();
    const good = readFileSync(path, "utf8");
    const restore = () => {
      rmSync(path, { recursive: true, force: true });
      writeFileSync(path, good, { mode: 0o600 });
      chmodSync(path, 0o600);
    };
    const cases: [string, () => void, string, string][] = [
      ["readable by others", () => chmodSync(path, 0o644), "unavailable", "chmod 600"],
      ["not JSON", () => writeFileSync(path, "{ truncated", { mode: 0o600 }), "unavailable", "not valid JSON"],
      ["wrong shape", () => writeFileSync(path, JSON.stringify({ keys: [] }), { mode: 0o600 }), "unavailable", "unexpected shape"],
      ["corrupt PEM", () => writeFileSync(path, JSON.stringify({ networkId: doc.networkId, keys: { [doc.currentKid]: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" } }), { mode: 0o600 }), "unavailable", "is corrupt"],
      ["unreadable (a directory in its place)", () => { rmSync(path); mkdirSync(path); }, "unavailable", "unreadable"],
      ["a different key under the current kid", () => writeFileSync(path, JSON.stringify({ networkId: doc.networkId, keys: { [doc.currentKid]: generateSigningKey().privateKey.export({ format: "pem", type: "pkcs8" }).toString() } }), { mode: 0o600 }), "mismatch", "different key"],
      ["the key is absent", () => writeFileSync(path, JSON.stringify({ networkId: doc.networkId, keys: {} }), { mode: 0o600 }), "missing", "APPPORT_SEARCH_FEDERATION_KEY_FILE"],
    ];
    for (const [what, breakIt, state, hint] of cases) {
      breakIt();
      const f = feed();
      const st = await f.signingState();
      assert.equal(st.state, state, what);
      assert.ok(st.detail?.includes(hint), `${what}: ${st.detail}`);
      assert.notEqual(await code(f.changes({})), "ok", `${what}: nothing is signed`);
      assert.equal((await f.identity()).currentKid, doc.currentKid, `${what}: the identity is unchanged`);
      // Recovery mints a new key only for a key that is genuinely missing.
      if (state !== "missing") assert.equal(await code(f.recoverLostKey("op")), "INVALID_INPUT", `${what}: recovery refused`);
      restore();
      assert.equal((await feed().signingState()).state, "available", `${what}: restoring the file restores signing`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("processes sharing a database: one identity; separate key files fail closed without orphan keys; rotation is seen by every process", async () => {
  const dir = tmp();
  try {
    // Shared key file: simultaneous first use creates one identity and both can sign.
    const shared = join(dir, "shared.json");
    const l1 = new ResourceLedger({ path: "memory", namespace: ns() });
    const procs = Array.from({ length: 4 }, () => new FederationFeed({ ledger: l1, custody: new FileKeyCustody(shared) }));
    const docs = await Promise.all(procs.map((p) => p.identity()));
    assert.equal(new Set(docs.map((d) => d.currentKid)).size, 1, "one identity");
    assert.equal(new Set(docs.map((d) => d.networkId)).size, 1);
    for (const p of procs) assert.equal((await p.signingState()).state, "available");
    assert.deepEqual(Object.keys(fileOf(shared).keys), [docs[0]!.currentKid], "losers' unpublished keys were removed");

    // Separate key files (two hosts, one database): the database's identity wins; the other host
    // is told why it cannot sign and holds no stray key.
    const l2 = new ResourceLedger({ path: "memory", namespace: ns() });
    const pa = join(dir, "host-a.json");
    const pb = join(dir, "host-b.json");
    const a = new FederationFeed({ ledger: l2, custody: new FileKeyCustody(pa) });
    const b = new FederationFeed({ ledger: l2, custody: new FileKeyCustody(pb) });
    const [da, db] = await Promise.all([a.identity(), b.identity()]);
    assert.equal(da.currentKid, db.currentKid);
    const states = [(await a.signingState()).state, (await b.signingState()).state].sort();
    assert.deepEqual(states, ["available", "missing"]);
    const [holder, other, otherPath] = (await a.signingState()).state === "available" ? [a, b, pb] : [b, a, pa];
    assert.deepEqual(Object.keys(fileOf(otherPath).keys), [], "no orphan key on the host that lost");
    assert.match((await other.signingState()).detail!, /APPPORT_SEARCH_FEDERATION_KEY_FILE/);
    assert.equal(await code(other.rotateKey("op")), "federation.SIGNING_KEY_MISSING", "a host without the key cannot rotate");

    // Rotation while several processes run: those sharing the key file sign with the new key at
    // once; a process with its own copy of the old file stops signing rather than using a retired key.
    const before = (await holder.identity()).currentKid;
    const sameFile = new FederationFeed({ ledger: l2, custody: new FileKeyCustody(otherPath === pa ? pb : pa) });
    const staleCopyPath = join(dir, "stale-copy.json");
    writeFileSync(staleCopyPath, readFileSync(otherPath === pa ? pb : pa), { mode: 0o600 });
    const staleCopy = new FederationFeed({ ledger: l2, custody: new FileKeyCustody(staleCopyPath) });
    assert.equal((await staleCopy.signingState()).state, "available");
    const rotated = await holder.rotateKey("op");
    assert.notEqual(rotated.currentKid, before);
    assert.equal((await sameFile.signingState()).state, "available");
    assert.equal((await sameFile.keyStatus()).identity.currentKid, rotated.currentKid);
    assert.equal((await staleCopy.signingState()).state, "missing", "a stale copy does not keep signing with the retired key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
