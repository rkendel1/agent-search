/**
 * Release hardening, section 6: the public surface is a committed snapshot. A change to any REST
 * route, AppPort capability, CLI command, environment variable or package export fails this test
 * until the snapshot is updated deliberately (APPPORT_SEARCH_UPDATE_CONTRACT=1) and the change is
 * classified in docs/operations/compatibility.md and CHANGELOG.md.
 *
 * The federation test vectors pin the signed-record wire format: a fixed key signs a fixed record;
 * canonical bytes, digest, signature, kid and fingerprint must not change within protocol version 2.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalBytes, fingerprintOf, kidOf, publicKeyOf, signRecord, signedDigest, verifyRecord } from "@appport/search-ingest";
import { ENV, SearchRuntime, initDataDir, loadConfig, startHttp } from "../src/index.js";
import { ROUTES } from "../src/http.js";

const SNAPSHOT = fileURLToPath(new URL("../../test/fixtures/contract-surface.json", import.meta.url));
const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const UPDATE = process.env.APPPORT_SEARCH_UPDATE_CONTRACT === "1";

const PACKAGES = ["@appport/search-core", "@appport/search-retrieval", "@appport/search-web", "@appport/search-index", "@appport/search-browser", "@appport/search-ingest", "@appport/search", "@appport/search/client", "@appport/search/appport"];

/** A test-only key, derived from a fixed public seed. Never used anywhere but these vectors. */
const SEED = Buffer.from("appport-search federation test vector seed v2 ......").subarray(0, 32);
const VECTOR_KEY = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), SEED]), format: "der", type: "pkcs8" });
const VECTOR_RECORD = {
  kind: "publication",
  id: "pbl_vector",
  lifecycle: "active",
  network: { id: "net_000000000000000000000001", name: "Vector Network" },
  publisher: { id: "pub_vector", name: "Vector Publisher", kind: "organization", ownership: { status: "verified", method: "dns" } },
  resource: { id: "res_vector", type: "agent", protocol: "a2a", canonicalUrl: "https://agent.example/.well-known/agent-card.json", origin: "https://agent.example", status: "active", claims: { name: "Vector Agent", "ünïcode": "✓", n: 1.5, z: [3, 2, 1] } },
  capabilities: [],
  verification: { availability: "available", labels: ["protocol-verified"] },
  updatedAt: "2026-06-01T00:00:00.000Z",
  revision: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  sequence: "2026-06-01T00:00:00.000Z~pbl_vector",
};

