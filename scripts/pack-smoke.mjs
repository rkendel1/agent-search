#!/usr/bin/env node
// Packed-artifact smoke test: proves the npm tarballs work outside this repository.
//
//   npm run pack:smoke [-- --skip-build] [-- --keep]
//
// 1. build, 2. npm pack every package, 3. install the tarballs into a new consumer project in a
// temporary directory (external dependencies come from the npm registry), 4. import every public
// export and typecheck a TypeScript consumer against the shipped declarations, 5. run the
// installed CLI, 6. initialize two installations (A and B) with it, 7. publish a resource on A
// through the ownership flow, 8. run A's local verification, 9. federate A → B with a pinned
// signing-key fingerprint and check B holds the record with a valid signature, 10. restart both
// and check the identity, the import and search survive.
//
// Exit status 0 only if every step passed. It publishes nothing to npm.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const ORDER = ["retrieval", "web", "core", "index", "browser", "ingest", "search"];
const args = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "appport-search-pack-smoke-"));
const procs = new Set();
const steps = [];
const t0 = Date.now();

function step(name, detail = "") {
  steps.push({ name, ok: true, detail });
  console.log(`ok   ${name}${detail ? `: ${detail}` : ""}`);
}
function sh(cmd, argv, options = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} exited ${r.status}\n${(r.stderr || r.stdout || "").slice(-2000)}`);
  return r.stdout;
}
const free = async () => {
  const s = netServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
};
async function until(fn, what, ms = 60_000) {
  const end = Date.now() + ms;
  let last = "no result yet";
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e.message;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; last: ${last}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
async function call(base, method, path, key, body) {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  return j;
}

try {
  // ---------------------------------------------------------------- 1-2. build and pack
  if (!args.includes("--skip-build")) {
    sh("npm", ["run", "build"], { cwd: ROOT });
    step("build");
  }
  const tarballs = join(work, "tarballs");
  mkdirSync(tarballs);
  for (const d of ORDER) sh("npm", ["pack", "-w", `packages/${d}`, "--pack-destination", tarballs], { cwd: ROOT });
  const tgz = readdirSync(tarballs);
  if (tgz.length !== ORDER.length) throw new Error(`expected ${ORDER.length} tarballs, got ${tgz.join(", ")}`);
  step("npm pack", tgz.join(" "));

  // ---------------------------------------------------------------- 3. clean consumer install
  const app = join(work, "consumer");
  mkdirSync(app);
  const deps = {};
  for (const d of ORDER) {
    const name = JSON.parse(readFileSync(join(ROOT, "packages", d, "package.json"), "utf8")).name;
    deps[name] = `file:${join(tarballs, tgz.find((f) => f.startsWith(`appport-${d === "search" ? "search-0" : `search-${d}-`}`)))}`;
  }
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module", dependencies: deps }, null, 2));
  sh("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: app });
  const ls = sh("npm", ["ls", "--all", "--json"], { cwd: app });
  const tree = JSON.stringify(JSON.parse(ls));
  if (tree.includes("agent-search/packages")) throw new Error("the consumer resolved a package from the source checkout");
  step("install tarballs into a clean consumer", `${Object.keys(deps).length} packages + registry dependencies`);

  // ---------------------------------------------------------------- 4. public APIs and types
  const importer = join(app, "imports.mjs");
  const specifiers = ["@appport/search", "@appport/search/client", "@appport/search/appport", ...ORDER.filter((d) => d !== "search").map((d) => `@appport/search-${d}`)];
  writeFileSync(importer, `const out = {};\nfor (const s of ${JSON.stringify(specifiers)}) out[s] = Object.keys(await import(s)).length;\nconst ui = import.meta.resolve("@appport/search/ui/appport-search.js");\nout.ui = ui.endsWith("ui/appport-search.js");\nconsole.log(JSON.stringify(out));\n`);
  const counts = JSON.parse(sh(process.execPath, [importer], { cwd: app }));
  for (const s of specifiers) if (!(counts[s] > 0)) throw new Error(`${s} exports nothing`);
  if (!counts.ui) throw new Error("the UI script export does not resolve");
  step("import every public entry point", specifiers.map((s) => `${s}:${counts[s]}`).join(" "));
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true, noEmit: true, skipLibCheck: false, types: ["node"] }, files: ["consumer.ts"] }));
  writeFileSync(join(app, "consumer.ts"), `import { SearchRuntime, loadConfig, type SearchConfig } from "@appport/search";
