import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";

/**
 * Configuration. Precedence: environment variables, then `<dataDir>/config.json`
 * (written by `appport-search init`), then defaults. Secrets never go in config.json:
 * the API-key verifier key lives in `<dataDir>/secrets.json` (mode 0600) or in
 * APPPORT_SEARCH_VERIFIER_KEY.
 */

export type StorageMode = "file" | "memory" | "remote";

export interface SearchConfig {
  dataDir: string;
  host: string;
  port: number;
  /** The base URL clients use, when it differs from http://host:port (behind a proxy). */
  publicUrl?: string;
  storage: StorageMode;
  feltdb?: { url: string; token?: string };
  namespace: string;
  /** Services tenant that owns this instance's keys and grants. */
  tenant: string;
  /**
   * Federation signing key file. Default `<dataDir>/federation-keys.json`. Every process that
   * shares one database (API, worker, other hosts) must point at the same file (or a synchronized
   * copy of it); a process whose file does not hold the current key cannot sign and says so.
   */
  federationKeyFile?: string;
  /** Display name of this installation's federation network (its id is generated and stored). */
  networkName?: string;
  verifierKey?: string;
  browser: { enabled: boolean; interaction: boolean; concurrency: number };
  worker: { concurrency: number; pollMs: number };
  /**
   * Local development only: loopback ports retrieval may reach (e.g. an AppPort application
   * running on this machine). Empty by default: loopback and private addresses are refused.
   * Environment only, so it is never left on by a copied config file.
   */
  devLoopbackPorts: number[];
  /** DNS servers for ownership TXT challenges ("ip" or "ip:port"). Empty: the system resolver. */
  dnsServers: string[];
  limits: {
    /** Default per-key request rate, per minute. */
    requestsPerMinute: number;
    /** Discovery runs one key may start per hour. */
    ingestRunsPerHour: number;
    /** Retrievals one ingestion run may make (hard cap 1000 in discovery). */
    ingestMaxRequests: number;
    /** Browser inspections one key may start per hour. */
    browsePerHour: number;
    /** Web searches (queries that include the web source) one key may make per hour. */
    webQueriesPerHour: number;
    /** On-demand page retrievals one key may make per hour. */
    retrievePerHour: number;
    /** Request body size. */
    maxBodyBytes: number;
    /**
     * Days of operational history kept: usage events and federation sync records. Older ones are
     * deleted by the worker. Evidence (verification, provenance, imports, audit) is never pruned.
     */
    historyRetentionDays: number;
  };
  log: "debug" | "info" | "silent";
  /**
   * General web search through an upstream provider. Off unless a provider is named, its
   * credential is present, and the operator has acknowledged the reviewed terms version.
   * The provider credential is read from the environment only and never written anywhere.
   */
  web: {
    provider?: "brave";
    /** Must equal the provider's reviewed terms version (see ADR 0005), e.g. BRAVE_TERMS_VERSION. */
    termsAcknowledged?: string;
    /** From APPPORT_SEARCH_BRAVE_API_KEY. Never logged, returned or persisted. */
    apiKey?: string;
    /** Override the provider endpoint (an https proxy, or a loopback fixture in tests). */
    baseUrl?: string;
    timeoutMs: number;
    ratePerSecond: number;
    concurrency: number;
    /** Operator's price per upstream request, for estimated cost in usage records. Not billing. */
    priceUsdPerRequest?: number;
  };
}

