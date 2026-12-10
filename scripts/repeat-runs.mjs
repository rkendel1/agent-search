#!/usr/bin/env node
// Repeatability runs for the release report (docs/architecture/0012, section 3). Runs each group
// the stated number of times, sequentially, on the built checkout, and records every run:
// command, duration, tests, passes, failures, skips. Nothing is retried; a failed run is a
// failed run.
//
//   node scripts/repeat-runs.mjs [--report <file.json>] [--logs <dir>] [--groups full,two-install,...]
//
// --logs keeps the complete output of every run (<group>-<n>.log), so a failure can be
// diagnosed from the run that showed it rather than by reproducing it.
//
// Build first (npm run build). Exit status 1 if any run failed.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const report = args.includes("--report") ? args[args.indexOf("--report") + 1] : undefined;
const logs = args.includes("--logs") ? resolve(args[args.indexOf("--logs") + 1]) : undefined;
if (logs) mkdirSync(logs, { recursive: true });
const only = args.includes("--groups") ? new Set(args[args.indexOf("--groups") + 1].split(",")) : null;

const nodeTest = (cwd, files, pattern) => ({ cmd: process.execPath, argv: ["--test", "--test-concurrency=1", ...(pattern ? ["--test-name-pattern", pattern] : []), ...files], cwd: resolve(ROOT, cwd) });
const GROUPS = [
  { id: "full", runs: 3, what: "full suite, all packages", ...{ cmd: "npm", argv: ["test"], cwd: ROOT } },
  { id: "two-install", runs: 8, what: "two-installation federation (real A and B processes)", ...nodeTest("packages/search", ["dist/test/federation.test.js", "dist/test/federation-identity.test.js"]) },
  { id: "rotation-during-sync", runs: 3, what: "rotation during a sync (receiver) and rotation across installations", ...nodeTest("packages/ingest", ["dist/test/federation-signing.test.js"], "rotation") },
  { id: "restart-during-sync", runs: 3, what: "interrupted page re-read after restart; SIGTERM with work in flight then restart", ...{ cmd: "sh", argv: ["-c", `${process.execPath} --test --test-name-pattern interrupted packages/ingest/dist/test/federation.test.js && ${process.execPath} --test --test-name-pattern SIGTERM packages/search/dist/test/operations.test.js`], cwd: ROOT } },
  { id: "shared-db-concurrent-start", runs: 3, what: "processes sharing one database start concurrently; one identity", ...nodeTest("packages/search", ["dist/test/shared-identity.test.js"]) },
];

const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
const env = { node: process.versions.node, platform: `${process.platform}/${process.arch}`, cpus: cpus().length, memGiB: Math.round(totalmem() / 2 ** 30), authboundry: !!process.env.AUTHBOUNDRY_CHECKOUT };
const runs = [];
console.log(`repeat runs at ${commit.slice(0, 12)} · node ${env.node} · ${env.platform} · ${env.cpus} cpus`);
for (const g of GROUPS) {
  if (only && !only.has(g.id)) continue;
  for (let i = 1; i <= g.runs; i++) {
    const t = Date.now();
    const r = spawnSync(g.cmd, g.argv, { cwd: g.cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: process.env });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    if (logs) writeFileSync(join(logs, `${g.id}-${i}.log`), out);
    const sum = (k) => [...out.matchAll(new RegExp(`^ℹ ${k} (\\d+)$`, "gm"))].reduce((a, m) => a + Number(m[1]), 0);
    const rec = {
      group: g.id,
      run: i,
      command: `${g.cmd === process.execPath ? "node" : g.cmd} ${g.argv.join(" ").replaceAll(process.execPath, "node")}`,
      ms: Date.now() - t,
      exit: r.status,
      tests: sum("tests"),
      pass: sum("pass"),
      fail: sum("fail"),
      skipped: sum("skipped"),
      skips: [...out.matchAll(/^\s*﹣ (.+?) \(\d/gm)].map((m) => m[1]),
      failures: [...new Set([...out.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((m) => m[1]))],
    };
    rec.result = rec.exit === 0 && rec.fail === 0 && rec.tests > 0 ? "passed" : "failed";
    runs.push(rec);
    console.log(`${rec.result === "passed" ? "PASS" : "FAIL"} ${g.id} #${i}  ${(rec.ms / 1000).toFixed(1)} s  ${rec.tests} tests, ${rec.pass} pass, ${rec.fail} fail, ${rec.skipped} skipped${rec.failures.length ? `  ✖ ${rec.failures.join("; ")}` : ""}`);
  }
}
const failed = runs.filter((r) => r.result !== "passed");
console.log(`\n${runs.length - failed.length}/${runs.length} runs passed`);
if (report) writeFileSync(report, JSON.stringify({ commit, env, at: new Date().toISOString(), groups: GROUPS.map(({ id, runs: n, what }) => ({ id, runs: n, what })), runs }, null, 2) + "\n");
process.exitCode = failed.length ? 1 : 0;