import { SearchClient } from "@appport/search/client";
import { ResourceLedger } from "@appport/search-core";
import { FederationFeed, FileKeyCustody, type KeyCustody } from "@appport/search-ingest";
import { Retriever } from "@appport/search-retrieval";
const config: SearchConfig = loadConfig({}, { dataDir: "x" });
const custody: KeyCustody = new FileKeyCustody("k.json");
export const used = [SearchRuntime, SearchClient, ResourceLedger, FederationFeed, Retriever, config.storage, custody.kind];
`);
  // Typecheck with the repository's TypeScript and @types/node (dev tools, not runtime dependencies).
  // Strict: skipLibCheck is off, so every shipped .d.ts is checked. Known upstream issue:
  // @appport/services' declarations import "express" without depending on @types/express (TS7016).
  // It is reported, not hidden; any other error fails.
  const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", app, "--typeRoots", join(ROOT, "node_modules/@types")], { cwd: app, encoding: "utf8" });
  const errors = (tsc.stdout + tsc.stderr).split("\n").filter((l) => /error TS\d+/.test(l));
  const upstream = errors.filter((l) => l.includes("node_modules/@appport/services/") && l.includes("TS7016") && l.includes("'express'"));
  const ours = errors.filter((l) => !upstream.includes(l));
  if (ours.length) throw new Error(`typecheck failed:\n${ours.join("\n")}`);
  step("typecheck a strict TypeScript consumer against the shipped declarations", upstream.length ? `0 errors in @appport/search*; ${upstream.length} known upstream TS7016 errors in @appport/services (missing @types/express)` : "0 errors");

  // ---------------------------------------------------------------- 5. the installed CLI
  const bin = join(app, "node_modules/.bin/appport-search");
  if (!existsSync(bin)) throw new Error("the appport-search bin was not installed");
  const help = sh(bin, ["help"], { cwd: app });
  const v = sh(bin, ["version"], { cwd: app }).trim();
  if (v !== JSON.parse(readFileSync(join(ROOT, "packages/search/package.json"), "utf8")).version) throw new Error(`version reports ${v}`);
  if (!/appport-search/.test(help)) throw new Error("help output is unexpected");
  step("installed CLI runs", bin.replace(work, "$TMP"));

  // ---------------------------------------------------------------- 6-8. installation A publishes and verifies
  const files = new Map();
  const origin = createServer((req, res) => {
    const f = files.get(req.url);
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": f.type });
    res.end(f.body);
  });
  await new Promise((r) => origin.listen(0, "127.0.0.1", r));
  const D = origin.address().port;
  const [aPort, bPort] = [await free(), await free()];
  const aDir = join(work, "a");
  const bDir = join(work, "b");
  const baseEnv = { ...process.env, APPPORT_SEARCH_API_KEY: "", APPPORT_SEARCH_LOG: "silent" };
  const envA = { ...baseEnv, APPPORT_SEARCH_NETWORK_NAME: "Smoke A", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(D) };
  const cli = (dir, env, ...a) => sh(bin, [...a, "--data-dir", dir], { cwd: app, env });
  cli(aDir, envA, "init", "--no-key", "--port", String(aPort));
  const aAdmin = JSON.parse(cli(aDir, envA, "key", "create", "--name", "ops", "--permissions", "search.read,search.admin", "--json")).secret;
  const startProc = async (dir, port, env) => {
    const p = spawn(bin, ["start", "--data-dir", dir, "--port", String(port)], { cwd: app, env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    procs.add(p);
    const exited = new Promise((r) => p.once("exit", (c) => r(c)));
    const url = `http://127.0.0.1:${port}`;
    const up = await Promise.race([until(() => fetch(`${url}/healthz`).then((r) => r.ok), `${dir} up`).then(() => true), exited.then(() => false)]);
    if (!up) throw new Error(`${dir} exited at startup: ${err.slice(-1000)}`);
    return { p, url };
  };
  const stopProc = async (x) => {
    const done = new Promise((r) => x.p.once("exit", r));
    x.p.kill("SIGTERM");
    await done;
    procs.delete(x.p);
  };
  let A = await startProc(aDir, aPort, envA);
  const card = { name: "Smoke Route Planner", description: "Plans routes for the pack smoke test", version: "1.0.0", supportedInterfaces: [{ url: `http://127.0.0.1:${D}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "route", name: "Route planning", description: "Plans a route", tags: ["routes"] }] };
  files.set("/.well-known/agent-card.json", { type: "application/json", body: JSON.stringify(card) });
  const publisher = await call(A.url, "POST", "/v1/admin/publishers", aAdmin, { name: "Smoke Publisher" });
  const draft = await call(A.url, "POST", "/v1/publications", publisher.secret, { protocol: "a2a", url: `http://127.0.0.1:${D}/.well-known/agent-card.json` });
  const pubId = draft.publication.id;
  const ch = await call(A.url, "POST", `/v1/publications/${pubId}/challenges`, publisher.secret, { method: "http" });
  files.set("/.well-known/appport-search-verification.txt", { type: "text/plain", body: ch.instructions.content + "\n" });
  await call(A.url, "POST", `/v1/publications/${pubId}/challenges/${ch.id}/verify`, publisher.secret);
  await call(A.url, "POST", `/v1/publications/${pubId}/publish`, publisher.secret);
  const published = await until(async () => {
    const p = await call(A.url, "GET", `/v1/publications/${pubId}`, publisher.secret);
    return p.state === "published" && p.resource?.id ? { ...p, resourceId: p.resource.id } : null;
  }, "publication published");
  step("A: publish a resource through the ownership challenge", `${pubId} → ${published.resourceId}`);
  await call(A.url, "POST", `/v1/admin/resources/${encodeURIComponent(published.resourceId)}/verification`, aAdmin, {});
  const descriptor = (v) => v.checks?.find((c) => c.target === "a2a:descriptor");
  const verified = await until(async () => {
    const v = await call(A.url, "GET", `/v1/resources/${encodeURIComponent(published.resourceId)}/verification`, aAdmin);
    return descriptor(v) ? v : null;
  }, "A's local verification");
  if (descriptor(verified).result !== "passed") throw new Error(`A's descriptor check is ${descriptor(verified).result}: ${JSON.stringify(verified.checks).slice(0, 400)}`);
  step("A: local verification", `a2a:descriptor ${descriptor(verified).result}`);

  // ---------------------------------------------------------------- 9. signed federation A → B
  const identityA = JSON.parse(cli(aDir, envA, "federation", "identity", "--json"));
  const fingerprint = identityA.identity.keys.find((k) => k.kid === identityA.identity.currentKid).fingerprint;
  const fedKey = (await call(A.url, "POST", "/v1/admin/federation/keys", aAdmin, { name: "smoke-b" })).secret;
  const envB = { ...baseEnv, APPPORT_SEARCH_NETWORK_NAME: "Smoke B", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D},${aPort}`, PEER_A_KEY: fedKey };
  cli(bDir, envB, "init", "--no-key", "--port", String(bPort));
  const bAdmin = JSON.parse(cli(bDir, envB, "key", "create", "--name", "ops", "--permissions", "search.read,search.admin", "--json")).secret;
  let B = await startProc(bDir, bPort, envB);
  const peer = (await call(B.url, "POST", "/v1/admin/peers", bAdmin, { name: "Smoke A", baseUrl: A.url, networkId: identityA.identity.networkId, credentialEnv: "PEER_A_KEY", fingerprint })).peer;
  if (peer.trust.pinnedFingerprint !== fingerprint) throw new Error(`the fingerprint was not pinned: ${JSON.stringify(peer.trust)}`);
  await call(B.url, "POST", `/v1/admin/peers/${peer.id}`, bAdmin, { enabled: true, policy: { newPublications: "automatic", updates: "automatic", visible: true, requireLocalVerification: false } });
  const imported = await until(async () => {
    await call(B.url, "POST", `/v1/admin/peers/${peer.id}/sync`, bAdmin).catch(() => undefined);
    const imps = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports;
    return imps.find((i) => i.status === "applied" && i.remotePublicationId === pubId);
  }, "B to apply A's signed record", 90_000);
  const trust = (await call(B.url, "GET", `/v1/admin/peers/${peer.id}`, bAdmin)).peer.trust;
  if (trust.state !== "trusted" || trust.keys[0]?.fingerprint !== fingerprint) throw new Error(`trust after the first sync: ${JSON.stringify(trust)}`);
  if (imported.signature?.fingerprint !== fingerprint) throw new Error(`the import is not signed by A's pinned key: ${JSON.stringify(imported.signature)}`);
  const searchB = async () => {
    const r = await call(B.url, "POST", "/v1/search", bAdmin, { q: "Smoke Route Planner", filters: { origin: ["federated"] } });
    return r.results.find((x) => x.id === imported.resourceId);
  };
  const hit = await until(searchB, "the federated result on B", 60_000);
  if (hit.federation?.signature?.state !== "valid-current") throw new Error(`signature state on B is ${hit.federation?.signature?.state}`);
  step("B: signed federation from A", `import ${imported.id}, signature ${hit.federation.signature.state} by ${imported.signature.kid}`);

  // ---------------------------------------------------------------- 10. restart both
  await Promise.all([stopProc(A), stopProc(B)]);
  A = await startProc(aDir, aPort, envA);
  B = await startProc(bDir, bPort, envB);
  const again = JSON.parse(cli(aDir, envA, "federation", "identity", "--json"));
  if (again.identity.networkId !== identityA.identity.networkId || again.identity.currentKid !== identityA.identity.currentKid) throw new Error("A's identity changed across a restart");
  if (again.custody.holdsCurrent !== true) throw new Error("A lost its signing key across a restart");
  const after = await until(searchB, "the federated result on B after restart", 60_000);
  if (after.federation?.signature?.state !== "valid-current") throw new Error(`after restart the signature state is ${after.federation?.signature?.state}`);
  await call(B.url, "POST", `/v1/admin/peers/${peer.id}/sync`, bAdmin);
  const imps = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.filter((i) => i.remotePublicationId === pubId);
  if (imps.length !== 1) throw new Error(`expected one import after restart and re-sync, found ${imps.length}`);
  const aVer = await call(A.url, "GET", `/v1/resources/${encodeURIComponent(published.resourceId)}/verification`, aAdmin);
  if (descriptor(aVer)?.result !== "passed") throw new Error(`A's verification after restart: ${JSON.stringify(aVer.checks).slice(0, 300)}`);
  step("restart both: identity, key, import, verification and search persist");
  await Promise.all([stopProc(A), stopProc(B)]);
  origin.close();
  console.log(`pack smoke: ${steps.length} steps passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (e) {
  console.error(`FAIL ${e.message}`);
  process.exitCode = 1;
} finally {
  for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL");
  if (args.includes("--keep")) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
}