export const ENV = {
  dataDir: "APPPORT_SEARCH_DATA_DIR",
  host: "APPPORT_SEARCH_HOST",
  port: "APPPORT_SEARCH_PORT",
  publicUrl: "APPPORT_SEARCH_PUBLIC_URL",
  storage: "APPPORT_SEARCH_STORAGE",
  feltdbUrl: "APPPORT_SEARCH_FELTDB_URL",
  feltdbToken: "APPPORT_SEARCH_FELTDB_TOKEN",
  verifierKey: "APPPORT_SEARCH_VERIFIER_KEY",
  browser: "APPPORT_SEARCH_BROWSER",
  browserInteraction: "APPPORT_SEARCH_BROWSER_INTERACTION",
  browserConcurrency: "APPPORT_SEARCH_BROWSER_CONCURRENCY",
  workerConcurrency: "APPPORT_SEARCH_WORKER_CONCURRENCY",
  log: "APPPORT_SEARCH_LOG",
  devLoopbackPorts: "APPPORT_SEARCH_DEV_LOOPBACK_PORTS",
  dnsServers: "APPPORT_SEARCH_DNS_SERVERS",
  webProvider: "APPPORT_SEARCH_WEB_PROVIDER",
  webTermsAck: "APPPORT_SEARCH_WEB_TERMS_ACK",
  braveApiKey: "APPPORT_SEARCH_BRAVE_API_KEY",
  webBaseUrl: "APPPORT_SEARCH_WEB_BASE_URL",
  federationKeyFile: "APPPORT_SEARCH_FEDERATION_KEY_FILE",
  networkName: "APPPORT_SEARCH_NETWORK_NAME",
  /** Read by clients and CLI examples; never by the server. */
  apiKey: "APPPORT_SEARCH_API_KEY",
} as const;

export const DEFAULT_DATA_DIR = ".appport-search";

const DEFAULTS: Omit<SearchConfig, "dataDir"> = {
  host: "127.0.0.1",
  port: 8787,
  storage: "file",
  namespace: "appport-search",
  tenant: "default",
  browser: { enabled: false, interaction: false, concurrency: 2 },
  worker: { concurrency: 4, pollMs: 500 },
  devLoopbackPorts: [],
  dnsServers: [],
  limits: { requestsPerMinute: 120, ingestRunsPerHour: 20, ingestMaxRequests: 50, browsePerHour: 30, webQueriesPerHour: 100, retrievePerHour: 60, maxBodyBytes: 64 * 1024, historyRetentionDays: 7 },
  log: "info",
  web: { timeoutMs: 8000, ratePerSecond: 1, concurrency: 4 },
};

export class ConfigError extends Error {}

