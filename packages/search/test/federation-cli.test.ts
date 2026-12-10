import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * The operator's federation commands through the real binary: installation A runs as a server;
 * installation B's operator uses only the CLI (federation info, peer add/list/show/enable/policy/
 * sync/syncs/imports/remove). The peer key reaches B through an environment variable named in the
 * peer's configuration, never as an argument and never in B's data directory.
 */

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
let root = "";
let aPort = 0;
let aProc: ChildProcess | null = null;
let aNet = "";
let fedKey = "";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

const envFor = (name: string, extra: Record<string, string> = {}) => ({ ...process.env, APPPORT_SEARCH_API_KEY: "", APPPORT_SEARCH_NETWORK_NAME: name, APPPORT_SEARCH_LOG: "silent", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(aPort), ...extra });
async function cli(dir: string, env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const r = await run(process.execPath, [CLI, ...args, "--data-dir", join(root, dir)], { env });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, stdout: x.stdout, stderr: x.stderr };
  }
}
const A = (...a: string[]) => cli("a", envFor("Installation A"), ...a);
const B = (...a: string[]) => cli("b", envFor("Installation B", { PEER_A_KEY: fedKey }), ...a);

async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "appport-search-fed-cli-"));
  aPort = await freePort();
  assert.equal((await A("init", "--no-key", "--port", String(aPort))).code, 0);
  assert.equal((await B("init", "--no-key", "--port", String(await freePort()))).code, 0);
  aProc = spawn(process.execPath, [CLI, "start", "--data-dir", join(root, "a"), "--port", String(aPort)], { env: envFor("Installation A"), stdio: "ignore" });
  await until(() => fetch(`http://127.0.0.1:${aPort}/healthz`).then((r) => r.ok), "A started");
});

after(async () => {
  if (aProc && aProc.exitCode === null) aProc.kill("SIGTERM");
  rmSync(root, { recursive: true, force: true });
});

let peerId = "";
let aFp = "";

test("federation info and key create on A", async () => {
  const info = JSON.parse((await A("federation", "info", "--json")).stdout);
  assert.match(info.network.id, /^net_[a-f0-9]{24}$/);
  assert.equal(info.network.name, "Installation A");
  assert.equal(info.scope, "public");
  aNet = info.network.id;
  const human = (await A("federation", "info")).stdout;
  assert.match(human, new RegExp(`peer add --network-id ${aNet}`));
  const k = JSON.parse((await A("federation", "key", "create", "--name", "installation-b", "--json")).stdout);
  assert.deepEqual(k.key.permissions, ["search.federate"]);
  assert.deepEqual(k.key.scopes, ["public"]);
  assert.deepEqual(k.key.origins, []);
  fedKey = k.secret;
  assert.equal((await A("federation", "key", "create")).code, 1, "--name required");
  // Slice 10: the signing identity, public keys only.
  const id = JSON.parse((await A("federation", "identity", "--json")).stdout);
  assert.equal(id.identity.networkId, aNet);
  assert.equal(id.custody.holdsCurrent, true);
  aFp = id.identity.keys[0].fingerprint;
  const idHuman = (await A("federation", "identity")).stdout;
  assert.match(idHuman, /Private keys are never shown/);
  assert.ok(!/PRIVATE KEY|"d":/.test(idHuman + JSON.stringify(id)), "no private key material");
  assert.match(human, new RegExp(`fingerprint ${aFp.replace(":", ":")}`));
});

