import { createHash } from "node:crypto";
import type { ResourceLedger, ResourceView, Viewer } from "@appport/search-core";
import { LABELLED_DIMENSIONS, VERIFICATION_LABELS, visibilityOfScope } from "@appport/search-core";
import { termFrequencies } from "./text.js";

/** Bump when the projection or the analyzer changes: the index must then be rebuilt. */
export const INDEX_FORMAT = 3;

/** Identifier schemes in the order that best gives a resource's primary URL. */
const URL_SCHEMES = ["a2a-agent-card", "openapi-document", "appport-origin", "mcp-endpoint", "api-endpoint", "url", "capability-ref"];

/** One top-level input field, exactly as the input schema states it. Absent facts stay absent. */
export interface SchemaField {
  name: string;
  required: boolean;
  /** "body", "query", "path"... for HTTP operations; absent for JSON-Schema inputs. */
  in?: string;
  type?: string;
  description?: string;
}

/**
 * A resource's identity in its own protocol: which protocol and version define it, its id there,
 * and the document that states it. A projection of the `native` statement the adapter recorded;
 * the native contract itself stays in the ledger, unchanged.
 */
export interface NativeIdentity {
  protocol: string;
  protocolVersion?: string;
  /** a2a: skill or agent-card. mcp: tool or server. openapi: operation or document. appport: capability or application. */
  kind?: string;
  /** The id in the protocol: A2A skill id, MCP tool name, OpenAPI operationId (or "METHOD path"), AppPort capability name. */
  id?: string;
  /** AppPort capability version. */
  version?: string | number;
  method?: string;
  path?: string;
  /** The document that states it: Agent Card URL, MCP endpoint (tools/list), OpenAPI document URL, AppPort well-known URL. */
  document?: string;
  /** The version the document itself states (card version, info.version, application version). */
  documentVersion?: string;
  /** Present only where AppPort verified it. */
  contractDigest?: string;
}

const NATIVE_KEYS = ["protocol", "protocolVersion", "kind", "id", "method", "path", "document", "documentVersion", "contractDigest"] as const;

/** The native identity a resource states, or, for records made before it was stated, what its claims imply. */
export function nativeIdentity(d: Record<string, unknown>): NativeIdentity | undefined {
  const n = d["native"];
  if (isObj(n) && typeof n["protocol"] === "string") {
    const out: Record<string, unknown> = {};
    for (const k of NATIVE_KEYS) if (typeof n[k] === "string") out[k] = (n[k] as string).slice(0, 2000);
    if (typeof n["version"] === "number" || typeof n["version"] === "string") out["version"] = n["version"];
    return out as unknown as NativeIdentity;
  }
  const kind = str(d["capability.kind"], 100);
  const appport = isObj(d["appport.capability"]) ? d["appport.capability"] : undefined;
  if (kind === "appport-capability" && appport) return { protocol: "appport", protocolVersion: "1", kind: "capability", ...(str(appport["name"]) ? { id: str(appport["name"])! } : {}), ...(typeof appport["version"] === "number" ? { version: appport["version"] } : {}) };
  if (kind === "mcp-tool" && str(d["mcp.tool"])) return { protocol: "mcp", kind: "tool", id: str(d["mcp.tool"])! };
  if (kind === "a2a-skill" && str(d["a2a.skill.id"])) return { protocol: "a2a", kind: "skill", id: str(d["a2a.skill.id"])! };
  if (kind === "openapi-operation") return { protocol: "openapi", kind: "operation", ...(str(d["openapi.operationId"]) ? { id: str(d["openapi.operationId"])! } : {}), ...(str(d["http.method"]) ? { method: str(d["http.method"])! } : {}), ...(str(d["http.path"]) ? { path: str(d["http.path"])! } : {}) };
  return undefined;
}

/**
 * What a capability needs and offers, projected from its claims. Only stated facts:
 * `authRequired` is absent when no source said, which is not "public".
 */
export interface CapabilityFacet {
  kind?: string;
  /** The protocol-level name: AppPort capability, MCP tool, OpenAPI operationId, A2A skill id. */
  name?: string;
  version?: string | number;
  inputs: SchemaField[];
  /** Top-level fields of the output: the JSON Schema's, or for OpenAPI the first 2xx JSON response's (array items' for a list). */
  outputs: SchemaField[];
  hasInputSchema: boolean;
  hasOutputSchema: boolean;
  authRequired?: boolean;
  permissions?: string[];
  effect?: string;
  /** Media types accepted and returned, where the source states them. */
  accepts: string[];
  returns: string[];
}

/**
 * What the index holds about one resource. It is a projection of the ledger's
 * description, and it is never read back into the ledger.
 */
