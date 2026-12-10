import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as netServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";

/**
 * The federation operator's journey in a real browser (Chromium through playwright-core, as in
 * ui.test.ts). Installations A and B are real `appport-search start` processes with their own data
 * directories and key files. B's operator uses only /ui/federation; a searcher uses only /ui.
 * Every step asserts what the page shows; REST is used only to read state for comparison, and for
 * A's own operator actions (A is not the installation under test).
 */

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
let root = "";
let fixture: Server;
let D = 0;
const files = new Map<string, { type: string; body: string }>();
const procs: ChildProcess[] = [];
let A = "";
let B = "";
let aAdmin = "";
let bAdmin = "";
let bReader = "";
let aNet = "";
let fp1 = "";
let fp2 = "";
let browser: Browser;
let ops: Page;
const pageErrors: string[] = [];
const answers: (string | boolean)[] = [];

const free = async () => {
  const s = netServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const p = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
};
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
    await new Promise((r) => setTimeout(r, 250));
  }
}
async function call(base: string, method: string, path: string, key: string, body?: unknown): Promise<any> {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
const cli = async (dir: string, env: NodeJS.ProcessEnv, ...args: string[]) => (await run(process.execPath, [CLI, ...args, "--data-dir", dir], { env })).stdout;
async function start(dir: string, port: number, env: NodeJS.ProcessEnv): Promise<string> {
  const p = spawn(process.execPath, [CLI, "start", "--data-dir", dir, "--port", String(port)], { env, stdio: "ignore" });
  procs.push(p);
  const url = `http://127.0.0.1:${port}`;
  await until(() => fetch(`${url}/healthz`).then((r) => r.ok), `${dir} to start`);
  return url;
}
const peerId = async () => (await call(B, "GET", "/v1/admin/peers", bAdmin)).peers[0].id as string;
const peer = async () => (await call(B, "GET", `/v1/admin/peers/${await peerId()}`, bAdmin)).peer;
const card = (name: string) => JSON.stringify({ name, description: "Plans harbour routes", version: "1.0.0", supportedInterfaces: [{ url: `http://127.0.0.1:${D}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }], capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [{ id: "route", name: "Harbour Route Optimizer", description: "Optimizes harbour routes", tags: ["routes"] }] });

/**
 * Click a page action and wait for its request to answer and, when it succeeded, for the page to
 * reload the peer list. (waitForLoadState would return at once: the page has long finished loading.)
 */
async function action(selector: string): Promise<void> {
  const renders = Number((await ops.getAttribute("body", "data-renders")) ?? 0);
  const posted = ops.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/v1/admin/"), { timeout: 15_000 });
  await ops.click(selector);
  const r = await posted;
  if (r.ok()) await ops.waitForFunction((n) => Number(document.body.getAttribute("data-renders") ?? 0) > n, renders, { timeout: 15_000 });
  else await ops.waitForFunction(() => (document.querySelector("#msg")?.textContent ?? "") !== "", null, { timeout: 15_000 });
}
const peerAction = (label: string) => action(`#peers .pub button:has-text('${label}')`);
async function syncUntilMessage(re: RegExp, what: string): Promise<string> {
  return until(async () => {
    await peerAction("Sync now");
    const m = (await ops.textContent("#msg")) ?? "";
    return re.test(m) ? m : null;
  }, what);
}
/** The searcher's view of the federated listing: search in /ui, open its details, return the panel text ("" if not listed). */
async function searcherSees(q: string, capability: string): Promise<{ line: string; panel: string }> {
  const sp = await browser.newPage();
  sp.on("pageerror", (e) => pageErrors.push(`/ui: ${String(e)}`));
  try {
    await sp.goto(`${B}/ui`);
    await sp.fill("#key", bReader);
    await sp.click("#key-form button");
    await sp.waitForSelector(".aps");
    await sp.evaluate((query) => {
      (document.querySelector(".aps input[type=search]") as HTMLInputElement).value = query;
      (document.querySelector(".aps form") as HTMLFormElement).requestSubmit();
    }, q);
    await sp.waitForFunction(() => document.querySelector(".aps li") || /no results|nothing/i.test(document.querySelector(".aps")?.textContent ?? ""), null, { timeout: 10_000 }).catch(() => undefined);
    // B's own verification fetch also records a local crawl of the canonical URL (its own
    // first-hand evidence, listed as local). The federated listing is the one asserted here.
    const item = sp.locator(".aps li", { hasText: capability }).filter({ hasText: "Listed by another Search installation" }).first();
    if (!(await item.count())) return { line: "", panel: "" };
    const line = (await item.textContent()) ?? "";
    await item.locator(".aps-details").click();
    await sp.waitForSelector(".aps-panel");
    return { line, panel: (await sp.textContent(".aps-panel")) ?? "" };
  } finally {
    await sp.close();
  }
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "appport-search-ui-fed-"));
  fixture = createServer((req, res) => {
    const f = files.get(req.url ?? "");
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": f.type });
    res.end(f.body);
  });
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  D = (fixture.address() as { port: number }).port;
  const [aPort, bPort] = [await free(), await free()];
  const base = { ...process.env, APPPORT_SEARCH_API_KEY: "", APPPORT_SEARCH_LOG: "silent" };
  const envA = { ...base, APPPORT_SEARCH_NETWORK_NAME: "Installation A", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(D) };
  const aDir = join(root, "a");
  const bDir = join(root, "b");
  await cli(aDir, envA, "init", "--no-key");
  aAdmin = JSON.parse(await cli(aDir, envA, "key", "create", "--name", "a", "--permissions", "search.read,search.admin", "--json")).secret;
  A = await start(aDir, aPort, envA);
  const fed = (await call(A, "POST", "/v1/admin/federation/keys", aAdmin, { name: "installation-b" })).secret;
  const id = (await call(A, "GET", "/v1/admin/federation/signing", aAdmin)).identity;
  aNet = id.networkId;
  fp1 = id.keys.find((k: any) => k.kid === id.currentKid).fingerprint;
  // A's publisher proves ownership of the fixture origin and publishes an A2A card.
  files.set("/.well-known/agent-card.json", { type: "application/json", body: card("Harbour Planner") });
  const pub = await call(A, "POST", "/v1/admin/publishers", aAdmin, { name: "Alice Routes" });
  const draft = (await call(A, "POST", "/v1/publications", pub.secret, { protocol: "a2a", url: `http://127.0.0.1:${D}/.well-known/agent-card.json` })).publication.id;
  const ch = await call(A, "POST", `/v1/publications/${draft}/challenges`, pub.secret, { method: "http" });
  files.set("/.well-known/appport-search-verification.txt", { type: "text/plain", body: ch.instructions.content + "\n" });
  await call(A, "POST", `/v1/publications/${draft}/challenges/${ch.id}/verify`, pub.secret);
  await call(A, "POST", `/v1/publications/${draft}/publish`, pub.secret);
  await until(async () => (await call(A, "GET", `/v1/publications/${draft}`, pub.secret)).state === "published", "A's publication");

  const envB = { ...base, APPPORT_SEARCH_NETWORK_NAME: "Installation B", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${D},${aPort}`, PEER_A_KEY: fed };
  await cli(bDir, envB, "init", "--no-key");
  bAdmin = JSON.parse(await cli(bDir, envB, "key", "create", "--name", "b", "--permissions", "search.read,search.admin", "--json")).secret;
  B = await start(bDir, bPort, envB);
  bReader = JSON.parse(await cli(bDir, envB, "key", "create", "--name", "r", "--permissions", "search.read", "--origin", B, "--json")).secret;

  browser = await chromium.launch();
  ops = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
  ops.on("pageerror", (e) => pageErrors.push(`/ui/federation: ${String(e)}`));
  ops.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) pageErrors.push(`/ui/federation console: ${m.text()}`);
  });
  ops.on("dialog", (d) => {
    const a = answers.shift();
    if (a === undefined) {
      pageErrors.push(`unexpected dialog: ${d.message().slice(0, 80)}`);
      void d.dismiss();
    } else if (a === false) void d.dismiss();
    else void d.accept(a === true ? undefined : a);
  });
  await ops.goto(`${B}/ui/federation`);
  await ops.fill("#key", bAdmin);
  await ops.click("#key-form button");
  await ops.waitForSelector("#app:not([hidden])");
  await ops.waitForSelector("#identity .row");
});

after(async () => {
  await browser?.close();
  for (const p of procs) p.kill("SIGTERM");
  await Promise.all(procs.map((p) => (p.exitCode === null ? new Promise((r) => p.once("exit", r)) : null)));
  fixture?.close();
  rmSync(root, { recursive: true, force: true });
});

test("the page shows this installation's network identity and the five distinctions, and never private key material", async () => {
  const st = await call(B, "GET", "/v1/admin/federation/signing", bAdmin);
  const shown = (await ops.textContent("#identity")) ?? "";
  assert.ok(shown.includes(st.identity.currentKid), shown);
  assert.ok(shown.includes(st.identity.keys[0].fingerprint));
  assert.match(shown, /Key custody: file holds the current key/);
  assert.match((await ops.textContent("#who")) ?? "", new RegExp(st.identity.networkId));
  const terms = await ops.locator("dl dt").allTextContents();
  assert.deepEqual(terms.map((t) => t.trim()), ["Network identity", "Publisher identity", "Signing key", "Peer trust", "Verification result"]);
  const keyFile = JSON.parse(readFileSync(join(root, "b", "federation-keys.json"), "utf8")) as { keys: Record<string, string> };
  const secret = Object.values(keyFile.keys)[0]!.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, "");
  const html = await ops.content();
  assert.ok(!html.includes(secret.slice(-40)) && !/PRIVATE KEY/.test(html), "no private key material in the page");
});

test("registering a peer trusts nothing; a wrong fingerprint is refused; the right one is approved", async () => {
  await ops.fill("#p-name", "Installation A");
  await ops.fill("#p-url", A);
  await ops.fill("#p-net", aNet);
  await ops.fill("#p-env", "PEER_A_KEY");
  await action("#add-form button");
  await ops.waitForSelector("#peers .pub");
  await peerAction("Enable");
  const m = await syncUntilMessage(/no key is trusted yet/, "the trust gate");
  assert.match(m, /^Sync failed/);
  const candidate = (await ops.textContent("#peers .pub .row.warn:has-text('Key awaiting your decision')")) ?? "";
  assert.ok(candidate.includes(fp1) && /NOT linked from any key you trust/.test(candidate), candidate);
  assert.equal((await peer()).trust.state, "pending");

  answers.push(fp1.replace(/.$/, fp1.endsWith("0") ? "1" : "0"));
  await peerAction("Approve key");
  assert.match((await ops.textContent("#msg")) ?? "", /does not match the key the peer presents.*nothing was trusted/);
  assert.equal((await peer()).trust.state, "pending", "a wrong fingerprint changes nothing");

  answers.push(fp1);
  await peerAction("Approve key");
  await ops.waitForSelector("#peers .pub .state:text-is('trusted')");
  assert.equal((await peer()).trust.keys[0].fingerprint, fp1);
});

test("the signed record is held for review with its signing key, approved, and searchers see signature, provenance and publisher kept apart", async () => {
  const held = await until(async () => {
    await peerAction("Sync now");
    return (await ops.locator("#review .pub").count()) ? ((await ops.textContent("#review .pub")) ?? "") : null;
  }, "A's record held for review");
  assert.match(held, /Harbour Planner/);
  assert.match(held, /Publisher \(as the peer reports it\): Alice Routes/);
  assert.match(held, new RegExp(`signed with key ${(await peer()).trust.keys[0].kid}`));
  await action("#review .pub button:has-text('Approve')");
  await ops.waitForFunction(() => document.querySelectorAll("#review .pub").length === 0);
  // Make A's records visible without waiting for B's own check (the policy select is covered in Slice 9).
  await call(B, "POST", `/v1/admin/peers/${await peerId()}`, bAdmin, { policy: { visible: true, requireLocalVerification: false } });
  const seen = await until(async () => {
    const s = await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer");
    return s.line ? s : null;
  }, "the federated capability in /ui", 60_000);
  assert.match(seen.line, /Listed by another Search installation: Installation A/);
  assert.match(seen.line, /Signature: valid-current \(proves the sending network, not safety\)/);
  assert.match(seen.panel, /Published by Alice Routes, as stated by Installation A \(not verified here\)/);
  assert.match(seen.panel, /First recorded by Installation A; introduced by peer Installation A/);
  assert.match(seen.panel, /Signature: valid-current \(key ed25519:[0-9a-f]{16}; peer trust trusted\)/);
});

test("a planned rotation on A appears as a linked candidate; approving it retires the old key; results read as historical", async () => {
  await call(A, "POST", "/v1/admin/federation/signing/rotate", aAdmin, { confirm: true });
  const id = (await call(A, "GET", "/v1/admin/federation/signing", aAdmin)).identity;
  fp2 = id.keys.find((k: any) => k.kid === id.currentKid).fingerprint;
  const m = await syncUntilMessage(/linked from trusted key/, "the rotation to be reported");
  assert.match(m, /a planned rotation; approve it after confirming the fingerprint/);
  const candidate = (await ops.textContent("#peers .pub .row.warn:has-text('Key awaiting your decision')")) ?? "";
  assert.ok(candidate.includes(fp2) && /linked from a key you trust/.test(candidate), candidate);
  answers.push(fp2);
  await peerAction("Approve key");
  await until(async () => !/Key awaiting/.test((await ops.textContent("#peers .pub")) ?? ""), "the candidate to be approved");
  const keys = await ops.locator("#peers .pub .row.muted", { hasText: "key ed25519:" }).allTextContents();
  assert.ok(keys.some((k) => k.includes(fp1) && / · retired · /.test(k)), keys.join("\n"));
  assert.ok(keys.some((k) => k.includes(fp2) && / · trusted · /.test(k)), keys.join("\n"));
  const seen = await until(async () => {
    const s = await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer");
    return /Signature: valid-historical/.test(s.line) ? s : null;
  }, "the result to read as historical");
  assert.match(seen.panel, /Signature: valid-historical/);
});

test("suspending trust is shown to searchers; resuming clears the suspended status (no stale message)", async () => {
  await peerAction("Suspend trust");
  await ops.waitForSelector("#peers .pub .state:text-is('suspended')");
  const suspended = await until(async () => {
    const s = await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer");
    return /peer trust suspended/.test(s.panel) ? s : null;
  }, "searchers to see the suspension");
  assert.match(suspended.panel, /Trust in this peer is now suspended/);
  // A sync attempt while suspended records the suspension in the peer's status.
  await syncUntilMessage(/suspended/, "a sync refused while suspended");
  await peerAction("Resume trust");
  await ops.waitForSelector("#peers .pub .state:text-is('trusted')");
  const status = (await ops.locator("#peers .pub .row").nth(1).textContent()) ?? "";
  assert.match(status, /trust resumed/);
  assert.doesNotMatch(status, /suspended by the operator/, "no stale suspension status");
  const resumed = await until(async () => {
    const s = await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer");
    return /peer trust trusted/.test(s.panel) ? s : null;
  }, "searchers to see trust restored");
  assert.doesNotMatch(resumed.panel, /now suspended/);
});

test("removing the peer withholds its records from search; re-adding it with the trusted fingerprint restores them without duplicates", async () => {
  const before = (await call(B, "GET", "/v1/admin/imports", bAdmin)).imports.map((i: any) => i.id).sort();
  answers.push(true);
  await peerAction("Remove");
  await ops.waitForSelector("#peers .pub .state:has-text('removed')");
  await until(async () => !(await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer")).line, "the result to be withheld");
  await ops.fill("#p-name", "Installation A");
  await ops.fill("#p-url", A);
  await ops.fill("#p-net", aNet);
  await ops.fill("#p-env", "PEER_A_KEY");
  await ops.fill("#p-fp", fp2);
  await action("#add-form button");
  await ops.waitForSelector("#peers .pub .state:text-is('trusted')");
  assert.equal((await call(B, "GET", "/v1/admin/peers", bAdmin)).peers.length, 1, "the same peer record");
  await peerAction("Enable");
  await syncUntilMessage(/^Sync ok/, "a sync after re-adding");
  const after = (await call(B, "GET", "/v1/admin/imports", bAdmin)).imports.map((i: any) => i.id).sort();
  assert.deepEqual(after, before, "no duplicate imports");
  await until(async () => (await searcherSees("Harbour Route Optimizer", "Harbour Route Optimizer")).line, "the result to be listed again");
});

test("B's own planned rotation from the page; no page errors anywhere in the journey", async () => {
  const before = (await call(B, "GET", "/v1/admin/federation/signing", bAdmin)).identity;
  answers.push(true);
  await ops.click("#identity button:has-text('Rotate (planned)')");
  await ops.waitForFunction(() => / · retired · /.test(document.querySelector("#identity")?.textContent ?? ""));
  const after = (await call(B, "GET", "/v1/admin/federation/signing", bAdmin)).identity;
  assert.equal(after.seq, before.seq + 1);
  const rows = await ops.locator("#identity .row").allTextContents();
  assert.ok(rows.some((r) => r.includes(after.currentKid) && r.includes(`linked from ${before.currentKid}`)), rows.join("\n"));
  assert.deepEqual(pageErrors, []);
  assert.equal(answers.length, 0, "every dialog the test expected was shown");
});
