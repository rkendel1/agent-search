/**
 * Release hardening, section 4: invalid or contradictory configuration stops startup with an
 * actionable message; nothing is silently defaulted. Exercised through the real CLI so the exit
 * code and the operator's message are what is checked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, initDataDir, loadConfig, validateFileConfig } from "../src/config.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function fresh(config?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  initDataDir(dir);
  if (config) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  return dir;
}

function cli(dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, "--data-dir", dir], { env: { ...process.env, APPPORT_SEARCH_PORT: "0", ...env }, timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

const REFUSED: Array<[string, Record<string, unknown> | null, Record<string, string>, RegExp]> = [
  ["unknown top-level key (typo)", { storage: "file", limit: { requestsPerMinute: 5 } }, {}, /unknown setting limit/],
  ["unknown nested key", { worker: { concurency: 2 } }, {}, /unknown setting worker\.concurency/],
  ["wrong type", { port: "8787" }, {}, /port must be an integer/],
  ["out of range", { limits: { ingestMaxRequests: 5000 } }, {}, /limits\.ingestMaxRequests must be an integer from 1 to 1000/],
  ["negative number", { web: { ratePerSecond: -1 } }, {}, /web\.ratePerSecond must be a number/],
  ["bad enum", { log: "verbose" }, {}, /log must be one of debug, info, silent/],
  ["secret in config.json", { feltdb: { url: "https://db.example", token: "x" } }, {}, /credential; config\.json must not hold secrets/],
  ["provider credential in config.json", { web: { apiKey: "x" } }, {}, /credential/],
  ["publicUrl not a URL", { publicUrl: "search.example.com" }, {}, /publicUrl must be an absolute http\(s\) URL/],
  ["publicUrl with credentials", { publicUrl: "https://u:p@search.example.com" }, {}, /must not embed credentials/],
  ["not an object", null, {}, /must hold a JSON object/],
  ["dev loopback on a public bind", {}, { APPPORT_SEARCH_HOST: "0.0.0.0", APPPORT_SEARCH_DEV_LOOPBACK_PORTS: "3000" }, /local development only.*cannot be combined with host 0\.0\.0\.0/],
  ["interaction without browser", { browser: { enabled: false, interaction: true } }, {}, /browser interaction is on but the browser is off/],
  ["key file with memory storage", {}, { APPPORT_SEARCH_STORAGE: "memory", APPPORT_SEARCH_FEDERATION_KEY_FILE: "/tmp/k.json" }, /no effect with in-memory storage/],
  ["plain-http provider endpoint", { web: { provider: "brave", baseUrl: "http://proxy.example" } }, {}, /must use https/],
  ["bad DNS server", {}, { APPPORT_SEARCH_DNS_SERVERS: "dns.example" }, /must list IP addresses/],
  ["bad env integer", {}, { APPPORT_SEARCH_WORKER_CONCURRENCY: "0" }, /must be an integer from 1 to 64/],
  ["remote storage without URL", {}, { APPPORT_SEARCH_STORAGE: "remote" }, /remote storage needs APPPORT_SEARCH_FELTDB_URL/],
];

for (const [name, config, env, message] of REFUSED) {
  test(`startup refuses: ${name}`, async () => {
    const dir = fresh();
    try {
      if (config === null) writeFileSync(join(dir, "config.json"), "[]");
      else if (Object.keys(config).length) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      const r = await cli(dir, ["start"], env);
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, message);
      assert.doesNotMatch(r.output, /listening on/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("startup refuses a verifier-key file readable by others, or one that is corrupt, and never makes a new one", async () => {
  const dir = fresh();
  try {
    const secrets = join(dir, "secrets.json");
    const original = readFileSync(secrets, "utf8");
    chmodSync(secrets, 0o644);
    let r = await cli(dir, ["start"]);
    assert.equal(r.code, 1);
    assert.match(r.output, /readable by other users.*chmod 600/);
    assert.ok(!r.output.includes(JSON.parse(original).verifierKey), "the key is never printed");
    chmodSync(secrets, 0o600);
    writeFileSync(secrets, "{not json", { mode: 0o600 });
    r = await cli(dir, ["start"]);
    assert.equal(r.code, 1);
    assert.match(r.output, /not valid JSON.*restore it from backup/);
    assert.equal(readFileSync(secrets, "utf8"), "{not json", "not replaced");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a separate worker with in-memory storage is refused", async () => {
  const dir = fresh();
  try {
    const r = await cli(dir, ["worker"], { APPPORT_SEARCH_STORAGE: "memory" });
    assert.equal(r.code, 1);
    assert.match(r.output, /in-memory storage: it would see none of the server's data/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("init validates its settings before writing anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-init-"));
  try {
    const r = await cli(join(dir, "d"), ["init", "--port", "nope"]);
    assert.equal(r.code, 1);
    assert.match(r.output, /port must be an integer/);
    assert.throws(() => readFileSync(join(dir, "d", "config.json")), "no config written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every valid setting, and the file init writes, load without complaint", () => {
  const dir = fresh();
  try {
    assert.doesNotThrow(() => loadConfig({}, { dataDir: dir }));
    const full = {
      host: "127.0.0.1", port: 8787, publicUrl: "https://search.example.com", storage: "file", namespace: "n", tenant: "t", federationKeyFile: "keys.json", networkName: "N", log: "info",
      browser: { enabled: true, interaction: true, concurrency: 2 }, worker: { concurrency: 4, pollMs: 500 },
      limits: { requestsPerMinute: 120, ingestRunsPerHour: 20, ingestMaxRequests: 50, browsePerHour: 30, webQueriesPerHour: 100, retrievePerHour: 60, maxBodyBytes: 65536 },
      web: { provider: "brave", termsAcknowledged: "x", baseUrl: "https://api.search.brave.com", timeoutMs: 8000, ratePerSecond: 1, concurrency: 4, priceUsdPerRequest: 0.005 },
    };
    assert.doesNotThrow(() => validateFileConfig(full));
    writeFileSync(join(dir, "config.json"), JSON.stringify(full));
    const c = loadConfig({}, { dataDir: dir });
    assert.equal(c.federationKeyFile, join(dir, "keys.json"));
    assert.equal(c.worker.pollMs, 500);
    // Dev loopback on a loopback bind, and a loopback http provider fixture, are accepted.
    assert.doesNotThrow(() => loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: "3000", APPPORT_SEARCH_HOST: "localhost", APPPORT_SEARCH_WEB_BASE_URL: "http://127.0.0.1:9" }, { dataDir: dir }));
    assert.doesNotThrow(() => loadConfig({ APPPORT_SEARCH_DNS_SERVERS: "1.1.1.1, 127.0.0.1:5353, [::1]:53" }, { dataDir: dir }));
    assert.ok(new ConfigError("x") instanceof Error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
