import type { IdentifierInput, RelationshipInput } from "@appport/search-core";
import type { AdapterObservation, AdapterOutput, DocumentAdapter, DocumentContext, Finding, FollowUp } from "./types.js";
import { boundJson, httpUrl, invalid, isObject, observation, parseJsonDocument, statements, str } from "./util.js";

/**
 * MCP metadata adapters. Neither connects to a server.
 *
 *  - `mcpRegistryAdapter`: a page of the official MCP Registry API
 *    (`GET /v0.1/servers` -> `{ servers: [{ server, _meta }], metadata: { nextCursor, count } }`).
 *  - `mcpServerJsonAdapter`: a single `server.json` document (publisher submission or explicit URL).
 *
 * `server.json` does not describe tools; tools are only obtainable by connecting
 * (`tools/list`), which discovery never does. Tool claims can arrive only as
 * publisher declarations, and are recorded as such.
 */

const OFFICIAL = "io.modelcontextprotocol.registry/official";

function normalizeServer(
  server: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  context: DocumentContext,
  adapter: { id: string; version: string },
  registry: string | undefined,
  index: string,
  findings: Finding[],
): AdapterObservation[] {
  const name = str(server["name"], 300);
  const description = str(server["description"], 2000);
  const version = str(server["version"], 100);
  if (!name || !description || !version) {
    findings.push({ severity: "warning", code: "mcp.server-invalid", message: "server.json requires name, description and version", path: index });
    return [];
  }
  const identifiers: IdentifierInput[] = [];
  if (registry) identifiers.push({ scheme: "mcp-registry-name", value: `${registry}/${name}` });
  type Remote = { type: string; url: string; templated: boolean; requiresAuth: boolean; headers?: unknown };
  const remotes: Remote[] = [];
  if (Array.isArray(server["remotes"])) {
    server["remotes"].slice(0, 20).forEach((r, i) => {
      if (!isObject(r)) return;
      const type = str(r["type"], 50);
      const raw = str(r["url"], 2000);
      if (!type || !raw) {
        findings.push({ severity: "warning", code: "mcp.remote-invalid", message: "remote requires type and url", path: `${index}/remotes/${i}` });
        return;
      }
      const templated = /[{}]/.test(raw);
      const url = templated ? raw : httpUrl(raw);
      if (!url) {
        findings.push({ severity: "warning", code: "mcp.remote-invalid", message: "remote url is not http(s)", path: `${index}/remotes/${i}` });
        return;
      }
      const headers = Array.isArray(r["headers"]) ? r["headers"] : [];
      const requiresAuth = headers.some(
        (h) => isObject(h) && h["isRequired"] === true && (h["isSecret"] === true || String(h["name"]).toLowerCase() === "authorization"),
      );
      remotes.push({
        type,
        url,
        templated,
        requiresAuth,
        // Header descriptions only; values are templates, never credentials we hold.
        ...(headers.length ? { headers: boundJson(headers.map((h) => (isObject(h) ? { name: h["name"], isRequired: h["isRequired"], isSecret: h["isSecret"], description: h["description"] } : h))) } : {}),
      });
      if (!templated) identifiers.push({ scheme: "mcp-endpoint", value: url });
    });
  }
  if (identifiers.length === 0) {
    if (context.url) identifiers.push({ scheme: "url", value: context.url });
    else if (context.origin.kind === "submitted") identifiers.push({ scheme: "publisher-ref", value: `${context.origin.publisherId}/mcp/${name}` });
  }
  if (identifiers.length === 0) {
    findings.push({ severity: "warning", code: "mcp.no-identity", message: "server has no registry name, concrete remote or document URL", path: index });
    return [];
  }
  const packages = Array.isArray(server["packages"])
    ? server["packages"]
        .filter(isObject)
        .slice(0, 20)
        .map((p) => ({
          registryType: str(p["registryType"], 50),
          identifier: str(p["identifier"], 300),
          version: str(p["version"], 100),
          transport: isObject(p["transport"]) ? str(p["transport"]["type"], 50) : undefined,
        }))
    : [];
  const official = meta && isObject(meta[OFFICIAL]) ? (meta[OFFICIAL] as Record<string, unknown>) : undefined;
  const status = official ? str(official["status"], 50) : undefined;
  const relationships: RelationshipInput[] = [];
  const website = httpUrl(server["websiteUrl"]);
  if (website) relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: website }] } });
  const repository = isObject(server["repository"]) ? httpUrl(server["repository"]["url"]) : undefined;

  const schema = str(server["$schema"], 300);
  const input = observation(
    context,
    adapter,
    "mcp_server",
    identifiers,
    statements({
      name: str(server["title"], 200) ?? name,
      "mcp.name": name,
      description,
      version,
      protocols: ["mcp"],
      interfaces: remotes.map((r) => ({ protocol: "mcp", transport: r.type, url: r.url, templated: r.templated || undefined, requiresAuth: r.requiresAuth })),
      "auth.required": remotes.length ? remotes.every((r) => r.requiresAuth) : undefined,
      packages: packages.length ? packages : undefined,
      websiteUrl: website,
      repository,
      icons: Array.isArray(server["icons"]) ? boundJson(server["icons"]) : undefined,
      "mcp.serverJsonSchema": schema,
      "registry.status": status,
      "registry.publishedAt": official ? str(official["publishedAt"], 50) : undefined,
      "registry.updatedAt": official ? str(official["updatedAt"], 50) : undefined,
      "registry.isLatest": official && typeof official["isLatest"] === "boolean" ? official["isLatest"] : undefined,
      native: { protocol: "mcp", kind: "server", id: name, ...(schema ? { serverJsonSchema: schema } : {}), ...(registry ? { registry } : {}), ...(context.url ? { document: context.url } : {}), documentVersion: version },
    }),
    { relationships, protocol: { name: "mcp", ...(schema ? { version: schema.match(/schemas\/([0-9-]+)\//)?.[1] ?? schema } : {}) } },
  );
  // A registry entry marked deleted (typically a moderation action) never creates a resource.
  return [{ input, ...(status === "deleted" ? { requireExisting: true } : {}) }];
}

export const mcpRegistryAdapter: DocumentAdapter = {
  id: "mcp-registry",
  version: "0.2.0",
  accept: ["application/json"],
  retainOriginal: false,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const parsed = parseJsonDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    const page = parsed.value;
    if (!isObject(page) || !Array.isArray(page["servers"])) {
      return invalid({ severity: "error", code: "mcp-registry.shape", message: "expected { servers: [...] }" });
    }
    const registry = context.url ? new URL(context.url).host : undefined;
    const findings: Finding[] = [];
    const observations: AdapterObservation[] = [];
    page["servers"].slice(0, 100).forEach((entry, i) => {
      if (!isObject(entry) || !isObject(entry["server"])) {
        findings.push({ severity: "warning", code: "mcp-registry.entry-invalid", message: "entry requires a server object", path: `/servers/${i}` });
        return;
      }
      observations.push(
        ...normalizeServer(entry["server"], isObject(entry["_meta"]) ? entry["_meta"] : undefined, context, mcpRegistryAdapter, registry, `/servers/${i}`, findings),
      );
    });
    const followUps: FollowUp[] = [];
    const meta = isObject(page["metadata"]) ? page["metadata"] : undefined;
    const cursor = meta ? str(meta["nextCursor"], 500) : undefined;
    if (cursor && context.url) {
      const next = new URL(context.url);
      next.searchParams.set("cursor", cursor);
      followUps.push({ rule: "mcp-registry-page", url: next.toString(), reason: "registry pagination (metadata.nextCursor)" });
    }
    findings.push({ severity: "info", code: "mcp.tools-not-described", message: "server.json does not describe tools; tools were not retrieved (no connection is made during discovery)" });
    return {
      status: observations.length ? "parsed" : "empty",
      protocol: { name: "mcp-registry", version: context.url?.match(/\/(v0(?:\.\d+)?)\//)?.[1] ?? "v0.1" },
      observations,
      followUps,
      findings,
    };
  },
};

export const mcpServerJsonAdapter: DocumentAdapter = {
  id: "mcp-server-json",
  version: "0.2.0",
  accept: ["application/json"],
  retainOriginal: true,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const parsed = parseJsonDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    if (!isObject(parsed.value)) return invalid({ severity: "error", code: "mcp.not-object", message: "server.json must be an object" });
    const findings: Finding[] = [];
    const observations = normalizeServer(parsed.value, isObject(parsed.value["_meta"]) ? parsed.value["_meta"] : undefined, context, mcpServerJsonAdapter, undefined, "", findings);
    if (!observations.length) return invalid(...findings, { severity: "error", code: "mcp.server-invalid", message: "not a usable server.json" });
    return {
      status: "parsed",
      protocol: { name: "mcp", version: str(parsed.value["$schema"], 300) },
      observations,
      primary: { resourceType: "mcp_server", identifiers: observations[0]!.input.identifiers },
      followUps: [],
      findings,
    };
  },
};
