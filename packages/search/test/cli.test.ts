import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * Acceptance 1, 2, 9, 10 and 17 through the real binary, as a developer would use it:
 * init prints a .env line and a curl command; those are used verbatim. API and worker
 * run as separate processes on one shared data directory.
 */

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
let cwd = "";
let port = 0;
let base = "";
const procs: ChildProcess[] = [];

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

const cli = (...args: string[]) => run(process.execPath, [CLI, ...args, "--data-dir", "data"], { cwd, env: { ...process.env, APPPORT_SEARCH_API_KEY: "" } });

function spawnCli(...args: string[]): { proc: ChildProcess; output: () => string; exited: Promise<number | null> } {
  const proc = spawn(process.execPath, [CLI, ...args, "--data-dir", "data"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(proc);
  let buf = "";
  proc.stdout!.on("data", (d) => (buf += d));
  proc.stderr!.on("data", (d) => (buf += d));
  const exited = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
  return { proc, output: () => buf, exited };
}

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Run a shell line the way the printed instructions say: load .env, then run it. */
async function shell(line: string): Promise<string> {
  const { stdout } = await run("sh", ["-c", `set -a; . ./.env; set +a; ${line}`], { cwd, env: { PATH: process.env["PATH"] ?? "" } });
  return stdout;
}

const statusOf = (key: string) => shell(`curl -s -o /dev/null -w '%{http_code}' -X POST ${base}/v1/search -H "Authorization: Bearer ${key}" -H "content-type: application/json" -d '{"q":"x"}'`);

let printedCurl = "";
let serverKeyId = "";
let serverSecret = "";

before(async () => {
  cwd = mkdtempSync(join(tmpdir(), "appport-search-cli-"));
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  rmSync(cwd, { recursive: true, force: true });
});

test("1/9: init prints a working .env line, base URL, curl example and UI snippet", async () => {
  const { stdout } = await cli("init", "--port", String(port));
  const envLine = stdout.split("\n").find((l) => /^APPPORT_SEARCH_API_KEY=app_live_\S+$/.test(l));
  assert.ok(envLine, stdout);
  serverSecret = envLine.split("=")[1]!;
  serverKeyId = /\bid (\S+)\s+prefix/.exec(stdout)![1]!;
  assert.match(stdout, new RegExp(`Base URL: ${base}\\b`));
  printedCurl = stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("curl "))!;
  assert.ok(printedCurl.includes(`${base}/v1/search`) && printedCurl.includes("$APPPORT_SEARCH_API_KEY"), printedCurl);
  assert.match(stdout, new RegExp(`<script src="${base}/ui/appport-search.js"></script>`));
  assert.match(stdout, /AppPortSearch\.mount\("#search", \{ baseUrl: "http:\/\/127\.0\.0\.1:\d+", apiKey: /);
  writeFileSync(join(cwd, ".env"), envLine + "\n");

  // The secret is stored nowhere in the data directory; secrets.json is owner-only.
  const files: string[] = [];
  const walk = (d: string) => readdirSync(d).forEach((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : files.push(join(d, f))));
  walk(join(cwd, "data"));
  for (const f of files) assert.ok(!readFileSync(f).includes(serverSecret), `secret found in ${f}`);
  assert.equal(statSync(join(cwd, "data", "secrets.json")).mode & 0o077, 0);

  // Re-running init overwrites nothing and creates no further keys.
  const again = await cli("init", "--port", String(port));
  assert.match(again.stdout, /already initialized; nothing overwritten/);
  assert.doesNotMatch(again.stdout, /APPPORT_SEARCH_API_KEY=/);
});

test("2/10/17: separate API and worker processes share state; the printed curl works; keys are managed live; restarts keep state", async () => {
  const api = spawnCli("start", "--no-worker");
  await until(async () => (await fetch(`${base}/healthz`)).ok, "API health");
  assert.match(api.output(), new RegExp(`listening on ${base}`));
  // Without a worker, the service reports itself not ready (and says why).
  const notReady = await fetch(`${base}/readyz`);
  assert.equal(notReady.status, 503);
  assert.match(JSON.stringify(await notReady.json()), /no worker heartbeat/);

  const worker = spawnCli("worker");
  await until(async () => (await fetch(`${base}/readyz`)).status === 200, "readiness with a worker");

  // The curl command printed by init, executed verbatim with .env loaded.
  const body = JSON.parse(await shell(printedCurl));
  assert.ok(Array.isArray(body.results));
  assert.match(body.coverage.note, /does not claim complete coverage/);

  // A rebuild requested through the API process is executed by the worker process.
  const before = JSON.parse(await shell(`curl -s ${base}/v1/status -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY"`));
  const gen0 = before.index.state.activeGen;
  await shell(`curl -s -X POST ${base}/v1/admin/rebuild -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY"`);
  await until(async () => {
    const s = JSON.parse(await shell(`curl -s ${base}/v1/status -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY"`));
    return s.index.state.activeGen > gen0 && s.index.state.rebuild?.status !== "running";
  }, "worker-executed rebuild");

  // Keys created, rotated and revoked by the CLI take effect in the running API process.
  const created = JSON.parse((await cli("key", "create", "--name", "reports", "--json")).stdout);
  assert.equal(await statusOf(created.secret), "200");
  const rotated = JSON.parse((await cli("key", "rotate", created.id, "--json")).stdout);
  assert.equal(await statusOf(created.secret), "401", "the replaced secret stops working");
  assert.equal(await statusOf(rotated.secret), "200");
  await cli("key", "revoke", rotated.id);
  assert.equal(await statusOf(rotated.secret), "401", "a revoked key stops working");
  assert.equal(await statusOf("app_live_garbage"), "401");
  const listed = (await cli("key", "list")).stdout;
  assert.match(listed, new RegExp(`${rotated.id}\\s+\\S+\\s+revoked`));

  // Graceful shutdown on SIGTERM, for both processes.
  api.proc.kill("SIGTERM");
  worker.proc.kill("SIGTERM");
  assert.equal(await api.exited, 0, api.output());
  assert.equal(await worker.exited, 0, worker.output());

  // Restart as a single process: keys and index survive, the revoked key stays revoked.
  const again = spawnCli("start");
  await until(async () => (await fetch(`${base}/readyz`)).status === 200, "restart readiness");
  assert.equal(await statusOf(serverSecret), "200");
  assert.equal(await statusOf(rotated.secret), "401");
  const after = JSON.parse(await shell(`curl -s ${base}/v1/status -H "Authorization: Bearer $APPPORT_SEARCH_API_KEY"`));
  assert.ok(after.index.state.activeGen > gen0);
  const status = JSON.parse((await cli("status", "--json")).stdout);
  assert.equal(status.storage, "file");
  assert.ok(status.keys.active >= 2);
  again.proc.kill("SIGTERM");
  assert.equal(await again.exited, 0, again.output());
  assert.ok(serverKeyId);
});

test("an uninitialized data directory fails with an actionable message", async () => {
  await assert.rejects(run(process.execPath, [CLI, "start", "--data-dir", "nowhere"], { cwd }), (e: { code: number; stderr: string }) => e.code === 2 && /not initialized.*appport-search init/s.test(e.stderr));
});
