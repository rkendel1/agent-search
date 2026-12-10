#!/usr/bin/env node
// Release-candidate validation. Runs every release gate on the current checkout and reports each
// one as passed, failed or skipped. It never publishes, tags or pushes anything.
//
//   npm run release:check [-- --skip-install] [-- --accept-skip <check>]... [-- --report <file.json>]
//
// Exit status 0 only when every check passed (or was explicitly accepted as skipped with
// --accept-skip, which the report shows as "skipped (accepted)", never as passed).
// Required environment: Node 24+, Chromium for playwright-core, network access to the npm
// registry (pack smoke installs registry dependencies), and AUTHBOUNDRY_CHECKOUT pointing at an
// AuthBoundry checkout with a built server (otherwise its conformance tests skip, which fails here).

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const values = (f) => args.flatMap((a, i) => (a === `--${f}` && args[i + 1] ? [args[i + 1]] : []));
const accepted = new Set(values("accept-skip"));
const report = values("report")[0];

/** Optional skips: tests that need hardware or services no release depends on. Anything else skipped fails. */
const OPTIONAL_SKIPS = [/external CDP engine/];

const results = [];
const t0 = Date.now();

function sh(cmd, argv, opts = {}) {
  const started = Date.now();
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: process.env, ...opts });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, ms: Date.now() - started, error: r.error };
}
function record(name, command, state, detail, ms = 0) {
  const final = state === "skipped" && accepted.has(name) ? "skipped (accepted)" : state;
  results.push({ name, command, state: final, detail, ms });
  const mark = final === "passed" ? "PASS" : final === "failed" ? "FAIL" : "SKIP";
  console.log(`${mark.padEnd(5)}${name.padEnd(34)}${(ms / 1000).toFixed(1).padStart(7)} s  ${detail}`);
}
function gate(name, cmd, argv, judge = (r) => (r.status === 0 ? ["passed", "exit 0"] : ["failed", `exit ${r.status}\n${r.out.slice(-3000)}`])) {
  const r = sh(cmd, argv);
  const [state, detail] = r.error ? ["failed", r.error.message] : judge(r);
  record(name, [cmd, ...argv].join(" "), state, detail, r.ms);
  return r;
}

console.log(`AppPort Search release check — ${new Date().toISOString()}`);

// ------------------------------------------------------------------ environment and tree
const major = Number(process.versions.node.split(".")[0]);
record("node version", "node --version", major >= 24 ? "passed" : "failed", `v${process.versions.node} (requires >=24)`);
const commit = sh("git", ["rev-parse", "HEAD"]).out.trim();
const dirtyBefore = sh("git", ["status", "--porcelain"]).out.trim();
record("clean working tree (before)", "git status --porcelain", dirtyBefore ? "failed" : "passed", dirtyBefore ? `uncommitted changes:\n${dirtyBefore}` : `at ${commit.slice(0, 12)}`);

// ------------------------------------------------------------------ install, build, tests
if (has("skip-install")) record("npm ci", "npm ci", "skipped", "--skip-install");
else gate("npm ci", "npm", ["ci", "--no-audit", "--no-fund"]);
gate("build (tsc, all packages)", "npm", ["run", "build"]);

