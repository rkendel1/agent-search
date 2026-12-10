import { parse as parseYaml } from "yaml";
import type { IdentifierInput, RelationshipInput } from "@appport/search-core";
import type { AdapterObservation, AdapterOutput, DocumentAdapter, DocumentContext, Finding } from "./types.js";
import { boundJson, decode, httpUrl, invalid, isObject, MAX_DOCUMENT_CHARS, observation, requiresAuth, statements, str, strArray } from "./util.js";

/**
 * OpenAPI 3.0 / 3.1 adapter (JSON or YAML).
 *
 * Produces one `api` resource for the document and one `capability` resource per
 * operation, joined by `exposes`. Only local `#/...` references are resolved (bounded
 * depth, cycle-safe); remote `$ref`s are left unresolved and reported, never fetched.
 * Swagger 2.0 is reported as unsupported. Operations are never invoked.
 */

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;
const MAX_OPERATIONS = 500;

function parseDocument(body: Uint8Array): { ok: true; value: unknown } | { ok: false; finding: Finding } {
  const text = decode(body).replace(/^﻿/, "");
  if (text.length > MAX_DOCUMENT_CHARS) return { ok: false, finding: { severity: "error", code: "document.too-large", message: "document exceeds the parse limit" } };
  const trimmed = text.trimStart();
  try {
    if (trimmed.startsWith("{")) return { ok: true, value: JSON.parse(text) };
    // maxAliasCount bounds YAML alias expansion ("billion laughs").
    return { ok: true, value: parseYaml(text, { maxAliasCount: 100, prettyErrors: false }) };
  } catch (error) {
    return { ok: false, finding: { severity: "error", code: "openapi.unparseable", message: `not JSON or YAML: ${(error as Error).message.slice(0, 200)}` } };
  }
}

/** Resolve local references only, without following cycles. */
function makeResolver(root: Record<string, unknown>, findings: Finding[]) {
  const remote = new Set<string>();
  const lookup = (ref: string): unknown => {
    if (!ref.startsWith("#/")) {
      if (!remote.has(ref)) {
        remote.add(ref);
        findings.push({ severity: "info", code: "openapi.remote-ref", message: `remote reference not followed: ${ref.slice(0, 200)}` });
      }
      return undefined;
    }
    let node: unknown = root;
    for (const part of ref.slice(2).split("/")) {
      const key = decodeURIComponent(part.replace(/~1/g, "/").replace(/~0/g, "~"));
      if (!isObject(node) && !Array.isArray(node)) return undefined;
      node = (node as Record<string, unknown>)[key];
    }
    return node;
  };
  const resolve = (value: unknown, depth = 0, stack: string[] = []): unknown => {
    if (depth > 10) return { $ref: "(depth limit)" };
    if (Array.isArray(value)) return value.slice(0, 100).map((v) => resolve(v, depth + 1, stack));
    if (!isObject(value)) return value;
    const ref = typeof value["$ref"] === "string" ? value["$ref"] : undefined;
    if (ref) {
      if (stack.includes(ref)) return { $ref: ref, circular: true };
      const target = lookup(ref);
      if (target === undefined) return { $ref: ref, unresolved: true };
      return resolve(target, depth + 1, [...stack, ref]);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 200)) out[k] = resolve(v, depth + 1, stack);
    return out;
  };
  return resolve;
}

