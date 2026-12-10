#!/usr/bin/env node
// Upgrade proof: data written by an earlier build is served by this one, and the documented
// rollback (restore the pre-upgrade backup, run the earlier build) works.
//
//   node scripts/upgrade-proof.mjs [--from <git-ref>] [--keep]
//
// 1. Check out --from (default: the Slice 10 tip, b3a0d01) in a temporary git worktree; npm ci; build.
// 2. With that build: installations A and B; A publishes through the ownership challenge; B peers
//    with A (fingerprint pinned when the earlier build has signing) and imports the record.
// 3. Stop both; take an offline backup of both data directories.
// 4. Start both with THIS checkout's build on the same data directories. Check: configuration
//    loads; A's network id, current key and custody are unchanged; B's import keeps its provenance
//    and signature; existing API keys work; search finds the import; A publishes a second resource
//    and B's continued sync applies it, signed.
// 5. Rollback: stop; restore the backups; start the earlier build; identity and B's search answer as before.
//
// Exit status 0 only if every step passed. Publishes nothing anywhere; the worktree is removed.

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createServer as netServer } from "node:net";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const FROM = args.includes("--from") ? args[args.indexOf("--from") + 1] : "b3a0d01";
const work = mkdtempSync(join(tmpdir(), "appport-search-upgrade-"));
const tree = join(work, "from");
const procs = new Set();
const steps = [];
const t0 = Date.now();