const bool = (v: string | undefined, name: string): boolean | undefined => {
  if (v === undefined || v === "") return undefined;
  if (["on", "true", "1", "yes"].includes(v.toLowerCase())) return true;
  if (["off", "false", "0", "no"].includes(v.toLowerCase())) return false;
  throw new ConfigError(`${name} must be on or off`);
};
const int = (v: string | undefined, name: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`);
  return n;
};

export interface FileConfig extends Partial<Omit<SearchConfig, "dataDir" | "verifierKey" | "feltdb" | "browser" | "worker" | "limits" | "web">> {
  /** Never contains the provider credential. */
  web?: Partial<Omit<SearchConfig["web"], "apiKey">>;
  browser?: Partial<SearchConfig["browser"]>;
  worker?: Partial<SearchConfig["worker"]>;
  limits?: Partial<SearchConfig["limits"]>;
  feltdb?: { url: string };
}

export function configPath(dataDir: string): string {
  return join(dataDir, "config.json");
}
export function secretsPath(dataDir: string): string {
  return join(dataDir, "secrets.json");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: { dataDir?: string } = {}): SearchConfig {
  const dataDir = resolve(overrides.dataDir ?? env[ENV.dataDir] ?? DEFAULT_DATA_DIR);
  let file: FileConfig = {};
  if (existsSync(configPath(dataDir))) {
    try {
      file = JSON.parse(readFileSync(configPath(dataDir), "utf8")) as FileConfig;
    } catch (error) {
      throw new ConfigError(`${configPath(dataDir)} is not valid JSON: ${(error as Error).message}`);
    }
  }
  validateFileConfig(file, configPath(dataDir));
  let verifierKey = env[ENV.verifierKey];
  if (!verifierKey && existsSync(secretsPath(dataDir))) verifierKey = readVerifierKey(secretsPath(dataDir));
  const storage = (env[ENV.storage] ?? file.storage ?? DEFAULTS.storage) as StorageMode;
  if (!["file", "memory", "remote"].includes(storage)) throw new ConfigError(`${ENV.storage} must be file, memory or remote`);
  const feltdbUrl = env[ENV.feltdbUrl] ?? file.feltdb?.url;
  if (storage === "remote" && !feltdbUrl) throw new ConfigError(`remote storage needs ${ENV.feltdbUrl}`);
  const log = (env[ENV.log] ?? file.log ?? DEFAULTS.log) as SearchConfig["log"];
  if (!["debug", "info", "silent"].includes(log)) throw new ConfigError(`${ENV.log} must be debug, info or silent`);
  const config: SearchConfig = {
    dataDir,
    host: env[ENV.host] ?? file.host ?? DEFAULTS.host,
    port: int(env[ENV.port], ENV.port, 0, 65535) ?? file.port ?? DEFAULTS.port,
    ...((env[ENV.publicUrl] ?? file.publicUrl) ? { publicUrl: (env[ENV.publicUrl] ?? file.publicUrl)!.replace(/\/+$/, "") } : {}),
    storage,
    ...(storage === "remote" ? { feltdb: { url: feltdbUrl!, ...(env[ENV.feltdbToken] ? { token: env[ENV.feltdbToken] } : {}) } } : {}),
    namespace: file.namespace ?? DEFAULTS.namespace,
    tenant: file.tenant ?? DEFAULTS.tenant,
    ...((env[ENV.networkName] ?? file.networkName) ? { networkName: (env[ENV.networkName] ?? file.networkName)!.slice(0, 100) } : {}),
    ...((env[ENV.federationKeyFile] ?? file.federationKeyFile) ? { federationKeyFile: resolve(dataDir, (env[ENV.federationKeyFile] ?? file.federationKeyFile)!) } : {}),
    ...(verifierKey ? { verifierKey } : {}),
    browser: {
      enabled: bool(env[ENV.browser], ENV.browser) ?? file.browser?.enabled ?? DEFAULTS.browser.enabled,
      interaction: bool(env[ENV.browserInteraction], ENV.browserInteraction) ?? file.browser?.interaction ?? DEFAULTS.browser.interaction,
      concurrency: int(env[ENV.browserConcurrency], ENV.browserConcurrency, 1, 16) ?? file.browser?.concurrency ?? DEFAULTS.browser.concurrency,
    },
    worker: {
      concurrency: int(env[ENV.workerConcurrency], ENV.workerConcurrency, 1, 64) ?? file.worker?.concurrency ?? DEFAULTS.worker.concurrency,
      pollMs: file.worker?.pollMs ?? DEFAULTS.worker.pollMs,
    },
    devLoopbackPorts: loopbackPorts(env[ENV.devLoopbackPorts]),
    dnsServers: dnsServers(env[ENV.dnsServers]),
    limits: { ...DEFAULTS.limits, ...file.limits },
    log,
    web: webConfig(env, file),
  };
  checkConsistency(config);
  return config;
}

/**
 * Every key config.json may hold, with its type and range. Unknown keys are refused: a typo
 * ("limit" for "limits", "workers" for "worker") would otherwise be ignored and the default used.
 */
type Rule = { t: "string" | "boolean" | "url"; enum?: readonly string[] } | { t: "int" | "number"; min: number; max: number } | { t: "object"; keys: Record<string, Rule> };
const FILE_SCHEMA: Record<string, Rule> = {
  host: { t: "string" },
  port: { t: "int", min: 0, max: 65535 },
  publicUrl: { t: "url" },
  storage: { t: "string", enum: ["file", "memory", "remote"] },
  feltdb: { t: "object", keys: { url: { t: "url" } } },
  namespace: { t: "string" },
  tenant: { t: "string" },
  federationKeyFile: { t: "string" },
  networkName: { t: "string" },
  log: { t: "string", enum: ["debug", "info", "silent"] },
  browser: { t: "object", keys: { enabled: { t: "boolean" }, interaction: { t: "boolean" }, concurrency: { t: "int", min: 1, max: 16 } } },
  worker: { t: "object", keys: { concurrency: { t: "int", min: 1, max: 64 }, pollMs: { t: "int", min: 50, max: 60_000 } } },
  limits: {
    t: "object",
    keys: {
      requestsPerMinute: { t: "int", min: 1, max: 100_000 },
      ingestRunsPerHour: { t: "int", min: 0, max: 100_000 },
      ingestMaxRequests: { t: "int", min: 1, max: 1000 },
      browsePerHour: { t: "int", min: 0, max: 100_000 },
      webQueriesPerHour: { t: "int", min: 0, max: 100_000 },
      retrievePerHour: { t: "int", min: 0, max: 100_000 },
      maxBodyBytes: { t: "int", min: 1024, max: 16 * 1024 * 1024 },
      historyRetentionDays: { t: "int", min: 1, max: 3650 },
    },
  },
  web: {
    t: "object",
    keys: {
      provider: { t: "string", enum: ["brave"] },
      termsAcknowledged: { t: "string" },
      baseUrl: { t: "url" },
      timeoutMs: { t: "int", min: 100, max: 120_000 },
      ratePerSecond: { t: "number", min: 0.01, max: 100 },
      concurrency: { t: "int", min: 1, max: 64 },
      priceUsdPerRequest: { t: "number", min: 0, max: 100 },
    },
  },
};
const SECRET_KEYS = /^(apiKey|token|verifierKey|password|secret)$/i;

export function validateFileConfig(file: unknown, where = "config.json"): void {
  if (!file || typeof file !== "object" || Array.isArray(file)) throw new ConfigError(`${where} must hold a JSON object`);
  const walk = (obj: Record<string, unknown>, schema: Record<string, Rule>, path: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const name = path ? `${path}.${k}` : k;
      if (SECRET_KEYS.test(k)) throw new ConfigError(`${where}: ${name} is a credential; config.json must not hold secrets (set it in the environment)`);
      const rule = schema[k];
      if (!rule) throw new ConfigError(`${where}: unknown setting ${name} (known: ${Object.keys(schema).join(", ")})`);
      const bad = (what: string) => new ConfigError(`${where}: ${name} must be ${what}`);
      if (rule.t === "object") {
        if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("an object");
        walk(v as Record<string, unknown>, rule.keys, name);
      } else if (rule.t === "int" || rule.t === "number") {
        if (typeof v !== "number" || !Number.isFinite(v) || (rule.t === "int" && !Number.isInteger(v)) || v < rule.min || v > rule.max) throw bad(`${rule.t === "int" ? "an integer" : "a number"} from ${rule.min} to ${rule.max}`);
      } else if (rule.t === "boolean") {
        if (typeof v !== "boolean") throw bad("true or false");
      } else {
        if (typeof v !== "string" || v === "") throw bad("a non-empty string");
        if (rule.t === "string" && rule.enum && !rule.enum.includes(v)) throw bad(`one of ${rule.enum.join(", ")}`);
        if (rule.t === "url") checkUrl(v, name, where);
      }
    }
  };
  walk(file as Record<string, unknown>, FILE_SCHEMA, "");
}

function checkUrl(v: string, name: string, where: string): void {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${where}: ${name} must be an absolute http(s) URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(`${where}: ${name} must be an http(s) URL`);
  if (u.username || u.password) throw new ConfigError(`${where}: ${name} must not embed credentials`);
}

/** The API-key verifier key. The file must be private to its owner, like the signing key file. */
function readVerifierKey(path: string): string {
  const st = statSync(path);
  if (!st.isFile()) throw new ConfigError(`${path} is not a regular file`);
  if (process.platform !== "win32" && st.mode & 0o077) throw new ConfigError(`${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); it holds the API-key verifier key. Run: chmod 600 ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(`${path} is not valid JSON (${(error as Error).message}); restore it from backup. A new verifier key would invalidate every issued API key.`);
  }
  const key = (parsed as { verifierKey?: unknown })?.verifierKey;
  if (typeof key !== "string" || key.length < 32) throw new ConfigError(`${path} has no usable verifierKey; restore it from backup. A new verifier key would invalidate every issued API key.`);
  return key;
}