const tests = sh("npm", ["test"], { env: { ...process.env } });
{
  const sum = (k) => [...tests.out.matchAll(new RegExp(`^ℹ ${k} (\\d+)$`, "gm"))].reduce((a, m) => a + Number(m[1]), 0);
  const [total, pass, fail, skipped, cancelled] = ["tests", "pass", "fail", "skipped", "cancelled"].map(sum);
  const skips = [...tests.out.matchAll(/^\s*﹣ (.+?) \(\d/gm)].map((m) => m[1]);
  const required = skips.filter((s) => !OPTIONAL_SKIPS.some((re) => re.test(s)));
  const failures = [...tests.out.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((m) => m[1]);
  const state = tests.status !== 0 || fail > 0 || cancelled > 0 || total === 0 ? "failed" : "passed";
  record("test suite (all packages)", "npm test", state, `${total} tests, ${pass} passed, ${fail} failed, ${cancelled} cancelled, ${skipped} skipped${failures.length ? `\nfailed: ${[...new Set(failures)].join("; ")}` : ""}`, tests.ms);
  const authboundrySkipped = skips.some((s) => /AuthBoundry/i.test(s));
  record("authboundry-conformance", "npm test (AUTHBOUNDRY_CHECKOUT)", authboundrySkipped ? "skipped" : /✔ .*AuthBoundry/.test(tests.out) ? "passed" : "failed", authboundrySkipped ? "AUTHBOUNDRY_CHECKOUT not set or server not built: conformance did not run" : "real AuthBoundry server");
  const others = required.filter((s) => !/AuthBoundry/i.test(s));
  record("no other skipped tests", "npm test", others.length ? "failed" : "passed", others.length ? `skipped: ${others.join("; ")}` : `optional skips: ${skips.filter((s) => OPTIONAL_SKIPS.some((re) => re.test(s))).join("; ") || "none"}`);
  const browser = ["the page shows this installation's network identity", "B's own planned rotation from the page"].every((t) => new RegExp(`✔ ${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(tests.out));
  record("browser tests (Chromium)", "npm test (ui*.test)", browser ? "passed" : "failed", browser ? "operator federation page journey ran in Chromium" : "the committed browser tests did not run or did not pass");
  const contract = /✔ public surface matches the committed contract snapshot/.test(tests.out) && /✔ federation test vectors verify/.test(tests.out);
  record("public contract + federation vectors", "npm test (contract.test)", contract ? "passed" : "failed", contract ? "REST, AppPort, CLI, env, exports, wire format unchanged" : "contract test failed or did not run");
  const twoInstall = /✔ 1-3: A publishes; B registers A as a pinned peer/.test(tests.out) && /✔ 15: A cannot modify B/.test(tests.out) && !failures.some((f) => /federat|peer|A publishes/i.test(f));
  record("federation two-installation e2e", "npm test (federation*.test)", twoInstall ? "passed" : "failed", twoInstall ? "real processes A and B" : "did not run or failed");
}

// ------------------------------------------------------------------ packaging, upgrade, publish dry run
gate("pack smoke (clean consumer)", "node", ["scripts/pack-smoke.mjs", "--skip-build"], (r) => (r.status === 0 ? ["passed", r.out.trim().split("\n").pop()] : ["failed", r.out.slice(-3000)]));
for (const from of ["b3a0d01", "af8d68e"]) gate(`upgrade proof from ${from}`, "node", ["scripts/upgrade-proof.mjs", "--from", from], (r) => (r.status === 0 ? ["passed", r.out.trim().split("\n").pop()] : ["failed", r.out.slice(-3000)]));
gate("publish dry run (no upload)", "node", ["scripts/publish-packages.mjs", "--dry-run", "--skip-build"], (r) => (r.status === 0 ? ["passed", r.out.trim().split("\n").pop()] : ["failed", r.out.slice(-3000)]));
gate("npm audit (runtime deps, high+)", "npm", ["audit", "--omit=dev", "--audit-level=high"], (r) => (r.status === 0 ? ["passed", (r.out.match(/found \d+ vulnerabilities|\d+ vulnerabilities.*/) ?? ["no high or critical"])[0]] : ["failed", r.out.slice(-2000)]));

// ------------------------------------------------------------------ nothing generated or left behind
const dirtyAfter = sh("git", ["status", "--porcelain"]).out.trim();
record("clean working tree (after)", "git status --porcelain", dirtyAfter && dirtyAfter !== dirtyBefore ? "failed" : dirtyBefore ? "failed" : "passed", dirtyAfter && dirtyAfter !== dirtyBefore ? `the checks changed or generated files:\n${dirtyAfter}` : dirtyBefore ? "the tree was not clean before the checks" : "no generated or modified files");
const worktrees = sh("git", ["worktree", "list"]).out.trim().split("\n").length;
record("no leftover worktrees", "git worktree list", worktrees === 1 ? "passed" : "failed", `${worktrees} worktree(s)`);

// ------------------------------------------------------------------ verdict
const failed = results.filter((r) => r.state === "failed");
const skipped = results.filter((r) => r.state === "skipped");
const acceptedSkips = results.filter((r) => r.state === "skipped (accepted)");
const verdict = failed.length || skipped.length ? "NOT A RELEASE CANDIDATE" : acceptedSkips.length ? "RELEASE CANDIDATE WITH ACCEPTED SKIPS" : "RELEASE CANDIDATE: all gates passed";
console.log(`\n${verdict}`);
console.log(`commit ${commit} · node ${process.versions.node} · ${process.platform}/${process.arch} · ${((Date.now() - t0) / 60000).toFixed(1)} min`);
console.log(`passed ${results.filter((r) => r.state === "passed").length}, failed ${failed.length}, skipped ${skipped.length}, accepted skips ${acceptedSkips.length}`);
for (const r of [...failed, ...skipped, ...acceptedSkips]) console.log(`  ${r.state}: ${r.name}: ${r.detail.split("\n")[0]}`);
console.log("This check publishes nothing. Publishing needs explicit approval: npm run publish:packages");
if (report) writeFileSync(report, JSON.stringify({ commit, node: process.versions.node, platform: `${process.platform}/${process.arch}`, startedAt: new Date(t0).toISOString(), minutes: (Date.now() - t0) / 60000, verdict, results }, null, 2) + "\n");
process.exitCode = failed.length || skipped.length ? 1 : 0;