async function surface() {
  const exports: Record<string, string[]> = {};
  for (const p of PACKAGES) exports[p] = Object.keys(await import(p)).sort();
  const rest = ROUTES.map((r) => ({ method: r.method, path: r.pattern.source, capability: r.capability, ...(r.operatorPage ? { operatorPage: true } : {}) }));
  const dir = mkdtempSync(join(tmpdir(), "contract-"));
  initDataDir(dir);
  const config = loadConfig({}, { dataDir: dir });
  config.log = "silent";
  const rt = await SearchRuntime.open(config, { log: () => {} });
  const http = await startHttp(rt, { port: 0, host: "127.0.0.1" });
  let capabilities: unknown;
  try {
    const manifest = (await (await fetch(`${http.url}/appport/manifest`)).json()) as { capabilities?: Array<Record<string, unknown>>; manifest?: { capabilities?: Array<Record<string, unknown>> } };
    const caps = manifest.capabilities ?? manifest.manifest?.capabilities ?? [];
    // Name, versions, kind and every other field verbatim, except prose; schemas by digest so the snapshot stays reviewable.
    const digest = (v: unknown) => (v === undefined ? undefined : `sha256:${createHash("sha256").update(canonicalBytes("", v)).digest("hex").slice(0, 16)}`);
    capabilities = caps
      .map(function reduce(c: Record<string, unknown>): Record<string, unknown> {
        const { description: _d, inputSchema, outputSchema, definitions, ...rest } = c;
        return {
          ...rest,
          ...(inputSchema ? { inputSchema: digest(inputSchema) } : {}),
          ...(outputSchema ? { outputSchema: digest(outputSchema) } : {}),
          ...(Array.isArray(definitions) ? { definitions: definitions.map((d) => reduce(d as Record<string, unknown>)) } : {}),
        };
      })
      .sort((a, b) => String((a as { name?: unknown }).name).localeCompare(String((b as { name?: unknown }).name)));
  } finally {
    await http.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const help = execFileSync(process.execPath, [CLI, "help"], { encoding: "utf8" });
  const commands = [...help.matchAll(/^ {2}([a-z][a-z-]*(?: [a-z][a-z|-]*)?)/gm)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i);
  return { exports, rest, capabilities, cli: { commands, help }, env: Object.values(ENV).sort() };
}

function vectors() {
  const publicKey = publicKeyOf(VECTOR_KEY);
  const kid = kidOf(publicKey);
  const signed = signRecord(VECTOR_RECORD as Record<string, unknown>, kid, VECTOR_KEY);
  return {
    publicKey,
    kid,
    fingerprint: fingerprintOf(publicKey),
    canonicalSample: canonicalBytes("appport-search/test\n", { b: 1, a: [true, null, "x"], "é": 0.1 }).toString("base64"),
    signedDigest: signedDigest(signed),
    sig: signed.proof.sig,
    proof: { v: signed.proof.v, alg: signed.proof.alg, kid: signed.proof.kid },
  };
}

test("public surface matches the committed contract snapshot", async () => {
  const current = { surface: await surface(), federationVectors: vectors() };
  if (UPDATE || !existsSync(SNAPSHOT)) {
    writeFileSync(SNAPSHOT, JSON.stringify(current, null, 2) + "\n");
    if (!UPDATE) assert.fail(`no snapshot existed; wrote ${SNAPSHOT}. Review and commit it.`);
    return;
  }
  const committed = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
  const hint = "Public surface changed. If intended, run with APPPORT_SEARCH_UPDATE_CONTRACT=1, then classify the change in docs/operations/compatibility.md and CHANGELOG.md.";
  assert.deepEqual(current.surface.exports, committed.surface.exports, `package exports: ${hint}`);
  assert.deepEqual(current.surface.rest, committed.surface.rest, `REST routes: ${hint}`);
  assert.deepEqual(current.surface.capabilities, committed.surface.capabilities, `AppPort capabilities: ${hint}`);
  assert.deepEqual(current.surface.env, committed.surface.env, `environment variables: ${hint}`);
  assert.deepEqual(current.surface.cli, committed.surface.cli, `CLI: ${hint}`);
  assert.deepEqual(current.federationVectors, committed.federationVectors, "federation wire format changed: this breaks every peer on protocol version 2");
});

test("federation test vectors verify, and any change to a signed field breaks the signature", () => {
  const v = vectors();
  const signed = signRecord(VECTOR_RECORD as Record<string, unknown>, v.kid, VECTOR_KEY);
  assert.equal(verifyRecord(signed, v.publicKey), true);
  // The feed position is not signed (records keep their signature when re-served).
  assert.equal(verifyRecord({ ...signed, sequence: "other" }, v.publicKey), true);
  for (const tamper of [{ lifecycle: "withdrawn" }, { updatedAt: "2026-06-02T00:00:00.000Z" }, { revision: "sha256:" + "1".repeat(64) }, { network: { id: "net_other", name: "Vector Network" } }]) {
    assert.equal(verifyRecord({ ...signed, ...tamper }, v.publicKey), false, JSON.stringify(tamper));
  }
  assert.equal(verifyRecord({ ...signed, resource: { ...VECTOR_RECORD.resource, claims: { ...VECTOR_RECORD.resource.claims, n: 2 } } }, v.publicKey), false);
  // Key order does not matter (canonical JSON); the digest is over the canonical bytes.
  const reordered = Object.fromEntries(Object.entries(signed).reverse());
  assert.equal(verifyRecord(reordered, v.publicKey), true);
  assert.equal(signedDigest(reordered), v.signedDigest);
  assert.match(v.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.equal(v.fingerprint, `sha256:${createHash("sha256").update(Buffer.from(v.publicKey, "base64url")).digest("hex")}`);
});