function dnsServers(v: string | undefined): string[] {
  const list = (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  for (const s of list) {
    const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(s);
    const ip = m && isIP(m[1]!) ? m[1]! : isIP(s) ? s : "";
    const port = m?.[2] && isIP(m[1]!) ? Number(m[2]) : 53;
    if (!ip || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${ENV.dnsServers} must list IP addresses, optionally with :port (got ${s})`);
  }
  return list;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Settings that are each valid but contradict one another are refused, not silently resolved. */
function checkConsistency(c: SearchConfig): void {
  if (c.publicUrl) checkUrl(c.publicUrl, ENV.publicUrl, "configuration");
  if (c.web.baseUrl) checkUrl(c.web.baseUrl, ENV.webBaseUrl, "configuration");
  if (c.devLoopbackPorts.length && !LOOPBACK_HOSTS.has(c.host))
    throw new ConfigError(`${ENV.devLoopbackPorts} is for local development only and lets retrieval reach services on this machine; it cannot be combined with host ${c.host}, which accepts connections from other machines. Bind to 127.0.0.1 or unset ${ENV.devLoopbackPorts}.`);
  if (c.browser.interaction && !c.browser.enabled) throw new ConfigError(`browser interaction is on but the browser is off; set ${ENV.browser}=on or turn interaction off`);
  if (c.storage === "memory" && c.federationKeyFile) throw new ConfigError(`${ENV.federationKeyFile} has no effect with in-memory storage (keys are kept in memory); remove it or use file storage`);
  if (c.web.provider && c.web.baseUrl && new URL(c.web.baseUrl).protocol !== "https:" && !LOOPBACK_HOSTS.has(new URL(c.web.baseUrl).hostname.replace(/^\[|\]$/g, "")))
    throw new ConfigError(`${ENV.webBaseUrl} must use https (the provider credential is sent to it); plain http is accepted only for a loopback test endpoint`);
}

function webConfig(env: NodeJS.ProcessEnv, file: FileConfig): SearchConfig["web"] {
  if (file.web && "apiKey" in (file.web as Record<string, unknown>)) throw new ConfigError(`config.json must not contain a provider credential; set ${ENV.braveApiKey} in the environment`);
  const provider = env[ENV.webProvider] ?? file.web?.provider;
  if (provider !== undefined && provider !== "" && provider !== "brave") throw new ConfigError(`${ENV.webProvider} must be brave (the only reviewed provider)`);
  const ack = env[ENV.webTermsAck] ?? file.web?.termsAcknowledged;
  const base = env[ENV.webBaseUrl] ?? file.web?.baseUrl;
  const apiKey = env[ENV.braveApiKey];
  return {
    ...(provider ? { provider: "brave" as const } : {}),
    ...(ack ? { termsAcknowledged: ack } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(base ? { baseUrl: base } : {}),
    timeoutMs: file.web?.timeoutMs ?? DEFAULTS.web.timeoutMs,
    ratePerSecond: file.web?.ratePerSecond ?? DEFAULTS.web.ratePerSecond,
    concurrency: file.web?.concurrency ?? DEFAULTS.web.concurrency,
    ...(file.web?.priceUsdPerRequest !== undefined ? { priceUsdPerRequest: file.web.priceUsdPerRequest } : {}),
  };
}

/** The base URL clients should use. */
export function baseUrl(config: SearchConfig, port = config.port): string {
  if (config.publicUrl) return config.publicUrl;
  const host = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host.includes(":") ? `[${config.host}]` : config.host;
  return `http://${host}:${port}`;
}

/**
 * Create the data directory, a config file and a verifier key, without overwriting
 * anything that exists. Returns what was created.
 */
export function initDataDir(dataDir: string, settings: FileConfig = {}): { created: string[] } {
  validateFileConfig(settings, "init settings");
  const created: string[] = [];
  const dir = resolve(dataDir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    created.push(dir);
  }
  if (!existsSync(configPath(dir))) {
    writeFileSync(configPath(dir), JSON.stringify({ storage: "file", host: DEFAULTS.host, port: DEFAULTS.port, ...settings }, null, 2) + "\n", { mode: 0o644 });
    created.push(configPath(dir));
  }
  if (!existsSync(secretsPath(dir))) {
    writeFileSync(secretsPath(dir), JSON.stringify({ verifierKey: randomBytes(32).toString("base64url") }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(secretsPath(dir), 0o600);
    created.push(secretsPath(dir));
  }
  return { created };
}

function loopbackPorts(v: string | undefined): number[] {
  if (!v?.trim()) return [];
  const ports = v.split(",").map((x) => Number(x.trim()));
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) throw new ConfigError(`${ENV.devLoopbackPorts} must be a comma-separated list of ports`);
  return [...new Set(ports)];
}
