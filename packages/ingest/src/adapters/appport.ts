import { discoverApplication, type PublicDiscoveryResult } from "@appport/client";
import { capabilityDigest, type AppPortManifest, type CapabilityVersionEntry } from "@appport/protocol";
import type { IdentifierInput, RelationshipInput, VerificationInput } from "@appport/search-core";
import type { Retriever, RetrievalNetwork, RetrievalResult } from "@appport/search-retrieval";
import type { AdapterObservation, AdapterOutput, DocumentContext } from "./types.js";
import { boundJson, observation, statements } from "./util.js";

/**
 * AppPort application discovery, reusing `discoverApplication` from @appport/client
 * (AppPort spec §16 / public description). Its fetches go through the Search retriever,
 * so SSRF, size and redirect rules apply; redirects are refused, as AppPort requires.
 *
 * An application that does not publish a public description is recorded only as
 * "an AppPort application exists here": its owner chose not to publish capabilities.
 */

export const APPPORT_ADAPTER = { id: "appport-discovery", version: "0.2.0" } as const;

export interface AppPortVerification {
  resourceType: "service" | "capability";
  identifiers: IdentifierInput[];
  record: Omit<VerificationInput, "resourceId">;
}

/** A fetch implementation backed by the retriever, recording every retrieval made. */
export function retrieverFetch(retriever: Retriever, network: RetrievalNetwork, log: RetrievalResult[]): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const r = await retriever.retrieve({ url, network, accept: ["application/json", "application/*+json"], limits: { maxRedirects: 0, maxBytes: 1024 * 1024, maxWireBytes: 1024 * 1024 } });
    log.push(r);
    if (r.ok) {
      return new Response(r.notModified ? null : Buffer.from(r.body), { status: r.status === 304 ? 200 : r.status, headers: r.headers.contentType ? { "content-type": r.headers.contentType } : {} });
    }
    if (r.category === "too-many-redirects" && r.status) return new Response(null, { status: r.status });
    if (r.status) return new Response(null, { status: r.status });
    if (r.category === "unsupported-content-type") return new Response("", { status: 200, headers: { "content-type": r.mediaType ?? "application/octet-stream" } });
    if (r.category === "too-large") return new Response("", { status: 200, headers: { "content-length": String(1024 * 1024 * 1024) } });
    throw new TypeError(`retrieval failed: ${r.category}`);
  }) as typeof globalThis.fetch;
}

export interface AppPortDiscovery {
  result: PublicDiscoveryResult;
  retrievals: RetrievalResult[];
  /**
   * The manifest bytes discoverApplication itself retrieved and checked, parsed. Present only
   * when the manifest was fetched. Used solely to read the schemas of capability versions whose
   * digest AppPort verified (see `verifiedDefinition`).
   */
  manifest?: unknown;
}

export async function discoverAppPort(origin: string, retriever: Retriever, network: RetrievalNetwork, timeoutMs = 15_000): Promise<AppPortDiscovery> {
  const retrievals: RetrievalResult[] = [];
  const result = await discoverApplication({ origin, fetch: retrieverFetch(retriever, network, retrievals), timeoutMs });
  const manifest = manifestFrom(result, retrievals);
  return { result, retrievals, ...(manifest !== undefined ? { manifest } : {}) };
}

