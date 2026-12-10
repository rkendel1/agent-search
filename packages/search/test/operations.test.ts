/**
 * Release hardening, section 4: operational behaviour through the real binary.
 * Graceful and bounded shutdown with work in flight, restart continuity, damaged storage
 * (refused, never silently emptied), unreachable remote storage, and backup/restore that keeps
 * the network identity, signing key and API keys.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as netServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function cli(dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, "--data-dir", dir], { env: { ...process.env, APPPORT_SEARCH_API_KEY: "", ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

async function freePort(): Promise<number> {
  const s = netServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

function startProc(dir: string, port: number, env: Record<string, string> = {}) {
  const proc: ChildProcess = spawn(process.execPath, [CLI, "start", "--data-dir", dir], { env: { ...process.env, APPPORT_SEARCH_PORT: String(port), APPPORT_SEARCH_LOG: "info", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => proc.once("exit", (c) => r(c)));
  return { proc, exited, output: () => out };
}

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ""}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function initialized(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "ops-"));
  return { root, dir: join(root, "data") };
}

async function serverKey(dir: string): Promise<string> {
  const r = await cli(dir, ["key", "create", "--name", "ops", "--permissions", "search.read,search.ingest,search.admin", "--json"]);
  assert.equal(r.code, 0, r.output);
  return (JSON.parse(r.output.slice(r.output.indexOf("{"))) as { secret: string }).secret;
}

const api = async (port: number, key: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
};

test("SIGTERM with a retrieval in flight: the worker drains, the process exits 0 within the bound; a restart finishes the run", async () => {
  const { root, dir } = initialized();
  // A slow origin: every response takes 1.5 s, so a retrieval is in flight when the signal arrives.
  let hits = 0;
  const origin: Server = createServer((req, res) => {
    hits++;
    setTimeout(() => {
      res.setHeader("content-type", "text/html");
      res.end(`<html><head><title>Slow ${req.url}</title></head><body>slow</body></html>`);
    }, 1500);
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  const op = (origin.address() as AddressInfo).port;
  const env = { APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(op), APPPORT_SEARCH_HOST: "127.0.0.1" };
  try {
    assert.equal((await cli(dir, ["init", "--no-key"])).code, 0);
    const key = await serverKey(dir);
    const port = await freePort();
    let a = startProc(dir, port, env);
    await until(() => a.output().includes("listening on"), "start");
    const run = await api(port, key, "POST", "/v1/ingest", { seeds: [{ kind: "origin", url: `http://127.0.0.1:${op}` }], visibility: "public" });
    assert.equal(run.status, 200, JSON.stringify(run.json));
    await until(() => hits > 0, "a retrieval in flight");
    const t0 = Date.now();
    a.proc.kill("SIGTERM");
    const code = await a.exited;
    const took = Date.now() - t0;
    assert.equal(code, 0, a.output());
    assert.ok(took < 30_000, `shutdown took ${took} ms`);
    assert.match(a.output(), /"shutdown"/);
    assert.match(a.output(), /worker\.stopped/);
    // Restart on the same data: the run is still there and completes.
    a = startProc(dir, port, env);
    await until(() => a.output().includes("listening on"), "restart");
    const done = await until(async () => {
      const s = await api(port, key, "GET", `/v1/ingest/${run.json.run.id}`);
      return s.json?.run?.status === "completed" ? s.json : undefined;
    }, "the run to complete after restart", 60_000);
    assert.equal(done.run.status, "completed");
    a.proc.kill("SIGTERM");
    assert.equal(await a.exited, 0);
  } finally {
    origin.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("damaged storage is refused before anything is opened; the files are left exactly as they were", async () => {
  const { root, dir } = initialized();
  try {
    assert.equal((await cli(dir, ["init", "--no-key"])).code, 0);
    await serverKey(dir);
    const feltdb = join(dir, "feltdb");
    const journal = join(feltdb, "state.1.journal");
    const journalBytes = readFileSync(journal);

    // Snapshot unreadable, no backup: FeltDB alone would start empty and drop the journal.
    const c1 = join(root, "c1");
    cpSync(dir, c1, { recursive: true });
    writeFileSync(join(c1, "feltdb", "state.json"), "{garbage");
    let r = await cli(c1, ["key", "list"]);
    assert.equal(r.code, 1, r.output);
    assert.match(r.output, /state\.json is unreadable and there is no readable backup.*Nothing was opened or changed/);
    assert.deepEqual(readFileSync(join(c1, "feltdb", "state.1.journal")), journalBytes, "journal untouched");
    assert.equal(readFileSync(join(c1, "feltdb", "state.json"), "utf8"), "{garbage", "snapshot untouched");
    r = await cli(c1, ["start"], { APPPORT_SEARCH_PORT: "0" });
    assert.equal(r.code, 1);

    // Snapshot missing but journal present.
    const c2 = join(root, "c2");
    cpSync(dir, c2, { recursive: true });
    unlinkSync(join(c2, "feltdb", "state.json"));
    r = await cli(c2, ["key", "list"]);
    assert.equal(r.code, 1);
    assert.match(r.output, /journal files .* but no state\.json/);

    // A corrupt journal record: FeltDB refuses and modifies nothing.
    const c3 = join(root, "c3");
    cpSync(dir, c3, { recursive: true });
    appendFileSync(join(c3, "feltdb", "state.1.journal"), "not a record\n{\"x\":1}\n");
    r = await cli(c3, ["key", "list"]);
    assert.equal(r.code, 1);
    assert.match(r.output, /CORRUPT_DURABLE_JOURNAL.*not modified/);

    // A torn final append (a crash mid-write) is recovered; committed data is intact.
    const c4 = join(root, "c4");
    cpSync(dir, c4, { recursive: true });
    appendFileSync(join(c4, "feltdb", "state.1.journal"), '{"op":"put","trunc');
    r = await cli(c4, ["key", "list"]);
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /recovered an incomplete journal append/);
    assert.match(r.output, /\bops\b/, "the key created before the crash is still there");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unreachable remote storage is refused at startup with the URL to check; nothing is served", async () => {
  const { root, dir } = initialized();
  try {
    assert.equal((await cli(dir, ["init", "--no-key"])).code, 0);
    const r = await cli(dir, ["start"], { APPPORT_SEARCH_STORAGE: "remote", APPPORT_SEARCH_FELTDB_URL: "http://127.0.0.1:9", APPPORT_SEARCH_PORT: "0" });
    assert.equal(r.code, 1);
    assert.match(r.output, /Could not reach FeltDB at http:\/\/127\.0\.0\.1:9/);
    assert.doesNotMatch(r.output, /listening on/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("backup and restore: an offline copy of the data directory restores the same network identity, signing key and API keys; a restore without the key file is reported, never regenerated", async () => {
  const { root, dir } = initialized();
  try {
    assert.equal((await cli(dir, ["init", "--no-key"])).code, 0);
    const key = await serverKey(dir);
    const identity = async (d: string) => (JSON.parse((await cli(d, ["federation", "identity", "--json"])).output) as { identity: { networkId: string; currentKid: string; keys: Array<{ kid: string; fingerprint: string }> } }).identity;
    const before = await identity(dir);
    assert.ok(before.networkId);
    // Backup: the documented procedure is an offline copy of the whole data directory.
    const backup = join(root, "backup");
    cpSync(dir, backup, { recursive: true });
    // Disaster: the original is lost. Restore to a new location.
    rmSync(dir, { recursive: true, force: true });
    const restored = join(root, "restored");
    cpSync(backup, restored, { recursive: true });
    const after = await identity(restored);
    assert.equal(after.networkId, before.networkId);
    assert.equal(after.currentKid, before.currentKid);
    assert.deepEqual(after.keys.map((k) => k.fingerprint), before.keys.map((k) => k.fingerprint));
    const port = await freePort();
    let s = startProc(restored, port);
    await until(() => s.output().includes("listening on"), "restored start");
    const ready = await api(port, key, "GET", "/readyz");
    assert.equal(ready.status, 200, JSON.stringify(ready.json));
    assert.match(JSON.stringify(ready.json?.checks?.signing), /available/, JSON.stringify(ready.json));
    assert.equal((await api(port, key, "POST", "/v1/search", { q: "x" })).status, 200, "API keys issued before the backup still work");
    s.proc.kill("SIGTERM");
    assert.equal(await s.exited, 0);
    // A restore that leaves out the key file: the identity is kept, signing is reported missing, nothing new is made.
    const partial = join(root, "partial");
    cpSync(backup, partial, { recursive: true });
    unlinkSync(join(partial, "federation-keys.json"));
    s = startProc(partial, port);
    await until(() => s.output().includes("listening on"), "partial start");
    assert.match(s.output(), /WARNING: .*not in key custody/);
    s.proc.kill("SIGTERM");
    assert.equal(await s.exited, 0);
    const id = await identity(partial);
    assert.equal(id.networkId, before.networkId);
    assert.equal(id.currentKid, before.currentKid, "no replacement key was generated");
    // Custody records which network it belongs to (so a wrong file can never be swapped in later),
    // but it holds no key: none was generated.
    const custody = JSON.parse(readFileSync(join(partial, "federation-keys.json"), "utf8")) as { networkId: string; keys: Record<string, string> };
    assert.equal(custody.networkId, before.networkId);
    assert.deepEqual(Object.keys(custody.keys), [], "no replacement key was generated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
