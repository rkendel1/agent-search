import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * Release hardening: one database has exactly one network identity, whatever processes share it.
 *
 * Every "process" here is a real `appport-search start` process. They share one data directory
 * (one FeltDB in shared-access mode: the supported multi-process topology), and each may be
 * pointed at its own key file with APPPORT_SEARCH_FEDERATION_KEY_FILE, which is exactly the
 * position of a second host sharing a database but not the data directory.
 */

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
let root = "";
const procs = new Set<ChildProcess>();

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}
const env = (extra: Record<string, string> = {}) => ({ ...process.env, APPPORT_SEARCH_API_KEY: "", APPPORT_SEARCH_LOG: "silent", ...extra });
async function cli(dir: string, extra: Record<string, string>, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await run(process.execPath, [CLI, ...args, "--data-dir", dir], { env: env(extra) });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, stdout: x.stdout, stderr: x.stderr };
  }
}

/** Poll until fn returns a value. A timeout reports the last error, so a real failure is never hidden as "timed out". */
async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown = "no result yet";
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last: ${last instanceof Error ? last.message : String(last)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

interface Proc { url: string; child: ChildProcess; stderr: () => string }
async function start(dir: string, extra: Record<string, string> = {}): Promise<Proc> {
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, "start", "--data-dir", dir, "--port", String(port), "--no-worker"], { env: env(extra), stdio: ["ignore", "ignore", "pipe"] });
  procs.add(child);
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const exited = new Promise<number>((r) => child.once("exit", (c) => r(c ?? -1)));
  const url = `http://127.0.0.1:${port}`;
  const up = await Promise.race([until(() => fetch(`${url}/healthz`).then((r) => r.ok), `process on ${port}`).then(() => true), exited.then(() => false)]);
  if (!up) throw new Error(`the process exited during startup: ${err}`);
  return { url, child, stderr: () => err };
}
/** Start a process that is expected to refuse; returns its exit code and diagnostic. */
async function refused(dir: string, extra: Record<string, string>): Promise<{ code: number; stderr: string }> {
  const child = spawn(process.execPath, [CLI, "start", "--data-dir", dir, "--port", String(await freePort()), "--no-worker"], { env: env(extra), stdio: ["ignore", "ignore", "pipe"] });
  procs.add(child);
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const code = await new Promise<number>((r) => child.once("exit", (c) => r(c ?? -1)));
  clearTimeout(timer);
  procs.delete(child);
  return { code, stderr: err };
}
async function stop(p: Proc): Promise<void> {
  if (p.child.exitCode !== null) return;
  const done = new Promise<void>((r) => p.child.once("exit", () => r()));
  p.child.kill("SIGTERM");
  await done;
  procs.delete(p.child);
}
async function call(p: Proc, method: string, path: string, key: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(p.url + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: await r.json() };
}
const signing = async (p: Proc, key: string) => {
  const r = await call(p, "GET", "/v1/admin/federation/signing", key);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json as { identity: { networkId: string; currentKid: string; seq: number }; custody: { state: string; detail?: string; held: string[] } };
};
const ready = async (p: Proc) => (await (await fetch(`${p.url}/readyz`)).json()) as { checks: Record<string, { ok: boolean; detail?: string }> };
const keysIn = (path: string) => Object.keys((JSON.parse(readFileSync(path, "utf8")) as { keys: Record<string, string> }).keys);
async function installation(name: string): Promise<{ dir: string; admin: string }> {
  const dir = join(root, name);
  assert.equal((await cli(dir, {}, "init", "--no-key")).code, 0);
  const k = await cli(dir, {}, "key", "create", "--name", "ops", "--permissions", "search.admin", "--json");
  assert.equal(k.code, 0, k.stderr);
  return { dir, admin: (JSON.parse(k.stdout) as { secret: string }).secret };
}

