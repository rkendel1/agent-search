#!/usr/bin/env node
// Publish the @appport/search* packages to npm, in dependency order.
//
//   npm run publish:packages                 publish (needs NPM_TOKEN)
//   npm run publish:packages -- --dry-run    everything except the upload; no token needed
//
// Options: --dry-run, --tag <dist-tag> (default: "latest", or "next" for a prerelease version),
//          --provenance (GitHub Actions on a public repository only), --allow-dirty, --skip-build.
//
// The token comes from the NPM_TOKEN environment variable (GitHub Actions: the NPM_TOKEN
// repository secret) or from NPM_TOKEN=... in .env.local at the repository root (gitignored).
// It is passed to npm through a temporary userconfig that references ${NPM_TOKEN}; the token
// itself is never printed, never written to disk and never placed on a command line.
//
// The script refuses to publish when: Node < 24, the working tree is dirty, package versions
// differ, an internal dependency is not pinned to the release version, or a package tarball
// contains a file outside its allowlist. A version that is already on npm is skipped, so a
// partly failed run can be re-run. It never runs tests: run `npm run release:check` first
// (the GitHub workflow does).

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** Dependency order: each package only depends on packages before it. */
export const ORDER = ["retrieval", "web", "core", "index", "browser", "ingest", "search"];
const ALLOWED = /^(package\.json|README\.md|LICENSE|dist\/src\/.+\.(js|d\.ts)|ui\/[\w.-]+\.(html|js))$/;

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const dryRun = flag("dry-run");

function fail(message) {
  console.error(`publish:packages: ${message}`);
  process.exit(1);
}
function sh(cmd, argv, options = {}) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, encoding: "utf8", ...options });
  if (r.error) throw r.error;
  return r;
}

/** NPM_TOKEN from the environment, else from .env.local. Never logged. */
function token() {
  if (process.env.NPM_TOKEN) return process.env.NPM_TOKEN.trim();
  const file = join(ROOT, ".env.local");
  if (!existsSync(file)) return "";
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?NPM_TOKEN\s*=\s*(.*?)\s*$/.exec(line);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, "$2");
  }
  return "";
}

// ------------------------------------------------------------------ preconditions

const [major] = process.versions.node.split(".").map(Number);
if (major < 24) fail(`Node 24 or later is required (this is ${process.version})`);

const pkgs = ORDER.map((d) => ({ dir: `packages/${d}`, json: JSON.parse(readFileSync(join(ROOT, "packages", d, "package.json"), "utf8")) }));
const version = pkgs[0].json.version;
for (const p of pkgs) {
  if (p.json.version !== version) fail(`${p.json.name} is ${p.json.version}, expected ${version}: all packages release together`);
  if (p.json.private) fail(`${p.json.name} is private`);
  if (p.json.publishConfig?.access !== "public") fail(`${p.json.name} has no publishConfig.access "public"`);
  for (const [dep, range] of Object.entries(p.json.dependencies ?? {})) {
    if (dep.startsWith("@appport/search") && range !== version) fail(`${p.json.name} depends on ${dep}@${range}, not exactly ${version}`);
  }
}
if (!flag("allow-dirty")) {
  const status = sh("git", ["status", "--porcelain"]).stdout.trim();
  if (status) fail(`the working tree is not clean; commit first (or pass --allow-dirty for a dry run):\n${status}`);
}
const tag = opt("tag") ?? (version.includes("-") ? "next" : "latest");
const npmToken = token();
if (!dryRun && !npmToken) fail("NPM_TOKEN is not set (environment, or NPM_TOKEN=... in .env.local)");

// ------------------------------------------------------------------ build and verify contents

if (!flag("skip-build")) {
  console.log("building all packages from clean …");
  const b = sh("npm", ["run", "build"], { stdio: "inherit" });
  if (b.status !== 0) fail("the build failed");
}
for (const p of pkgs) {
  const r = sh("npm", ["pack", "--dry-run", "--json", "-w", p.dir]);
  if (r.status !== 0) fail(`npm pack failed for ${p.json.name}: ${r.stderr.slice(0, 400)}`);
  const files = JSON.parse(r.stdout)[0].files.map((f) => f.path);
  const unexpected = files.filter((f) => !ALLOWED.test(f));
  if (unexpected.length) fail(`${p.json.name} would include unexpected files: ${unexpected.join(", ")}`);
  for (const [sub, target] of Object.entries(p.json.exports ?? {})) {
    const paths = typeof target === "string" ? [target] : Object.values(target);
    for (const t of paths) if (!files.includes(t.replace(/^\.\//, ""))) fail(`${p.json.name} export "${sub}" points at ${t}, which is not in the package`);
  }
  for (const bin of Object.values(p.json.bin ?? {})) if (!files.includes(bin)) fail(`${p.json.name} bin ${bin} is not in the package`);
}
console.log(`contents verified for ${pkgs.length} packages at ${version}`);

// ------------------------------------------------------------------ publish

const userconfig = mkdtempSync(join(tmpdir(), "appport-publish-"));
const npmrc = join(userconfig, ".npmrc");
// npm expands ${NPM_TOKEN} from the environment when it reads this file: the token is not in it.
writeFileSync(npmrc, "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nregistry=https://registry.npmjs.org/\n", { mode: 0o600 });
const env = { ...process.env, NPM_TOKEN: npmToken || "dry-run-no-token" };
const published = [];
const skipped = [];
try {
  if (!dryRun) {
    const who = sh("npm", ["whoami", "--userconfig", npmrc], { env });
    if (who.status !== 0) fail("npm rejected NPM_TOKEN (npm whoami failed); check the token and its publish rights for the @appport scope");
    console.log(`authenticated to npm as ${who.stdout.trim()}`);
  }
  for (const p of pkgs) {
    const id = `${p.json.name}@${version}`;
    const seen = sh("npm", ["view", id, "version", "--userconfig", npmrc], { env });
    if (seen.status === 0 && seen.stdout.trim() === version) {
      console.log(`skip ${id}: already on npm`);
      skipped.push(id);
      continue;
    }
    const argv = ["publish", "-w", p.dir, "--access", "public", "--tag", tag, "--userconfig", npmrc];
    if (dryRun) argv.push("--dry-run");
    if (flag("provenance")) argv.push("--provenance");
    console.log(`${dryRun ? "dry-run " : ""}publish ${id} (tag ${tag})`);
    const r = sh("npm", argv, { env, stdio: ["ignore", "inherit", "inherit"] });
    if (r.status !== 0) fail(`publishing ${id} failed. Packages before it are published; fix the cause and re-run (published versions are skipped).`);
    published.push(id);
  }
  if (!dryRun) {
    for (const id of published) {
      let ok = false;
      for (let i = 0; i < 10 && !ok; i++) {
        ok = sh("npm", ["view", id, "version", "--userconfig", npmrc], { env }).status === 0;
        if (!ok) await new Promise((r) => setTimeout(r, 3000));
      }
      if (!ok) fail(`${id} was published but is not visible on the registry yet; check it before announcing`);
    }
  }
} finally {
  rmSync(userconfig, { recursive: true, force: true });
}
console.log(`${dryRun ? "dry run complete" : "published"}: ${published.length} package(s)${skipped.length ? `, skipped ${skipped.length} already published` : ""}`);