export const openApiAdapter: DocumentAdapter = {
  id: "openapi",
  version: "0.2.0",
  accept: ["application/json", "application/*+json", "application/yaml", "application/x-yaml", "application/*+yaml", "text/yaml", "text/x-yaml", "text/plain"],
  retainOriginal: true,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const parsed = parseDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    const doc = parsed.value;
    if (!isObject(doc)) return invalid({ severity: "error", code: "openapi.not-object", message: "an OpenAPI document must be an object" });
    if (typeof doc["swagger"] === "string") {
      return invalid({ severity: "error", code: "openapi.swagger2-unsupported", message: `Swagger ${doc["swagger"]} is not supported (OpenAPI 3.x only)` });
    }
    const oas = str(doc["openapi"], 20);
    if (!oas || !/^3\.[01]\.\d+/.test(oas)) {
      return invalid({ severity: "error", code: "openapi.version", message: `unsupported or missing openapi version: ${oas ?? "(none)"}` });
    }
    const info = isObject(doc["info"]) ? doc["info"] : undefined;
    const title = info ? str(info["title"], 300) : undefined;
    const apiVersion = info ? str(info["version"], 100) : undefined;
    if (!title || !apiVersion) return invalid({ severity: "error", code: "openapi.info", message: "info.title and info.version are required", path: "/info" });
    const findings: Finding[] = [];
    const paths = isObject(doc["paths"]) ? doc["paths"] : undefined;
    if (!paths && oas.startsWith("3.0")) return invalid({ severity: "error", code: "openapi.paths", message: "paths is required in OpenAPI 3.0", path: "/paths" });
    if (!context.url && context.origin.kind !== "submitted") return invalid({ severity: "error", code: "openapi.no-identity", message: "an OpenAPI document needs a source URL" });

    const resolve = makeResolver(doc, findings);
    const base = context.url;
    const docId: IdentifierInput = context.url
      ? { scheme: "openapi-document", value: context.url }
      : { scheme: "publisher-ref", value: `${(context.origin as { publisherId: string }).publisherId}/openapi/${title}@${apiVersion}` };

    const serverList = (v: unknown) =>
      Array.isArray(v)
        ? v
            .filter(isObject)
            .slice(0, 20)
            .map((s) => ({ url: str(s["url"], 1000), description: str(s["description"], 500) }))
            .filter((s): s is { url: string; description: string | undefined } => !!s.url)
        : [];
    const concrete = (list: { url: string }[]) => list.map((s) => (!/[{}]/.test(s.url) ? httpUrl(s.url, base) : undefined)).filter((u): u is string => !!u);
    const servers = serverList(doc["servers"]);
    // OpenAPI: when servers is absent or empty, the default is a single server at "/" (relative to the document).
    const defaultServer = servers.length === 0 && base ? httpUrl("/", base) : undefined;
    const serverUrls = defaultServer ? [defaultServer] : concrete(servers);
    if (defaultServer) findings.push({ severity: "info", code: "openapi.default-server", message: `no servers declared; the specification's default "/" resolves to ${defaultServer}` });
    const components = isObject(doc["components"]) ? doc["components"] : undefined;
    const securitySchemes = components && isObject(components["securitySchemes"]) ? resolve(components["securitySchemes"]) : undefined;
    const globalSecurity = Array.isArray(doc["security"]) ? doc["security"] : undefined;

    const capabilityObservations: AdapterObservation[] = [];
    const relationships: RelationshipInput[] = [];
    let count = 0;
    let total = 0;
    for (const [path, rawItem] of Object.entries(paths ?? {})) {
      if (!isObject(rawItem)) continue;
      const item = (rawItem["$ref"] ? resolve(rawItem) : rawItem) as Record<string, unknown>;
      const sharedParams = Array.isArray(item["parameters"]) ? item["parameters"] : [];
      // Path-item and operation servers replace the document's (OpenAPI 3.0 and 3.1).
      const pathServers = serverList(item["servers"]);
      for (const method of METHODS) {
        const op = item[method];
        if (!isObject(op)) continue;
        total++;
        if (count >= MAX_OPERATIONS) continue;
        count++;
        const operationId = str(op["operationId"], 200);
        const key = operationId ?? `${method.toUpperCase()} ${path}`;
        const capId: IdentifierInput = {
          scheme: docId.scheme === "openapi-document" ? "capability-ref" : "publisher-ref",
          value: docId.scheme === "openapi-document" ? `${context.url}#operation=${encodeURIComponent(key)}` : `${docId.value}#${key}`,
        };
        relationships.push({ kind: "exposes", target: { type: "capability", identifiers: [capId] } });
        const params = [...sharedParams, ...(Array.isArray(op["parameters"]) ? op["parameters"] : [])].map((p) => resolve(p)).filter(isObject);
        const requestBody = op["requestBody"] !== undefined ? (resolve(op["requestBody"]) as Record<string, unknown>) : undefined;
        const responses = isObject(op["responses"]) ? op["responses"] : {};
        const outputs: Record<string, unknown> = {};
        for (const [code, r] of Object.entries(responses).slice(0, 20)) {
          const resolved = resolve(r);
          if (isObject(resolved) && isObject(resolved["content"])) {
            outputs[code] = Object.fromEntries(
              Object.entries(resolved["content"]).slice(0, 5).map(([mt, c]) => [mt, isObject(c) ? c["schema"] : undefined]),
            );
          } else outputs[code] = isObject(resolved) ? { description: str(resolved["description"], 500) } : null;
        }
        const security = Array.isArray(op["security"]) ? op["security"] : globalSecurity;
        const opServers = serverList(op["servers"]);
        const opServerUrls = opServers.length ? concrete(opServers) : pathServers.length ? concrete(pathServers) : serverUrls;
        const serverSource = opServers.length ? "operation" : pathServers.length ? "path" : defaultServer ? "default" : "document";
        capabilityObservations.push({
          input: observation(
            context,
            openApiAdapter,
            "capability",
            [capId],
            statements({
              name: str(op["summary"], 300) ?? operationId ?? key,
              description: str(op["description"]) ?? str(op["summary"]),
              "capability.kind": "openapi-operation",
              "openapi.operationId": operationId,
              "http.method": method.toUpperCase(),
              "http.path": path,
              tags: strArray(op["tags"]),
              inputSchema: boundJson({
                parameters: params.map((p) => ({ name: p["name"], in: p["in"], required: p["required"] === true, schema: p["schema"] })),
                ...(requestBody && isObject(requestBody["content"])
                  ? {
                      body: {
                        required: requestBody["required"] === true,
                        content: Object.fromEntries(Object.entries(requestBody["content"]).slice(0, 5).map(([mt, c]) => [mt, isObject(c) ? c["schema"] : undefined])),
                      },
                    }
                  : {}),
              }),
              outputSchema: boundJson(outputs),
              securityRequirements: security ? boundJson(security) : undefined,
              // No security at either level is the document declaring none.
              "auth.required": requiresAuth(security) ?? false,
              deprecated: op["deprecated"] === true ? true : undefined,
              protocols: ["openapi", "http"],
              interfaces: opServerUrls.map((u) => ({ protocol: "http", url: u, method: method.toUpperCase(), path, serverSource })),
              native: {
                protocol: "openapi",
                protocolVersion: oas,
                kind: "operation",
                id: key,
                ...(operationId ? { operationId } : {}),
                method: method.toUpperCase(),
                path,
                ...(context.url ? { document: context.url } : {}),
                documentVersion: apiVersion,
              },
            }),
            { protocol: { name: "openapi", version: oas } },
          ),
        });
      }
    }
    if (total > MAX_OPERATIONS) {
      findings.push({ severity: "warning", code: "openapi.operations-truncated", message: `only the first ${MAX_OPERATIONS} of ${total} operations were ingested` });
    }
    if (total === 0) findings.push({ severity: "info", code: "openapi.no-operations", message: "the document declares no operations" });

    const externalDocs = isObject(doc["externalDocs"]) ? httpUrl(doc["externalDocs"]["url"], base) : undefined;
    if (externalDocs) relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: externalDocs }] } });

    const api = observation(
      context,
      openApiAdapter,
      "api",
      [docId],
      statements({
        name: title,
        description: info ? str(info["description"]) : undefined,
        version: apiVersion,
        protocols: ["openapi", "http"],
        "openapi.version": oas,
        servers: servers.length ? servers : undefined,
        interfaces: serverUrls.map((u) => ({ protocol: "http", url: u, ...(defaultServer ? { serverSource: "default" } : {}) })),
        securitySchemes: securitySchemes ? boundJson(securitySchemes) : undefined,
        securityRequirements: globalSecurity ? boundJson(globalSecurity) : undefined,
        "auth.required": requiresAuth(globalSecurity),
        contact: info && isObject(info["contact"]) ? boundJson(info["contact"]) : undefined,
        license: info && isObject(info["license"]) ? boundJson(info["license"]) : undefined,
        termsOfService: info ? httpUrl(info["termsOfService"], base) : undefined,
        documentationUrl: externalDocs,
        "openapi.operationCount": total,
        "openapi.operationsIngested": count,
        native: { protocol: "openapi", protocolVersion: oas, kind: "document", ...(context.url ? { document: context.url } : {}), documentVersion: apiVersion },
      }),
      { relationships, protocol: { name: "openapi", version: oas } },
    );
    return {
      status: "parsed",
      protocol: { name: "openapi", version: oas },
      observations: [{ input: api }, ...capabilityObservations],
      primary: { resourceType: "api", identifiers: [docId] },
      complete: total <= MAX_OPERATIONS,
      followUps: [],
      findings,
    };
  },
};