export interface IndexDoc {
  resourceId: string;
  scopeKey: string;
  type: string;
  status: string;
  network: string;
  title: string;
  description?: string;
  url?: string;
  identifiers: { scheme: string; value: string }[];
  protocols: string[];
  tags: string[];
  /** Capabilities this resource implements or exposes (visible, same scope). */
  capabilities: { id: string; title: string }[];
  /** Resources that implement or expose this one (for capabilities). */
  providers: { id: string; type: string; title: string }[];
  /** Kinds of sources that made claims: crawler, directory, publisher, protocol-probe… */
  sourceKinds: string[];
  /** How the claims were obtained: http retrieval, browser rendering, publisher submission. */
  retrievalMethods: ("http" | "browser" | "submitted")[];
  labels: string[];
  /**
   * When each verified label lapses (ISO), or null when no check behind it expires. Readers
   * drop a label whose time has passed, so expiry does not wait for the next projection.
   */
  labelExpiry: Record<string, string | null>;
  capability?: CapabilityFacet;
  native?: NativeIdentity;
  availability: string;
  publisherClaimed: boolean;
  /**
   * Present when the resource was imported from a federation peer: where it came from, as that
   * peer's own statements. Not a ranking signal and not evidence.
   */
  federation?: FederationOrigin;
  lastObservedAt?: string;
  terms: Record<string, number>;
  length: number;
  /** Digest of everything above: unchanged digest, no write. */
  hash: string;
}

export interface FederationOrigin {
  peerId: string;
  peerName?: string;
  networkId: string;
  networkName?: string;
  remoteResourceId?: string;
  remotePublicationId?: string;
  remoteLifecycle?: string;
  publisher?: { id: string; name?: string; ownership?: string };
  receivedAt?: string;
  /** Slice 10: the key whose signature this installation verified, and when it received that record. Absent: received unsigned (version 1). */
  signingKid?: string;
  signingFingerprint?: string;
  signedReceivedAt?: string;
  protocolVersion?: number;
}

/** The federation origin of a resource, from the import's provenance statements. */
export function federationOrigin(d: Record<string, unknown>): FederationOrigin | undefined {
  const p = d["federation.provenance"];
  if (!isObj(p) || typeof p["peerId"] !== "string" || typeof p["networkId"] !== "string") return undefined;
  const pub = d["federation.publisher"];
  const s = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : undefined);
  const o: FederationOrigin = { peerId: p["peerId"], networkId: p["networkId"] };
  if (s(p["peerName"])) o.peerName = s(p["peerName"])!;
  if (s(p["networkName"])) o.networkName = s(p["networkName"])!;
  if (s(p["remoteResourceId"])) o.remoteResourceId = s(p["remoteResourceId"])!;
  if (s(p["remotePublicationId"])) o.remotePublicationId = s(p["remotePublicationId"])!;
  if (s(p["lifecycle"])) o.remoteLifecycle = s(p["lifecycle"])!;
  if (s(p["receivedAt"])) o.receivedAt = s(p["receivedAt"])!;
  const sig = p["signature"];
  if (isObj(sig)) {
    if (s(sig["kid"], 100)) o.signingKid = s(sig["kid"], 100)!;
    if (s(sig["fingerprint"], 100)) o.signingFingerprint = s(sig["fingerprint"], 100)!;
    if (s(sig["receivedAt"], 40)) o.signedReceivedAt = s(sig["receivedAt"], 40)!;
    if (typeof sig["protocolVersion"] === "number") o.protocolVersion = sig["protocolVersion"];
  }
  if (isObj(pub) && typeof pub["id"] === "string") o.publisher = { id: pub["id"].slice(0, 200), ...(s(pub["name"]) ? { name: s(pub["name"])! } : {}), ...(isObj(pub["ownership"]) && s(pub["ownership"]["status"]) ? { ownership: s(pub["ownership"]["status"])! } : {}) };
  return o;
}

const str = (v: unknown, max = 2000): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const strs = (v: unknown, max = 50): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max) : []);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Top-level fields of a JSON Schema object, or of the HTTP operation input shape the OpenAPI adapter records. */
export function schemaFields(schema: unknown): SchemaField[] {
  if (!isObj(schema)) return [];
  const fromObject = (o: Record<string, unknown>, where?: string): SchemaField[] => {
    if (!isObj(o["properties"])) return [];
    const required = new Set(Array.isArray(o["required"]) ? o["required"].filter((x): x is string => typeof x === "string") : []);
    return Object.entries(o["properties"]).slice(0, 100).map(([name, p]) => ({
      name: name.slice(0, 200),
      required: required.has(name),
      ...(where ? { in: where } : {}),
      ...(isObj(p) && typeof p["type"] === "string" ? { type: p["type"] } : {}),
      ...(isObj(p) && typeof p["description"] === "string" ? { description: p["description"].slice(0, 500) } : {}),
    }));
  };
  if (Array.isArray(schema["parameters"]) || isObj(schema["body"])) {
    const params = (Array.isArray(schema["parameters"]) ? schema["parameters"] : []).filter(isObj).slice(0, 100).flatMap((p) =>
      typeof p["name"] === "string"
        ? [{ name: p["name"].slice(0, 200), required: p["required"] === true, ...(typeof p["in"] === "string" ? { in: p["in"] } : {}), ...(isObj(p["schema"]) && typeof p["schema"]["type"] === "string" ? { type: p["schema"]["type"] } : {}) }]
        : [],
    );
    const body = isObj(schema["body"]) && isObj(schema["body"]["content"]) ? Object.values(schema["body"]["content"]).find(isObj) : undefined;
    return [...params, ...(body ? fromObject(body, "body") : [])];
  }
  return fromObject(schema);
}