test("peer add/list/show/enable/policy/sync/syncs/imports/remove on B", async () => {
  const bad = await B("peer", "add", "--name", "A", "--url", `http://127.0.0.1:${aPort}`, "--network-id", `http://127.0.0.1:${aPort}`);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /network id/);
  const added = JSON.parse((await B("peer", "add", "--name", "Installation A", "--url", `http://127.0.0.1:${aPort}`, "--network-id", aNet, "--credential-env", "PEER_A_KEY", "--json")).stdout);
  peerId = added.id;
  assert.equal(added.enabled, false, "added disabled");
  assert.deepEqual(added.policy, { newPublications: "review", updates: "review", visible: false, requireLocalVerification: true, legacyUnsigned: "refuse", acceptLinkedRotations: false }, "least permissive by default");
  assert.equal(added.trust.state, "pending", "registered without a fingerprint: nothing is trusted yet");
  assert.match((await B("peer", "list")).stdout, new RegExp(peerId));
  assert.equal((await B("peer", "sync", peerId)).stdout.trim().startsWith("skipped"), true, "disabled peers are not synced");
  await B("peer", "enable", peerId);
  const pol = await B("peer", "policy", peerId, "--new", "automatic", "--visible", "true");
  assert.equal(pol.code, 0, pol.stderr);
  // First contact: the key A presents is fetched, not trusted. The sync stops at the trust gate.
  const gated = await B("peer", "sync", peerId);
  assert.equal(gated.code, 1, gated.stdout);
  assert.match(gated.stdout, /trust-pending/);
  const pendingShow = (await B("peer", "show", peerId)).stdout;
  assert.match(pendingShow, new RegExp(`CANDIDATE .* ${aFp}`));
  // A wrong fingerprint trusts nothing; the one A's operator gave out does.
  const wrong = await B("peer", "trust", peerId, "approve", "--fingerprint", "sha256:" + "0".repeat(64));
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /does not match/);
  const approved = JSON.parse((await B("peer", "trust", peerId, "approve", "--fingerprint", aFp, "--json")).stdout);
  assert.equal(approved.trust.state, "trusted");
  assert.equal(approved.trust.keys[0].fingerprint, aFp);
  const sync = await B("peer", "sync", peerId);
  assert.equal(sync.code, 0, sync.stdout + sync.stderr);
  assert.match(sync.stdout, /^ok: 1 page\(s\); received 0/);
  const shown = JSON.parse((await B("peer", "show", peerId, "--json")).stdout);
  assert.equal(shown.peer.status.state, "ok");
  assert.equal(shown.peer.networkName, "Installation A");
  assert.equal(shown.peer.policy.newPublications, "automatic");
  assert.equal(shown.peer.policy.updates, "review", "unchanged parts of the policy are kept");
  assert.deepEqual(shown.peer.history.map((h: { action: string }) => h.action).filter((a: string) => !a.startsWith("trust.")), ["added", "enabled", "updated"]);
  assert.match((await B("peer", "show", peerId)).stdout, /trust {3}trusted/);
  // A rotates while running (the CLI and the server share A's key custody); B sees a linked key and waits for approval.
  const rot = await A("federation", "key", "rotate");
  assert.equal(rot.code, 0, rot.stderr);
  assert.match(rot.stdout, /linked from the previous key/);
  const newFp = /fingerprint (sha256:[a-f0-9]{64})/.exec(rot.stdout)![1]!;
  const held = await B("peer", "sync", peerId);
  assert.match(held.stdout, /key-change-pending/);
  assert.equal((await B("peer", "trust", peerId, "approve", "--fingerprint", newFp)).code, 0);
  assert.match((await B("peer", "show", peerId)).stdout, /retired/);
  assert.match((await B("peer", "syncs", peerId)).stdout, /operator {2}ok/);
  assert.equal((await B("peer", "imports", peerId)).code, 0);
  // A's operator resets A's feed (e.g. after a restore): B's cursor expires and B starts again.
  const reset = await A("federation", "reset-feed");
  assert.match(reset.stdout, /New feed epoch ep_/);
  const again = JSON.parse((await B("peer", "sync", peerId, "--json")).stdout);
  assert.equal(again.outcome, "ok");
  assert.match(again.cursorReset ?? "", /epoch changed|expired the cursor/, JSON.stringify(again));
  // The key is never in B's data directory: only the variable's name is.
  const stored = readdirSync(join(root, "b"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name)).toString("latin1")).join("");
  assert.ok(!stored.includes(fedKey), "the peer key is not stored");
  assert.ok(stored.includes("PEER_A_KEY"));
  // Without the variable, a sync fails with no-credential: nothing is guessed.
  const noKey = await cli("b", envFor("Installation B"), "peer", "sync", peerId);
  assert.equal(noKey.code, 1);
  assert.match(noKey.stdout, /no-credential/);
  const removed = await B("peer", "remove", peerId, "--reason", "test");
  assert.match(removed.stdout, /removed; 0 imported resource\(s\) withheld/);
  const after = JSON.parse((await B("peer", "show", peerId, "--json")).stdout);
  assert.ok(after.peer.removedAt);
  assert.equal((await B("peer", "enable", peerId)).code, 1, "a removed peer cannot be re-enabled");
  assert.equal((await B("peer", "nonsense")).code, 2);
});