function step(name, detail = "") {
  steps.push(name);
  console.log(`ok   ${name}${detail ? `: ${detail}` : ""}`);
}
function sh(cmd, argv, options = {}) {
  const r = spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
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

const OLD = join(tree, "packages/search/dist/src/cli.js");
const NEW = join(ROOT, "packages/search/dist/src/cli.js");

try {
  // ---------------------------------------------------------------- 1. the earlier build
  const fromCommit = sh("git", ["rev-parse", "--short", FROM], { cwd: ROOT }).trim();
  sh("git", ["worktree", "add", "--detach", tree, fromCommit], { cwd: ROOT });
  sh("npm", ["ci", "--no-audit", "--no-fund"], { cwd: tree });
  sh("npm", ["run", "build"], { cwd: tree });
  step("earlier build", `${FROM} (${fromCommit}) in a worktree`);
  const current = sh("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).trim();
  const dirty = sh("git", ["status", "--porcelain"], { cwd: ROOT }).trim() ? " + uncommitted changes" : "";

  // ---------------------------------------------------------------- 2. populate with it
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
  const envA = { ...baseEnv, APPPORT_SEARCH_NETWORK_NAME: "Upgrade A", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(D) };
  const run = (bin, dir, env, ...a) => sh(process.execPath, [bin, ...a, "--data-dir", dir], { env });
  const startProc = async (bin, dir, port, env) => {
    const p = spawn(process.execPath, [bin, "start", "--data-dir", dir, "--port", String(port)], { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    procs.add(p);
    const exited = new Promise((r) => p.once("exit", (c) => r(c)));
    const url = `http://127.0.0.1:${port}`;
    const up = await Promise.race([until(() => fetch(`${url}/healthz`).then((r) => r.ok), `${dir} up`).then(() => true), exited.then(() => false)]);
    if (!up) throw new Error(`${dir} exited at startup: ${err.slice(-1500)}`);
    return { p, url, err: () => err };
  };
  const stopProc = async (x) => {
    const done = new Promise((r) => x.p.once("exit", r));
    x.p.kill("SIGTERM");
    await done;
    procs.delete(x.p);
  };
  async function publish(A, aAdmin, name, path) {
    const card = { name, description: `${name} for the upgrade proof`, version: "1.0.0", supportedInterfaces: [{ url: `http://127.0.0.1:${D}${path}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "s", name, description: name, tags: ["upgrade"] }] };
    files.set(`${path}/.well-known/agent-card.json`, { type: "application/json", body: JSON.stringify(card) });
    const publisher = await call(A.url, "POST", "/v1/admin/publishers", aAdmin, { name: `${name} Publisher` });
    const draft = await call(A.url, "POST", "/v1/publications", publisher.secret, { protocol: "a2a", url: `http://127.0.0.1:${D}${path}/.well-known/agent-card.json` });
    const pubId = draft.publication.id;
    const ch = await call(A.url, "POST", `/v1/publications/${pubId}/challenges`, publisher.secret, { method: "http" });
    files.set("/.well-known/appport-search-verification.txt", { type: "text/plain", body: ch.instructions.content + "\n" });
    await call(A.url, "POST", `/v1/publications/${pubId}/challenges/${ch.id}/verify`, publisher.secret);
    await call(A.url, "POST", `/v1/publications/${pubId}/publish`, publisher.secret);
    await until(async () => (await call(A.url, "GET", `/v1/publications/${pubId}`, publisher.secret)).state === "published", `${name} published`);
    return pubId;
  }

  run(OLD, aDir, envA, "init", "--no-key", "--port", String(aPort));
  const aAdmin = JSON.parse(run(OLD, aDir, envA, "key", "create", "--name", "ops", "--permissions", "search.read,search.admin", "--json")).secret;
  let A = await startProc(OLD, aDir, aPort, envA);
  const pub1 = await publish(A, aAdmin, "Upgrade Route Planner", "");
  let identityBefore;
  try {
    identityBefore = JSON.parse(run(OLD, aDir, envA, "federation", "identity", "--json"));
  } catch {
    identityBefore = null; // the earlier build has no signing identity
  }
  const netBefore = JSON.parse(run(OLD, aDir, envA, "federation", "info", "--json"));
  const fingerprint = identityBefore?.identity.keys.find((k) => k.kid === identityBefore.identity.currentKid).fingerprint;
  const fedKey = (await call(A.url, "POST", "/v1/admin/federation/keys", aAdmin, { name: "upgrade-b" })).secret;
  const envB = { ...baseEnv, APPPORT_SEARCH_NETWORK_NAME: "Upgrade B", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D},${aPort}`, PEER_A_KEY: fedKey };
  run(OLD, bDir, envB, "init", "--no-key", "--port", String(bPort));
  const bAdmin = JSON.parse(run(OLD, bDir, envB, "key", "create", "--name", "ops", "--permissions", "search.read,search.admin", "--json")).secret;
  let B = await startProc(OLD, bDir, bPort, envB);
  const peer = (await call(B.url, "POST", "/v1/admin/peers", bAdmin, { name: "Upgrade A", baseUrl: A.url, networkId: netBefore.network?.id ?? netBefore.identity?.networkId ?? netBefore.networkId, credentialEnv: "PEER_A_KEY", ...(fingerprint ? { fingerprint } : {}) })).peer;
  await call(B.url, "POST", `/v1/admin/peers/${peer.id}`, bAdmin, { enabled: true, policy: { newPublications: "automatic", updates: "automatic", visible: true, requireLocalVerification: false } });
  const syncUntil = (remoteId, what) =>
    until(async () => {
      await call(B.url, "POST", `/v1/admin/peers/${peer.id}/sync`, bAdmin).catch(() => undefined);
      return (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.find((i) => i.status === "applied" && i.remotePublicationId === remoteId);
    }, what, 90_000);
  const imp1 = await syncUntil(pub1, "B to import A's record (earlier build)");
  const search = async (q) => (await call(B.url, "POST", "/v1/search", bAdmin, { q, filters: { origin: ["federated"] } })).results;
  const hitBefore = await until(async () => (await search("Upgrade Route Planner")).find((x) => x.id === imp1.resourceId), "the federated result (earlier build)");
  step("populated with the earlier build", `A published ${pub1}; B imported ${imp1.id}${fingerprint ? `, signed by ${imp1.signature?.kid}` : " (unsigned protocol)"}`);

  // ---------------------------------------------------------------- 3. backup
  await Promise.all([stopProc(A), stopProc(B)]);
  const aBackup = join(work, "a.backup");
  const bBackup = join(work, "b.backup");
  cpSync(aDir, aBackup, { recursive: true });
  cpSync(bDir, bBackup, { recursive: true });
  step("offline backup of both data directories");

  // ---------------------------------------------------------------- 4. upgrade in place
  A = await startProc(NEW, aDir, aPort, envA);
  B = await startProc(NEW, bDir, bPort, envB);
  step("this build starts on the earlier data", `${current}${dirty}; configuration validated`);
  const identityAfter = JSON.parse(run(NEW, aDir, envA, "federation", "identity", "--json"));
  if (identityBefore) {
    if (identityAfter.identity.networkId !== identityBefore.identity.networkId) throw new Error("A's network id changed on upgrade");
    if (identityAfter.identity.currentKid !== identityBefore.identity.currentKid) throw new Error("A's current signing key changed on upgrade");
    if (identityAfter.custody.holdsCurrent !== true) throw new Error(`A's custody after upgrade: ${JSON.stringify(identityAfter.custody)}`);
  } else if (identityAfter.identity.networkId !== (netBefore.network?.id ?? netBefore.identity?.networkId ?? netBefore.networkId)) throw new Error("A's network id changed on upgrade");
  step(identityBefore ? "A's network identity and signing key unchanged" : "A's network id unchanged; its first signing key was created on upgrade", `${identityAfter.identity.networkId} ${identityAfter.identity.currentKid}, custody ${identityAfter.custody.state ?? (identityAfter.custody.holdsCurrent ? "holds current" : "?")}`);
  if (!identityBefore) {
    // Documented migration from the unsigned protocol (docs/guides/federation-trust.md): the
    // peer is trust-pending with legacyUnsigned=refuse, so its unsigned imports are withheld until
    // the operator approves the peer's key, confirmed out of band. Nothing is deleted.
    const withheld = !(await search("Upgrade Route Planner")).some((x) => x.id === imp1.resourceId);
    if (!withheld) throw new Error("an unsigned import stayed visible after upgrade under legacyUnsigned=refuse");
    const keptImp = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.find((i) => i.id === imp1.id);
    if (!keptImp) throw new Error("the unsigned import was deleted on upgrade");
    await call(B.url, "POST", `/v1/admin/peers/${peer.id}/sync`, bAdmin).catch(() => undefined);
    const aFp = identityAfter.identity.keys.find((k) => k.kid === identityAfter.identity.currentKid).fingerprint;
    await call(B.url, "POST", `/v1/admin/peers/${peer.id}/trust`, bAdmin, { action: "approve", fingerprint: aFp, reason: "upgrade proof: confirmed out of band" });
    await until(async () => {
      await call(B.url, "POST", `/v1/admin/peers/${peer.id}/sync`, bAdmin).catch(() => undefined);
      const i = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.find((x) => x.id === imp1.id);
      return i?.signature?.fingerprint === aFp && i.history?.some((h) => h.action === "signature-upgrade");
    }, "the legacy import to be upgraded in place after approval", 90_000);
    step("legacy unsigned import withheld after upgrade, then upgraded in place once the operator approved A's key", "signature-upgrade");
  }
  const imp1After = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.find((i) => i.id === imp1.id);
  if (!imp1After || imp1After.status !== "applied" || imp1After.resourceId !== imp1.resourceId) throw new Error(`B's import after upgrade: ${JSON.stringify(imp1After).slice(0, 400)}`);
  if (fingerprint && imp1After.signature?.fingerprint !== fingerprint) throw new Error("B's import lost its signature evidence");
  if (!imp1After.signature) throw new Error("B's import carries no signature evidence after upgrade");
  const hitAfter = await until(async () => (await search("Upgrade Route Planner")).find((x) => x.id === imp1.resourceId), "the federated result after upgrade");
  const aNet = netBefore.network?.id ?? netBefore.identity?.networkId ?? netBefore.networkId;
  if (!hitAfter.federation || !JSON.stringify(hitAfter.federation).includes(aNet)) throw new Error(`provenance after upgrade does not name A's network: ${JSON.stringify(hitAfter.federation).slice(0, 400)}`);
  if (hitBefore.federation && JSON.stringify(hitBefore.federation).includes(aNet) !== true) throw new Error("provenance before upgrade did not name A's network");
  step("B's import, provenance and search survive; pre-upgrade API keys work", `signature ${hitAfter.federation?.signature?.state ?? "n/a"}`);
  const pub2 = await publish(A, aAdmin, "Upgrade Weather Agent", "/w");
  const imp2 = await syncUntil(pub2, "B to import the post-upgrade record");
  if (imp2.signature?.fingerprint !== identityAfter.identity.keys.find((k) => k.kid === identityAfter.identity.currentKid).fingerprint) throw new Error(`the post-upgrade record is not signed by A's current key: ${JSON.stringify(imp2.signature)}`);
  await until(async () => (await search("Upgrade Weather Agent")).find((x) => x.id === imp2.resourceId), "the post-upgrade result on B");
  const dupes = (await call(B.url, "GET", "/v1/admin/imports", bAdmin)).imports.filter((i) => i.remotePublicationId === pub1).length;
  if (dupes !== 1) throw new Error(`expected one import of the first record, found ${dupes}`);
  step("publish and continued signed sync work after upgrade", `${pub2} → ${imp2.id}, signed by ${imp2.signature.kid}; no duplicates`);

  // ---------------------------------------------------------------- 5. rollback by restore
  await Promise.all([stopProc(A), stopProc(B)]);
  rmSync(aDir, { recursive: true, force: true });
  rmSync(bDir, { recursive: true, force: true });
  cpSync(aBackup, aDir, { recursive: true });
  cpSync(bBackup, bDir, { recursive: true });
  A = await startProc(OLD, aDir, aPort, envA);
  B = await startProc(OLD, bDir, bPort, envB);
  const rolled = await until(async () => (await search("Upgrade Route Planner")).find((x) => x.id === imp1.resourceId), "the federated result after rollback");
  if (identityBefore) {
    const idRolled = JSON.parse(run(OLD, aDir, envA, "federation", "identity", "--json"));
    if (idRolled.identity.currentKid !== identityBefore.identity.currentKid) throw new Error("rollback changed A's key");
  }
  step("rollback: the backup restored under the earlier build serves the pre-upgrade state", `result ${rolled.id}`);
  await Promise.all([stopProc(A), stopProc(B)]);
  origin.close();
  console.log(`upgrade proof ${FROM} → ${current}${dirty}: ${steps.length} steps passed in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
} catch (e) {
  console.error(`FAIL ${e.message}`);
  process.exitCode = 1;
} finally {
  for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL");
  try {
    sh("git", ["worktree", "remove", "--force", tree], { cwd: ROOT });
  } catch {
    /* not created */
  }
  if (args.includes("--keep")) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
}