function mediaTypes(d: Record<string, unknown>): { accepts: string[]; returns: string[] } {
  const accepts = new Set(strs(d["inputModes"]));
  const returns = new Set(strs(d["outputModes"]));
  const input = d["inputSchema"];
  if (isObj(input) && isObj(input["body"]) && isObj(input["body"]["content"])) for (const k of Object.keys(input["body"]["content"])) accepts.add(k);
  const output = d["outputSchema"];
  if (d["capability.kind"] === "openapi-operation" && isObj(output)) for (const r of Object.values(output)) if (isObj(r)) for (const k of Object.keys(r)) if (k.includes("/")) returns.add(k);
  return { accepts: [...accepts].slice(0, 20), returns: [...returns].slice(0, 20) };
}

/** The fields of an output schema as stated. An array's items are a list of those fields. */
export function outputFields(d: Record<string, unknown>): SchemaField[] {
  let schema: unknown = d["outputSchema"];
  if (d["capability.kind"] === "openapi-operation" && isObj(schema)) {
    const ok = Object.keys(schema).filter((c) => /^2\d\d$/.test(c)).sort()[0];
    const content = ok && isObj(schema[ok]) ? (schema[ok] as Record<string, unknown>) : undefined;
    const json = content ? Object.keys(content).find((m) => m === "application/json" || m.endsWith("+json")) : undefined;
    schema = json ? content![json] : undefined;
  }
  if (isObj(schema) && schema["type"] === "array" && isObj(schema["items"])) schema = schema["items"];
  // allOf of objects (OpenAPI composition) contributes every member's fields.
  if (isObj(schema) && Array.isArray(schema["allOf"])) {
    const seen = new Set<string>();
    return schema["allOf"].flatMap((m) => schemaFields(m)).filter((f) => !seen.has(f.name) && seen.add(f.name));
  }
  return schemaFields(schema);
}

export function capabilityFacet(d: Record<string, unknown>): CapabilityFacet {
  const appport = isObj(d["appport.capability"]) ? d["appport.capability"] : undefined;
  const name = str(appport?.["name"], 200) ?? str(d["mcp.tool"], 200) ?? str(d["openapi.operationId"], 200) ?? str(d["a2a.skill.id"], 200);
  const version = typeof d["version"] === "number" || typeof d["version"] === "string" ? d["version"] : undefined;
  const permissions = strs(d["appport.permissions"]);
  return {
    ...(str(d["capability.kind"], 100) ? { kind: str(d["capability.kind"], 100)! } : {}),
    ...(name ? { name } : {}),
    ...(version !== undefined ? { version } : {}),
    inputs: schemaFields(d["inputSchema"]),
    outputs: d["capability.kind"] === "openapi-operation" || isObj(d["outputSchema"]) ? outputFields(d) : [],
    hasInputSchema: isObj(d["inputSchema"]),
    hasOutputSchema: isObj(d["outputSchema"]),
    ...(typeof d["auth.required"] === "boolean" ? { authRequired: d["auth.required"] } : {}),
    ...(Array.isArray(d["appport.permissions"]) ? { permissions } : {}),
    ...(str(d["appport.effect"], 50) ? { effect: str(d["appport.effect"], 50)! } : {}),
    ...mediaTypes(d),
  };
}

export function viewerForScope(scopeKey: string): Viewer {
  return { scopes: [visibilityOfScope(scopeKey)] };
}

function methodOf(source: { kind: string; adapter: string }): "http" | "browser" | "submitted" {
  if (source.kind === "publisher") return "submitted";
  if (source.adapter.startsWith("browser")) return "browser";
  return "http";
}

