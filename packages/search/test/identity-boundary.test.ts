import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { OPERATOR_ID, SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";

/**
 * Slice 10: one publication identity boundary. Whatever the entry point (REST, AppPort, the CLI,
 * the library services, the ledger itself, a crawl or a federation import), registering a
 * resource as a publisher's needs that publisher's current proof of the origin, recorded in the
 * ledger, and the same attempt is refused the same way. The library is not an administrator
 * bypass: it reaches the same ledger check.
 */

const spec = (name: string) => readFileSync(new URL(`../../../ingest/test/fixtures/spec/${name}`, import.meta.url), "utf8");
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = promisify(execFile);
const WELL_KNOWN = "/.well-known/appport-search-verification.txt";
const PUBLIC = { scopes: [{ scope: "public" as const }] };

const files = new Map<string, string>();
let server: Server;
let port = 0;
const url = (p: string) => `http://127.0.0.1:${port}${p}`;
const origin = () => `http://127.0.0.1:${port}`;
const tokens: string[] = [];
const place = (t: string) => {
  tokens.push(t);
  files.set(WELL_KNOWN, tokens.join("\n") + "\n");
};

let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
let admin = "";

async function call(method: "GET" | "POST", path: string, key: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${http.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const appport = (key: string, capability: string, input: unknown) => call("POST", "/appport", key, { protocol: "appport/1", type: "request", requestId: `r${Math.random()}`, capability: { name: capability, version: 1 }, input });
const refusal = (e: unknown) => `${(e as { code?: string }).code}: ${(e as Error).message}`;

before(async () => {
  files.set("/.well-known/agent-card.json", spec("a2a-1.0-sample-agent-card.json").replaceAll("https://georoute-agent.example.com/a2a", "http://127.0.0.1:1/a2a"));
  server = createServer((req, res) => {
    const f = files.get(req.url ?? "");
    if (f === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": req.url?.endsWith(".json") ? "application/json" : "text/plain" }).end(f);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
  dir = mkdtempSync(join(tmpdir(), "appport-search-boundary-"));
  initDataDir(dir);
  const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${port}` }, { dataDir: dir });
  config.log = "silent";
  rt = await SearchRuntime.open(config, { log: () => {} });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  admin = (await rt.keys.create({ name: "admin", owner: "ops", permissions: ["search.read", "search.admin"] })).secret;
});

after(async () => {
  await http?.close().catch(() => {});
  await worker?.stop().catch(() => {});
  await rt?.close().catch(() => {});
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

let restPub: { id: string; key: string };
let libPub: { id: string; secret: string };
let draft = "";

test("unproven: REST, AppPort, the CLI, the library services and the ledger all refuse to make the publisher the registrant", async () => {
  const p = (await call("POST", "/v1/admin/publishers", admin, { name: "Rest Publisher" })).json;
  restPub = { id: p.publisher.id, key: p.secret };
  const enrolled = await rt.publishing.enrollPublisher({ name: "Library Publisher", operator: { principalId: OPERATOR_ID } });
  libPub = { id: enrolled.publisher.id, secret: enrolled.apiKey.secret };

  // REST: a draft is fine (it registers nothing); publishing it without proof is refused.
  draft = (await call("POST", "/v1/publications", restPub.key, { protocol: "a2a", url: url("/.well-known/agent-card.json") })).json.publication.id;
  const rest = await call("POST", `/v1/publications/${draft}/publish`, restPub.key);
  assert.equal(rest.status, 403, JSON.stringify(rest.json));
  // AppPort: the same capability, the same refusal.
  const ap = await appport(restPub.key, "search.publication.publish", { id: draft });
  assert.equal(ap.json.ok, false, JSON.stringify(ap.json));
  assert.equal(ap.json.error.code, rest.json.error.code);
  // CLI: it runs the whole flow and stops at verification (the token is not at the origin).
  const cli = await run(process.execPath, [CLI, "publish", url("/.well-known/agent-card.json"), "--protocol", "a2a"], { env: { ...process.env, APPPORT_SEARCH_URL: http.url, APPPORT_SEARCH_API_KEY: restPub.key, APPPORT_SEARCH_LOG: "silent" } }).then(
    () => ({ code: 0, out: "" }),
    (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }),
  );
  assert.notEqual(cli.code, 0, cli.out);
  assert.equal(await rt.ledger.originProof(restPub.id, origin()), null, "no proof was recorded by any of them");

  // Library: the services and the ledger reach the same ledger check.
  const session = (await rt.publishing.authenticate(libPub.secret))!;
  assert.ok(session);
  const attempts: [string, () => Promise<unknown>][] = [
    ["PublishingService.register", () => rt.publishing.register(session, { resourceType: "agent", identifiers: [{ scheme: "url", value: url("/.well-known/agent-card.json") }] })],
    ["PublishingService.submitDocument", () => rt.publishing.submitDocument(session, { adapter: "a2a-agent-card", body: files.get("/.well-known/agent-card.json")!, url: url("/.well-known/agent-card.json") })],
    ["ResourceLedger.observe", () => rt.ledger.observe({ source: { kind: "publisher", id: libPub.id, adapter: "test", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "url", value: url("/.well-known/agent-card.json") }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "x" }] }, { registrant: libPub.id })],
  ];
  for (const [name, attempt] of attempts) {
    await assert.rejects(attempt, (e) => /FORBIDDEN/.test(refusal(e)) && /identity\.ORIGIN_NOT_PROVEN/.test(refusal(e)), name);
  }
  // Acting as another publisher, or naming a network as registrant, is refused before proof is even considered.
  await assert.rejects(rt.ledger.observe({ source: { kind: "publisher", id: restPub.id, adapter: "test", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "url", value: url("/x") }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "x" }] }, { registrant: libPub.id }), /identity\.(REGISTRANT_SOURCE|OTHER_PUBLISHER)/);
  await assert.rejects(rt.ledger.observe({ source: { kind: "crawler", id: "c", adapter: "test", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "url", value: url("/y") }], basis: "observed", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "y" }] }, { registrant: libPub.id }), /identity\.REGISTRANT_SOURCE/);
  // A crawl records what it saw and registers it to no one.
  const crawled = await rt.ledger.observe({ source: { kind: "crawler", id: "c", adapter: "test", adapterVersion: "1" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "url", value: url("/.well-known/agent-card.json") }], basis: "observed", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "seen" }] });
  assert.equal(await rt.ledger.getRegistration(crawled.resourceId!, PUBLIC), null);
  // Nor can the ledger's register be called around the boundary.
  await assert.rejects(rt.ledger.register(crawled.resourceId!, PUBLIC, libPub.id, "test"), /identity\.ORIGIN_NOT_PROVEN/);
});

test("proof recorded by one entry point is the same evidence for every other; a collision resolves the same way everywhere", async () => {
  // The REST publisher proves the origin through the publication challenge and publishes.
  const ch = (await call("POST", `/v1/publications/${draft}/challenges`, restPub.key, { method: "http" })).json;
  place(ch.instructions.content);
  const verified = (await call("POST", `/v1/publications/${draft}/challenges/${ch.id}/verify`, restPub.key)).json;
  assert.equal(verified.outcome, "verified", JSON.stringify(verified));
  const proof = await rt.ledger.originProof(restPub.id, origin());
  assert.equal(proof?.status, "verified");
  assert.match(proof!.id, /^orp_[a-f0-9]{32}$/);
  assert.equal((await call("POST", `/v1/publications/${draft}/publish`, restPub.key)).status, 200);
  const resourceId = await (async () => {
    for (let i = 0; i < 150; i++) {
      const v = (await call("GET", `/v1/publications/${draft}`, restPub.key)).json;
      if (v?.resource?.id && !v.refresh.inProgress) return v.resource.id as string;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("publish did not settle");
  })();
  assert.equal((await rt.ledger.getRegistration(resourceId, PUBLIC))?.publisherId, restPub.id);

  // The library publisher proves the same origin through the library challenge: its own proof, the same record shape.
  const session = (await rt.publishing.authenticate(libPub.secret))!;
  const lc = await rt.publishing.requestOriginChallenge(session, origin());
  place(`appport-search-verification=${lc.token}`);
  assert.equal((await rt.publishing.verifyOwnership(session, lc.challengeId, lc.token)).outcome, "verified");
  const lproof = await rt.ledger.originProof(libPub.id, origin());
  assert.equal(lproof?.status, "verified");
  assert.notEqual(lproof!.id, proof!.id, "proofs are per publisher");
  // Proven, but the resource is held: the second publisher is refused identically by every library path.
  // Proven, but the publication's resource is held: the ledger refuses to move it (only a transfer can).
  const e: any = await rt.ledger.register(resourceId, PUBLIC, libPub.id, "test").then(() => null, (x) => x);
  assert.equal(`${e?.code}: ${e?.message}`, "FORBIDDEN: this resource is registered by another publisher");
  // The library publisher's registration through the services resolves within its proven origin
  // and lands on an unheld resource (here the one the crawl recorded), never on the held one.
  const lib = await rt.publishing.register(session, { resourceType: "agent", identifiers: [{ scheme: "url", value: url("/.well-known/agent-card.json") }] });
  assert.notEqual(lib.resourceId, resourceId);
  assert.equal((await rt.ledger.getRegistration(lib.resourceId, PUBLIC))?.publisherId, libPub.id);
  assert.equal((await rt.ledger.getRegistration(resourceId, PUBLIC))?.publisherId, restPub.id, "the holder is unchanged");
  // A proven publisher registers a resource of its own origin path through the library.
  const own = await rt.publishing.register(session, { resourceType: "service", identifiers: [{ scheme: "url", value: url("/library-service") }], statements: [{ predicate: "name", value: "Library service" }] });
  assert.equal((await rt.ledger.getRegistration(own.resourceId, PUBLIC))?.publisherId, libPub.id);
});

test("federation imports can never be registered, by any publisher", async () => {
  const fed = await rt.ledger.observe(
    { source: { kind: "federation", id: "per_test", adapter: "search-federation", adapterVersion: "2" }, network: "web", visibility: { scope: "public" }, resourceType: "agent", identifiers: [{ scheme: "federation-ref", value: "net_other/rem_1" }], basis: "declared", observedAt: new Date().toISOString(), statements: [{ predicate: "name", value: "imported" }] },
    { authority: { networkId: "net_other" } },
  );
  // It has no origin anyone could prove: refused for every publisher, with the same code.
  for (const who of [libPub.id, restPub.id]) await assert.rejects(rt.ledger.register(fed.resourceId!, PUBLIC, who, "test"), (e: any) => e.code === "FORBIDDEN" && /identity\.ORIGIN_NOT_PROVEN/.test(e.message));
  assert.equal(await rt.ledger.getRegistration(fed.resourceId!, PUBLIC), null);
});