before(() => {
  root = mkdtempSync(join(tmpdir(), "appport-search-shared-"));
});
after(async () => {
  for (const c of procs) if (c.exitCode === null) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

test("1-2: processes that start together on one database create one identity; all of them can sign with one shared key file", async () => {
  const { dir, admin } = await installation("one");
  const ps = await Promise.all([start(dir), start(dir), start(dir)]);
  try {
    // First federation use happens in all of them at once.
    const seen = await Promise.all(ps.map((p) => signing(p, admin)));
    assert.equal(new Set(seen.map((s) => s.identity.networkId)).size, 1, "one network id");
    assert.equal(new Set(seen.map((s) => s.identity.currentKid)).size, 1, "one signing key");
    for (const s of seen) assert.equal(s.custody.state, "available");
    assert.deepEqual(keysIn(join(dir, "federation-keys.json")), [seen[0]!.identity.currentKid], "the key file holds only the published key");
    for (const p of ps) assert.equal((await ready(p)).checks["signing"]?.ok, true);
  } finally {
    await Promise.all(ps.map(stop));
  }
});

test("3, 5: a process with its own key file on a shared database cannot sign, says why, and holds no stray key", async () => {
  const { dir, admin } = await installation("two-hosts");
  const other = join(root, "host-b-keys.json");
  const [a, b] = await Promise.all([start(dir), start(dir, { APPPORT_SEARCH_FEDERATION_KEY_FILE: other })]);
  try {
    const [sa, sb] = await Promise.all([signing(a, admin), signing(b, admin)]);
    assert.equal(sa.identity.currentKid, sb.identity.currentKid, "both report the database's identity");
    const states = [sa.custody.state, sb.custody.state].sort();
    assert.deepEqual(states, ["available", "missing"]);
    const [holder, lacking, lackingFile] = sa.custody.state === "available" ? [a, b, other] : [b, a, join(dir, "federation-keys.json")];
    assert.deepEqual(keysIn(lackingFile), [], "the losing process removed its unpublished key");
    const r = await ready(lacking);
    assert.equal(r.checks["signing"]?.ok, false);
    assert.match(r.checks["signing"]!.detail!, /^missing: .*APPPORT_SEARCH_FEDERATION_KEY_FILE/);
    const rot = await call(lacking, "POST", "/v1/admin/federation/signing/rotate", admin, { confirm: true });
    assert.equal(rot.status, 503);
    assert.equal(rot.json.error.code, "federation.SIGNING_KEY_MISSING");
    // Recovery would cut off the process that does hold the key: it is allowed only for a missing
    // key, and here it is the operator's explicit, confirmed act. It is NOT what this test does.
    assert.equal((await signing(holder, admin)).custody.state, "available");
  } finally {
    await Promise.all([stop(a), stop(b)]);
  }
});

test("3: a process that loses its key file mid-run stops signing at once and recovers when the file is restored", async () => {
  const { dir, admin } = await installation("lose-access");
  const p = await start(dir);
  try {
    const before = await signing(p, admin);
    const file = join(dir, "federation-keys.json");
    renameSync(file, `${file}.moved`);
    assert.equal((await signing(p, admin)).custody.state, "missing");
    assert.equal((await ready(p)).checks["signing"]?.ok, false);
    assert.equal((await call(p, "POST", "/v1/admin/federation/signing/rotate", admin, { confirm: true })).status, 503);
    assert.ok(!existsSync(file), "nothing generated a replacement key file");
    renameSync(`${file}.moved`, file);
    const after = await signing(p, admin);
    assert.equal(after.custody.state, "available");
    assert.equal(after.identity.currentKid, before.identity.currentKid);
  } finally {
    await stop(p);
  }
});

test("4-6: a foreign, mismatched or exposed key file makes `start` refuse with a diagnostic; re-running init never makes a second identity", async () => {
  const { dir, admin } = await installation("refuse");
  const p = await start(dir);
  const id = (await signing(p, admin)).identity;
  await stop(p);
  const keyFile = join(dir, "federation-keys.json");
  const good = readFileSync(keyFile);

  // 5: another installation's key file (the wrong backup, or another host's data directory).
  const foreign = join(root, "one", "federation-keys.json");
  const before = readFileSync(foreign, "utf8");
  const f = await refused(dir, { APPPORT_SEARCH_FEDERATION_KEY_FILE: foreign });
  assert.equal(f.code, 1);
  assert.match(f.stderr, /refusing to start: federation signing key custody is foreign/);
  assert.match(f.stderr, /belongs to network net_\w+, but this database is network/);
  assert.equal(readFileSync(foreign, "utf8"), before, "the foreign file is untouched");

  // 4: the right network, a different key under the current kid.
  const other = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const mismatched = join(root, "mismatched.json");
  writeFileSync(mismatched, JSON.stringify({ networkId: id.networkId, keys: { [id.currentKid]: other } }), { mode: 0o600 });
  const m = await refused(dir, { APPPORT_SEARCH_FEDERATION_KEY_FILE: mismatched });
  assert.equal(m.code, 1);
  assert.match(m.stderr, /custody is mismatch/);

  // Exposed permissions are refused on read, not only set on write.
  chmodSync(keyFile, 0o644);
  const e = await refused(dir, {});
  assert.equal(e.code, 1);
  assert.match(e.stderr, /readable by other users .*chmod 600/);
  chmodSync(keyFile, 0o600);

  // 6: init over existing data creates nothing new.
  const again = await cli(dir, {}, "init", "--no-key");
  assert.equal(again.code, 0);
  assert.deepEqual(readFileSync(keyFile), good);
  const q = await start(dir);
  try {
    const now = await signing(q, admin);
    assert.equal(now.identity.networkId, id.networkId);
    assert.equal(now.identity.currentKid, id.currentKid);
    assert.equal(now.identity.seq, id.seq);
    assert.equal(now.custody.state, "available");
  } finally {
    await stop(q);
  }
});

test("7: rotation while several processes run: processes sharing the key file sign with the new key; a stale copy stops signing", async () => {
  const { dir, admin } = await installation("rotate");
  const keyFile = join(dir, "federation-keys.json");
  const first = await start(dir);
  const kid1 = (await signing(first, admin)).identity.currentKid;
  const stale = join(root, "stale-copy.json");
  copyFileSync(keyFile, stale);
  chmodSync(stale, 0o600);
  const [second, staleProc] = await Promise.all([start(dir), start(dir, { APPPORT_SEARCH_FEDERATION_KEY_FILE: stale })]);
  try {
    assert.equal((await signing(staleProc, admin)).custody.state, "available", "a byte-for-byte copy works before rotation");
    const rot = await call(first, "POST", "/v1/admin/federation/signing/rotate", admin, { confirm: true });
    assert.equal(rot.status, 200, JSON.stringify(rot.json));
    const kid2 = (await signing(first, admin)).identity.currentKid;
    assert.notEqual(kid2, kid1);
    const s2 = await signing(second, admin);
    assert.equal(s2.identity.currentKid, kid2);
    assert.equal(s2.custody.state, "available");
    const s3 = await signing(staleProc, admin);
    assert.equal(s3.identity.currentKid, kid2);
    assert.equal(s3.custody.state, "missing", "never signs with the retired key");
    assert.equal((await ready(staleProc)).checks["signing"]?.ok, false);
  } finally {
    await Promise.all([stop(first), stop(second), stop(staleProc)]);
  }
});