/** The manifest document among the retrievals made by discoverApplication, if it was fetched. */
function manifestFrom(result: PublicDiscoveryResult, retrievals: RetrievalResult[]): unknown {
  if (!result.origin || !result.application) return undefined;
  const discovery = retrievals[0];
  if (!discovery?.ok) return undefined;
  try {
    const doc = JSON.parse(Buffer.from(discovery.body).toString("utf8")) as { manifest?: unknown };
    if (typeof doc.manifest !== "string") return undefined;
    const url = new URL(doc.manifest, result.origin).toString();
    const r = retrievals.find((x) => x.ok && (x.url === url || x.requestedUrl === url));
    return r?.ok ? JSON.parse(Buffer.from(r.body).toString("utf8")) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The manifest definition of a capability version, but only if AppPort verified its reference
 * and the digest recomputed over these exact bytes equals the one AppPort recomputed. Anything
 * else returns undefined, and no schema is recorded: a schema is never taken from bytes that
 * AppPort did not check.
 */
export function verifiedDefinition(manifest: unknown, cap: PublicDiscoveryResult["capabilities"][number]): CapabilityVersionEntry | undefined {
  if (cap.status !== "verified" || !cap.digest.recomputed || !manifest || typeof manifest !== "object") return undefined;
  const m = manifest as AppPortManifest;
  if (!Array.isArray(m.capabilities)) return undefined;
  let digest: string | undefined;
  try {
    digest = capabilityDigest(m, cap.name, cap.version);
  } catch {
    return undefined;
  }
  if (digest !== cap.digest.recomputed) return undefined;
  return m.capabilities.find((c) => c.name === cap.name)?.definitions?.find((d) => d.version === cap.version);
}

/** Default lifetime of an AppPort reference check: after it, the check reads "expired" until repeated. */
export const APPPORT_VERIFICATION_TTL_MS = 7 * 24 * 3600 * 1000;

export interface AppPortNormalizeOptions {
  manifest?: unknown;
  verificationTtlMs?: number;
}

/** Pure normalization of a discovery result. */
export function appportFromDiscovery(result: PublicDiscoveryResult, context: DocumentContext, options: AppPortNormalizeOptions = {}): AdapterOutput & { verifications: AppPortVerification[] } {
  const ttl = options.verificationTtlMs ?? APPPORT_VERIFICATION_TTL_MS;
  const expiresAt = new Date(Date.parse(context.observedAt) + ttl).toISOString();
  const origin = result.origin;
  if (!origin || result.state === "unavailable" || result.state === "malformed") {
    return {
      status: result.state === "malformed" ? "invalid" : "empty",
      protocol: { name: "appport", version: "1" },
      observations: [],
      followUps: [],
      findings: [{ severity: result.state === "malformed" ? "error" : "info", code: `appport.${result.state}`, message: `${result.reasons.join(", ") || result.state}${result.failedAt ? ` at ${result.failedAt}` : ""}` }],
      verifications: [],
    };
  }
  const serviceIds: IdentifierInput[] = [{ scheme: "appport-origin", value: origin }];
  const evidence = boundJson(result, 50_000);
  const protocol = { name: "appport", version: "1" };
  const verifications: AppPortVerification[] = [];

  if (result.state === "not-published") {
    return {
      status: "parsed",
      protocol,
      observations: [
        {
          input: observation(context, APPPORT_ADAPTER, "service", serviceIds, statements({ protocols: ["appport"], "appport.discoveryState": "not-published", "appport.discoveryReasons": result.reasons }), { protocol }),
        },
      ],
      primary: { resourceType: "service", identifiers: serviceIds },
      followUps: [],
      findings: [{ severity: "info", code: "appport.not-published", message: "the application publishes no public description; its capabilities are not indexed" }],
      verifications,
    };
  }

  const capabilityObs: AdapterObservation[] = [];
  const relationships: RelationshipInput[] = [];
  for (const cap of result.capabilities) {
    const ids: IdentifierInput[] = [{ scheme: "capability-ref", value: appportCapabilityRef(origin, cap.name, cap.version) }];
    relationships.push({ kind: "exposes", target: { type: "capability", identifiers: ids } });
    // Contract facts come from the authoritative manifest, and only for a verified reference.
    const def = verifiedDefinition(options.manifest, cap);
    capabilityObs.push({
      input: observation(
        context,
        APPPORT_ADAPTER,
        "capability",
        ids,
        statements({
          name: cap.name,
          // The publisher's words: untrusted text, recorded as their declaration.
          description: cap.purposeUntrusted,
          "capability.kind": "appport-capability",
          "appport.capability": { name: cap.name, version: cap.version },
          "appport.reference": cap.status,
          "appport.referenceReasons": cap.reasons.length ? cap.reasons : undefined,
          "appport.declared": cap.declared ? boundJson(cap.declared) : undefined,
          "auth.required": cap.declared ? (typeof cap.declared.authorization === "object" ? true : cap.declared.authorization === "public (declared)" ? false : undefined) : undefined,
          version: cap.version,
          inputSchema: def ? exactJson(def.inputSchema) : undefined,
          outputSchema: def ? exactJson(def.outputSchema) : undefined,
          "appport.schemaOmitted": def && (exactJson(def.inputSchema) === undefined || exactJson(def.outputSchema) === undefined) ? "a schema larger than 60000 characters is not recorded; read it from the live manifest" : undefined,
          "appport.kind": def?.kind,
          "appport.permissions": def ? [...(def.authorization ?? [])] : undefined,
          "appport.effect": def?.effect,
          "appport.idempotency": def?.idempotency,
          "appport.deprecated": def?.deprecated === true ? true : undefined,
          "appport.capabilityDigest": def ? cap.digest.recomputed : undefined,
          "appport.application.id": result.application?.id,
          protocols: ["appport"],
          interfaces: [{ protocol: "appport", url: origin }],
          native: {
            protocol: "appport",
            protocolVersion: "1",
            kind: "capability",
            id: cap.name,
            version: cap.version,
            document: `${origin}/.well-known/appport`,
            ...(result.application?.version ? { documentVersion: result.application.version } : {}),
            ...(def ? { contractDigest: cap.digest.recomputed } : {}),
          },
        }),
        { protocol },
      ),
    });
    verifications.push({
      resourceType: "capability",
      identifiers: ids,
      record: {
        dimension: "protocol",
        target: "appport/1:capability-reference",
        outcome: cap.status === "verified" ? "verified" : "failed",
        method: "appport.discoverApplication",
        verifier: { kind: "protocol-probe", id: "appport-search", adapter: APPPORT_ADAPTER.id, adapterVersion: APPPORT_ADAPTER.version },
        checkedAt: context.observedAt,
        ...(cap.status === "verified" ? { expiresAt } : {}),
        evidence: { kind: "appport.public-discovery.capability", data: boundJson({ name: cap.name, version: cap.version, status: cap.status, reasons: cap.reasons, digest: cap.digest }) },
      },
    });
  }
  verifications.unshift({
    resourceType: "service",
    identifiers: serviceIds,
    record: {
      dimension: "protocol",
      target: "appport/1",
      outcome: result.state === "reference-verified" ? "verified" : "failed",
      method: "appport.discoverApplication",
      verifier: { kind: "protocol-probe", id: "appport-search", adapter: APPPORT_ADAPTER.id, adapterVersion: APPPORT_ADAPTER.version },
      checkedAt: context.observedAt,
      ...(result.state === "reference-verified" ? { expiresAt } : {}),
      evidence: { kind: "appport.public-discovery", ...(result.contract ? { digest: result.contract.digest } : {}), data: evidence },
    },
  });

  // The application's own description and documentation, from the manifest AppPort checked.
  const m = options.manifest as AppPortManifest | undefined;
  const app = m && result.contract && m.application?.id === result.application?.id ? m.application : undefined;
  const docUrl = app?.documentation && /^https?:\/\//i.test(app.documentation) ? app.documentation : undefined;
  if (docUrl) relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: docUrl }] } });
  const service = observation(
    context,
    APPPORT_ADAPTER,
    "service",
    serviceIds,
    statements({
      name: result.application?.name,
      version: result.application?.version,
      description: typeof app?.description === "string" ? app.description : undefined,
      documentation: docUrl,
      "appport.application.id": result.application?.id,
      "appport.contractDigest": result.contract?.digest,
      "appport.discoveryState": result.state,
      "appport.discoveryReasons": result.reasons.length ? result.reasons : undefined,
      "appport.unpublishedCapabilityCount": result.notPublishedCount,
      protocols: ["appport"],
      interfaces: [{ protocol: "appport", url: origin }],
      // AppPort states this itself; recorded so no consumer reads more into discovery.
      "appport.established": result.established,
      native: { protocol: "appport", protocolVersion: "1", kind: "application", ...(result.application?.id ? { id: result.application.id } : {}), document: `${origin}/.well-known/appport`, ...(result.application?.version ? { documentVersion: result.application.version } : {}) },
    }),
    { relationships, protocol },
  );
  return {
    status: "parsed",
    protocol,
    observations: [{ input: service }, ...capabilityObs],
    primary: { resourceType: "service", identifiers: serviceIds },
    followUps: [],
    findings: result.state === "unresolved" ? [{ severity: "warning", code: "appport.unresolved", message: result.reasons.join(", ") }] : [],
    verifications,
  };
}

/** The capability reference Search records for an AppPort capability version. */
export function appportCapabilityRef(origin: string, name: string, version: number): string {
  return `${origin}/.well-known/appport#capability=${encodeURIComponent(`${name}@${version}`)}`;
}

/** A contract schema is recorded exactly or not at all: a pruned schema would misstate the contract. */
function exactJson(value: unknown, maxChars = 60_000): unknown {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  return text !== undefined && text.length <= maxChars ? JSON.parse(text) : undefined;
}
