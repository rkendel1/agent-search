import { readFileSync } from "node:fs";
import { ENV, baseUrl, loadConfig } from "./config.js";

/**
 * `appport-search publish`: the publisher's side of the CLI. It talks to a running Search
 * service over the REST API with a publisher key, exactly as any other client would; it
 * needs no data directory and no knowledge of the storage underneath.
 */

type Values = Record<string, string | boolean | string[] | undefined>;
type Io = { out: (s?: string) => void; err: (s: string) => void; dataDir?: string | undefined };

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

function client(base: string, key: string) {
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      throw new ApiError(0, "UNREACHABLE", `cannot reach ${base}: ${(e as Error).message}. Is the service running (appport-search start)? Pass --url <base>.`);
    }
    const json = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string; details?: unknown } };
    if (!res.ok) throw new ApiError(res.status, json.error?.code ?? String(res.status), json.error?.message ?? res.statusText, json.error?.details);
    return json as never;
  };
  return { get: (p: string) => call("GET", p), post: (p: string, b: unknown = {}) => call("POST", p, b) };
}

/** A useful default protocol from the URL's shape; asked for when it cannot be told. */
export function inferProtocol(url: string, hasDocument: boolean): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const p = u.pathname.toLowerCase();
  if (p.endsWith("/agent-card.json") || p.endsWith("/agent.json")) return "a2a";
  if (/openapi|swagger/.test(p) && /\.(json|ya?ml)$/.test(p)) return "openapi";
  if (/\/mcp\/?$/.test(p) || p.endsWith("/sse")) return "mcp";
  if ((p === "/" || p === "") && !hasDocument) return "appport";
  return undefined;
}

type View = {
  id: string;
  state: string;
  protocol: string;
  canonicalUrl: string;
  scope: string;
  ownership: { status: string; method?: string; expiresAt?: string; reason?: string };
  challenges: { id: string; method: string; expiresAt: string; instructions: Record<string, string>; lastFailure?: { reason: string } }[];
  capabilities: { id: string; name: string; status: string }[];
  resource?: { id: string; name?: string; status: string };
  refresh: { applies: boolean; inProgress: boolean; lastOutcome?: string; lastError?: string; nextAt?: string };
  lastError?: { message: string };
  next: string[];
};

function printView(io: Io, v: View): void {
  io.out(`${v.id}  ${v.protocol}  ${v.canonicalUrl}  (${v.scope})`);
  io.out(`  state      ${v.state}${v.refresh.inProgress ? " (Search is reading it now)" : ""}`);
  io.out(`  ownership  ${v.ownership.status}${v.ownership.method ? ` via ${v.ownership.method}` : ""}${v.ownership.expiresAt ? `, until ${v.ownership.expiresAt}` : ""}${v.ownership.reason ? ` (${v.ownership.reason})` : ""}`);
  if (v.resource) io.out(`  resource   ${v.resource.id} ${v.resource.name ?? ""} [${v.resource.status}]`);
  if (v.capabilities.length) io.out(`  capabilities (${v.capabilities.length}): ${v.capabilities.slice(0, 12).map((c) => `${c.name}${c.status === "active" ? "" : ` [${c.status}]`}`).join(", ")}${v.capabilities.length > 12 ? ", ..." : ""}`);
  if (v.refresh.applies && (v.refresh.lastOutcome || v.refresh.nextAt)) io.out(`  refresh    last ${v.refresh.lastOutcome ?? "never"}${v.refresh.lastError ? ` (${v.refresh.lastError})` : ""}${v.refresh.nextAt ? `, next ${v.refresh.nextAt}` : ""}`);
  if (v.lastError) io.out(`  last error ${v.lastError.message}`);
  for (const n of v.next) io.out(`  next: ${n}`);
}