/** Build the index document of a resource, or null if it must not be indexed. */
export async function projectResource(ledger: ResourceLedger, resourceId: string): Promise<IndexDoc | null> {
  const scopeKey = await ledger.scopeOf(resourceId);
  if (!scopeKey) return null;
  const viewer = viewerForScope(scopeKey);
  let view: ResourceView;
  try {
    view = await ledger.describe(resourceId, viewer);
  } catch {
    return null;
  }
  // A merged id resolves to its winner, which has its own document. Suspended resources are withheld.
  if (view.resolvedFrom || view.resource.id !== resourceId) return null;
  if (view.resource.status === "suspended" || view.resource.status === "merged") return null;

  const d = view.display;
  const identifiers = view.identifiers.filter((i) => i.scheme !== "name" && i.scheme !== "hostname").slice(0, 20);
  const url = URL_SCHEMES.map((s) => identifiers.find((i) => i.scheme === s)?.value).find(Boolean);
  const title = str(d["name"], 300) ?? str(d["title"], 300) ?? url ?? identifiers[0]?.value ?? resourceId;
  const description = str(d["description"]) ?? str(d["summary"]);
  const protocols = [...new Set([...strs(d["protocols"]), ...(str(d["protocol"]) ? [str(d["protocol"])!] : [])])];
  const tags = [...new Set([...strs(d["tags"]), ...strs(d["keywords"])])];

  const related = async (ids: string[]) => {
    const out: { id: string; type: string; title: string }[] = [];
    for (const id of [...new Set(ids)].slice(0, 50)) {
      try {
        const v = await ledger.describe(id, viewer);
        if (v.resource.status === "suspended") continue;
        out.push({ id: v.resource.id, type: v.resource.type, title: str(v.display["name"], 300) ?? str(v.display["title"], 300) ?? v.identifiers[0]?.value ?? id });
      } catch {
        // Not visible in this scope, or gone: not part of the document.
      }
    }
    return out;
  };
  const capabilities = (await related(view.relationships.outgoing.filter((r) => r.kind === "implements" || r.kind === "exposes").map((r) => r.to))).map(({ id, title }) => ({ id, title }));
  // Who provides a capability: whoever exposes or implements it, and what it is available through.
  const providers = await related([
    ...view.relationships.incoming.filter((r) => r.kind === "implements" || r.kind === "exposes").map((r) => r.from),
    ...view.relationships.outgoing.filter((r) => r.kind === "available_through").map((r) => r.to),
  ]);

  const claims = Object.values(view.claims).flat();
  const sourceKinds = [...new Set(claims.map((c) => c.source.kind))].sort();
  const retrievalMethods = [...new Set(claims.map((c) => methodOf(c.source)))].sort();

  const capability = view.resource.type === "capability" ? capabilityFacet(d) : undefined;
  const native = nativeIdentity(d);
  const labelExpiry: Record<string, string | null> = {};
  for (const dim of LABELLED_DIMENSIONS) {
    const verified = Object.values(view.evidence.dimensions[dim].targets).filter((t) => t.state === "verified");
    if (!verified.length) continue;
    labelExpiry[VERIFICATION_LABELS[dim]] = verified.some((t) => !t.expiresAt) ? null : verified.map((t) => t.expiresAt!).sort().at(-1)!;
  }
  const { terms, length } = termFrequencies([
    { text: title, weight: 3 },
    { text: tags.join(" "), weight: 2 },
    { text: capabilities.map((c) => c.title).join(" "), weight: 1.5 },
    { text: providers.map((p) => p.title).join(" "), weight: 1 },
    { text: description ?? "", weight: 1 },
    { text: protocols.join(" "), weight: 1 },
    { text: view.resource.type.replace("_", " "), weight: 0.5 },
    // What a capability takes and returns: field names, their descriptions, media types.
    { text: capability ? capability.inputs.map((f) => `${f.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ")} ${f.description ?? ""}`).join(" ") : "", weight: 0.75 },
    { text: capability ? [...capability.accepts, ...capability.returns].join(" ") : "", weight: 1 },
    { text: capability?.name ? capability.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]/g, " ") : "", weight: 2 },
    { text: capability ? capability.outputs.map((f) => `${f.name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ")} ${f.description ?? ""}`).join(" ") : "", weight: 0.5 },
  ]);

  const body: Omit<IndexDoc, "hash"> = {
    resourceId,
    scopeKey,
    type: view.resource.type,
    status: view.resource.status,
    network: view.resource.network,
    title,
    ...(description ? { description: description.slice(0, 1000) } : {}),
    ...(url ? { url } : {}),
    identifiers,
    protocols,
    tags,
    capabilities,
    providers,
    sourceKinds,
    retrievalMethods,
    labels: view.evidence.labels,
    labelExpiry,
    ...(capability ? { capability } : {}),
    ...(native ? { native } : {}),
    availability: view.evidence.availability,
    publisherClaimed: view.evidence.declaredBy.some((k) => k.startsWith("publisher:")),
    ...(federationOrigin(d) ? { federation: federationOrigin(d)! } : {}),
    ...(view.lastObservedAt ? { lastObservedAt: view.lastObservedAt } : {}),
    terms,
    length,
  };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32);
  return { ...body, hash };
}
