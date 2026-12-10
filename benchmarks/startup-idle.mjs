#!/usr/bin/env node
// Startup time, idle memory, a full result page and storage growth per request, measured on the
// real CLI with file storage (the default). Run after `npm run build`:
//
//   node benchmarks/startup-idle.mjs [--idle 30] [--requests 2000]
//
// Prints one JSON object. Nothing is sent outside loopback.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { idle: { type: "string", default: "30" }, requests: { type: "string", default: "2000" } } });
const CLI = fileURLToPath(new URL("../packages/search/dist/src/cli.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "startup-bench-"));
const port = 18000 + Math.floor(Math.random() * 2000);
const run = (...a) => execFileSync(process.execPath, [CLI, "--data-dir", dir, ...a], { encoding: "utf8", env: { ...process.env, APPPORT_SEARCH_LOG: "silent" } });
const rss = (pid) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const storeBytes = () => readdirSync(join(dir, "feltdb")).reduce((n, f) => n + statSync(join(dir, "feltdb", f)).size, 0);
const out = { node: process.version, storage: "file" };

let t = performance.now();
run("init", "--port", String(port), "--no-key");
out.initMs = Math.round(performance.now() - t);
const key = JSON.parse(run("key", "create", "--name", "bench", "--permissions", "search.read", "--rpm", "100000", "--json")).secret;

t = performance.now();
const child = spawn(process.execPath, [CLI, "--data-dir", dir, "start"], { stdio: "ignore", env: { ...process.env, APPPORT_SEARCH_LOG: "silent" } });
try {
  for (;;) {
    const ok = await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false);
    if (ok) break;
    if (performance.now() - t > 60_000) throw new Error("not ready within 60 s");
    await sleep(25);
  }
  out.startToReadyMs = Math.round(performance.now() - t);
  out.rssAtReadyMb = +rss(child.pid).toFixed(1);
  await sleep(Number(values.idle) * 1000);
  out.idleSeconds = Number(values.idle);
  out.rssAfterIdleMb = +rss(child.pid).toFixed(1);

  const search = (body) => fetch(`http://127.0.0.1:${port}/v1/search`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const n = Number(values.requests);
  const before = storeBytes();
  const lat = [];
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    const r = await search({ q: `weather ${i % 50}`, limit: 50 });
    await r.arrayBuffer();
    if (!r.ok) throw new Error(`search ${r.status}`);
    lat.push(performance.now() - s);
  }
  lat.sort((a, b) => a - b);
  const pct = (p) => +lat[Math.floor((lat.length - 1) * p)].toFixed(2);
  // The index is empty: this is the request path (auth, rate limit, usage record), not ranking.
  out.searchLimit50 = { requests: n, p50: pct(0.5), p95: pct(0.95), max: +lat[lat.length - 1].toFixed(2) };
  await sleep(1500);
  out.storeGrowthBytesPerRequest = Math.round((storeBytes() - before) / n);
  out.rssAfterRequestsMb = +rss(child.pid).toFixed(1);
} finally {
  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(out, null, 2));