function printChallenge(io: Io, c: View["challenges"][number]): void {
  const i = c.instructions;
  if (c.method === "http") {
    io.out(`Prove you control the origin. Serve this line at ${i["url"]} (text/plain):`);
    io.out();
    io.out(`  ${i["content"]}`);
  } else {
    io.out(`Prove you control the host name. Create this DNS record:`);
    io.out();
    io.out(`  ${i["name"]}  TXT  "${i["value"]}"`);
  }
  io.out();
  io.out(`Challenge ${c.id} expires ${c.expiresAt}. ${i["note"] ?? ""}`);
  if (c.lastFailure) io.out(`Last check failed: ${c.lastFailure.reason}`);
  io.out("Then run the same publish command again.");
}

export async function publishCommand(args: string[], values: Values, io: Io): Promise<number> {
  const key = process.env[ENV.apiKey];
  if (!key) {
    io.err(`set ${ENV.apiKey} to a publisher key (the operator creates one with: appport-search publisher create --name <name>)`);
    return 2;
  }
  const base = String(values["url"] ?? process.env["APPPORT_SEARCH_URL"] ?? baseUrl(loadConfig(process.env, io.dataDir ? { dataDir: io.dataDir } : {}))).replace(/\/+$/, "");
  const api = client(base, key);
  const json = !!values["json"];
  const [first, id] = args;
  const reason = typeof values["reason"] === "string" ? values["reason"] : undefined;
  try {
    if (first === "status") {
      if (id) {
        const v: View = await api.get(`/v1/publications/${encodeURIComponent(id)}`);
        json ? io.out(JSON.stringify(v)) : printView(io, v);
      } else {
        const r: { publications: View[] } = await api.get("/v1/publications");
        if (json) io.out(JSON.stringify(r));
        else if (!r.publications.length) io.out("No publications yet. Start one: appport-search publish <url>");
        else for (const v of r.publications) io.out(`${v.id}  ${v.state.padEnd(20)} ${v.protocol.padEnd(7)} ownership=${v.ownership.status.padEnd(8)} ${v.canonicalUrl}`);
      }
      return 0;
    }
    if (first === "keys") {
      if (id === "rotate" || id === "revoke") {
        const k = args[2];
        if (!k) throw new ApiError(0, "USAGE", `usage: appport-search publish keys ${id} <key-id>`);
        const r: { secret?: string; key: { id: string } } = await api.post(`/v1/publisher/keys/${encodeURIComponent(k)}/${id}`);
        if (json) io.out(JSON.stringify(r));
        else if (r.secret) io.out(`Replaced ${k}; it no longer works. New key ${r.key.id}:\n\n${ENV.apiKey}=${r.secret}`);
        else io.out(`Revoked ${k}.`);
        return 0;
      }
      const r: { publisher: { id: string; name: string }; scopes: string[]; keys: { id: string; keyPrefix: string; status: string; name: string; lastUsedAt?: string }[] } = await api.get("/v1/publisher");
      if (json) io.out(JSON.stringify(r));
      else {
        io.out(`${r.publisher.name} (${r.publisher.id}); scopes ${r.scopes.join(", ")}`);
        for (const k of r.keys) io.out(`  ${k.id}  ${k.keyPrefix}  ${k.status.padEnd(7)} ${k.name}${k.lastUsedAt ? `  last used ${k.lastUsedAt}` : ""}`);
      }
      return 0;
    }
    if (first === "verify" || first === "verification") {
      // A publication id or a resource id. Reading works for any visible resource; a check can be
      // requested only for this publisher's registered resources (the service enforces it).
      const view = args[2];
      if (!id) throw new ApiError(0, "USAGE", "usage: appport-search publish verify <publication-id|resource-id>   |   publish verification <id> [history|changes|availability|relationships]");
      let resourceId = id;
      if (id.startsWith("pbl_")) {
        const p: View & { resource?: { id: string } } = await api.get(`/v1/publications/${encodeURIComponent(id)}`);
        if (!p.resource?.id) throw new ApiError(0, "USAGE", `publication ${id} is not published yet: nothing to verify`);
        resourceId = p.resource.id;
      }
      const path = `/v1/resources/${encodeURIComponent(resourceId)}`;
      if (first === "verify") {
        const r: { queued: boolean; supported: boolean; reason?: string } = await api.post(`${path}/verification`, reason ? { reason } : {});
        if (json) io.out(JSON.stringify(r));
        else io.out(r.queued ? `Queued a check of ${resourceId}. Read the result with: appport-search publish verification ${resourceId}` : `Not checkable: ${r.reason ?? "unsupported protocol"} (recorded as unverifiable)`);
        return 0;
      }
      const sub = view && ["history", "changes", "availability", "relationships"].includes(view) ? (view === "relationships" ? "/relationships" : `/verification/${view}`) : "/verification";
      const r = await api.get(`${path}${sub}`);
      if (json || sub !== "/verification") io.out(JSON.stringify(r, null, json ? 0 : 2));
      else printVerification(io, r as never);
      return 0;
    }
    if (["refresh", "retire", "reactivate", "history", "update"].includes(first ?? "")) {
      if (!id) throw new ApiError(0, "USAGE", `usage: appport-search publish ${first} <publication-id>`);
      const path = `/v1/publications/${encodeURIComponent(id)}`;
      if (first === "history") {
        const h = await api.get(`${path}/history`);
        io.out(JSON.stringify(h, null, json ? 0 : 2));
        return 0;
      }
      let v: View;
      if (first === "update") {
        const file = (values["document"] ?? values["tools"]) as string | undefined;
        if (!file) throw new ApiError(0, "USAGE", "usage: appport-search publish update <publication-id> --document <file> | --tools <file>");
        const r: { publication: View; recorded?: unknown } = await api.post(`${path}/document`, { document: readFileSync(file, "utf8"), kind: values["tools"] ? "tools" : "primary" });
        v = r.publication;
        if (!json) io.out(r.recorded ? "Recorded the new document as the publisher's claims; earlier contracts stay in history." : "Stored the new document; it is recorded when the publication is published.");
      } else v = await api.post(`${path}/${first}`, reason ? { reason } : {});
      json ? io.out(JSON.stringify(v)) : printView(io, v);
      return 0;
    }

    // publish <url>: every step is idempotent, so the command is safe to run again.
    const url = first;
    if (!url) throw new ApiError(0, "USAGE", "usage: appport-search publish <url> [--protocol appport|a2a|mcp|openapi|web] [--document <file>] [--method http|dns]");
    const documentFile = values["document"] as string | undefined;
    const protocol = (values["protocol"] as string | undefined) ?? inferProtocol(url, !!documentFile);
    if (!protocol) throw new ApiError(0, "USAGE", "cannot tell the protocol from the URL; pass --protocol appport|a2a|mcp|openapi|web");
    const scope = Array.isArray(values["scope"]) ? values["scope"][0] : undefined;
    const created: { publication: View; existing: boolean } = await api.post("/v1/publications", {
      protocol,
      url,
      ...(documentFile ? { document: readFileSync(documentFile, "utf8") } : {}),
      ...(values["tools"] ? { tools: readFileSync(values["tools"] as string, "utf8") } : {}),
      ...(scope ? { scope } : {}),
    });
    let v = created.publication;
    if (!json) io.out(`${created.existing ? "Continuing" : "Created"} publication ${v.id} (${v.protocol}, ${v.canonicalUrl}, ${v.scope})`);
    if (v.state === "draft" || v.state === "pending-verification") {
      const preview: { resources: { type: string }[]; capabilities: { name: string }[]; findings: { severity: string; message: string }[]; complete: boolean } = await api.get(`/v1/publications/${v.id}/preview`);
      if (!json) {
        io.out(`Preview: ${preview.resources.map((r) => r.type).join(", ") || "no resource"}; ${preview.capabilities.length} capabilities${preview.capabilities.length ? `: ${preview.capabilities.slice(0, 10).map((c) => c.name).join(", ")}${preview.capabilities.length > 10 ? ", ..." : ""}` : ""}${preview.complete ? "" : " (incomplete: nothing will be removed on its account)"}`);
        for (const f of preview.findings.filter((f) => f.severity !== "info").slice(0, 10)) io.out(`  ${f.severity}: ${f.message}`);
      }
      if (!preview.resources.length) {
        io.err("The preview found nothing to publish; fix the document or URL first.");
        return 3;
      }
    }
    if (v.ownership.status !== "verified" && v.state !== "suspended" && v.state !== "retired") {
      const method = (values["method"] as string | undefined) ?? "http";
      let challenge = v.challenges.find((c) => c.method === method);
      if (!challenge) challenge = await api.post(`/v1/publications/${v.id}/challenges`, { method });
      const result: { outcome: string; reason?: string; publication: View } = await api.post(`/v1/publications/${v.id}/challenges/${challenge!.id}/verify`);
      v = result.publication;
      if (result.outcome !== "verified") {
        if (json) io.out(JSON.stringify({ publication: v, challenge, outcome: result.outcome, reason: result.reason }));
        else printChallenge(io, { ...challenge!, lastFailure: { reason: result.reason ?? "not found" } });
        return 3;
      }
      if (!json) io.out(`Ownership verified (${method}) until ${v.ownership.expiresAt}.`);
    }
    if (v.state !== "published") v = await api.post(`/v1/publications/${v.id}/publish`);
    const wait = Number(values["wait"] ?? 30);
    const deadline = Date.now() + wait * 1000;
    while (v.state !== "published" && v.refresh.inProgress && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      v = await api.get(`/v1/publications/${v.id}`);
    }
    if (json) io.out(JSON.stringify(v));
    else {
      printView(io, v);
      if (v.state === "published") io.out("Published. It is searchable once the index catches up (seconds). Publishing grants no authority to use it and no ranking preference.");
      else if (v.refresh.inProgress) io.out(`Still being read; check later: appport-search publish status ${v.id}`);
    }
    return v.state === "published" ? 0 : 3;
  } catch (e) {
    if (e instanceof ApiError) {
      io.err(`error: ${e.message}${e.code && e.status ? ` (${e.code}, HTTP ${e.status})` : ""}`);
      if (e.details && typeof e.details === "object") io.err(JSON.stringify(e.details).slice(0, 600));
      if (e.status === 401) io.err(`${ENV.apiKey} is not a valid key for ${base}.`);
      if (e.status === 403 && /not permitted|Missing permission/i.test(e.message)) io.err("This key is not a publisher key (it needs search.publish for one publisher).");
      return e.code === "USAGE" ? 1 : 2;
    }
    throw e;
  }
}

/** Human-readable verification status (the JSON is available with --json). */
export function printVerification(io: Io, r: { resourceId: string; protocol: string; support: { supported: boolean; reason?: string; notChecked?: string[] }; checks: { target: string; result: string; checkedAt: string; lastPassedAt: string | null; failure?: { category: string; detail?: string }; contract?: { fingerprint: string; version: string | null; complete: boolean } }[]; schedule: { enrolled: boolean; state?: string; nextAt?: string }; ownership?: { note: string }; note?: string }): void {
  io.out(`${r.resourceId}  protocol ${r.protocol}  ${r.support.supported ? "checkable" : `not checkable: ${r.support.reason ?? ""}`}`);
  if (!r.checks.length) io.out("  no checks recorded yet");
  for (const c of r.checks) {
    io.out(`  ${c.target.padEnd(28)} ${c.result.padEnd(13)} checked ${c.checkedAt}${c.lastPassedAt && c.result !== "passed" ? `  last passed ${c.lastPassedAt}` : ""}`);
    if (c.failure) io.out(`      ${c.failure.category}${c.failure.detail ? `: ${c.failure.detail}` : ""}`);
    if (c.contract) io.out(`      contract ${c.contract.fingerprint.slice(0, 23)}…${c.contract.version ? ` version ${c.contract.version}` : ""}${c.contract.complete ? "" : " (incomplete: remote references not checked)"}`);
  }
  io.out(`  schedule: ${r.schedule.enrolled ? `${r.schedule.state}${r.schedule.nextAt ? `, next ${r.schedule.nextAt}` : ""}` : "not enrolled"}`);
  if (r.support.notChecked?.length) io.out(`  not checked: ${r.support.notChecked.join("; ")}`);
  if (r.ownership) io.out(`  ${r.ownership.note}`);
  if (r.note) io.out(`  ${r.note}`);
}
