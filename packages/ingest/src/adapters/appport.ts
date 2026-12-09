import { discoverApplication, type PublicDiscoveryResult } from "@appport/client";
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

export const APPPORT_ADAPTER = { id: "appport-discovery", version: "0.1.0" } as const;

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
}

export async function discoverAppPort(origin: string, retriever: Retriever, network: RetrievalNetwork, timeoutMs = 15_000): Promise<AppPortDiscovery> {
  const retrievals: RetrievalResult[] = [];
  const result = await discoverApplication({ origin, fetch: retrieverFetch(retriever, network, retrievals), timeoutMs });
  return { result, retrievals };
}

/** Pure normalization of a discovery result. */
export function appportFromDiscovery(result: PublicDiscoveryResult, context: DocumentContext): AdapterOutput & { verifications: AppPortVerification[] } {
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
    const ids: IdentifierInput[] = [{ scheme: "capability-ref", value: `${origin}/.well-known/appport#capability=${encodeURIComponent(`${cap.name}@${cap.version}`)}` }];
    relationships.push({ kind: "exposes", target: { type: "capability", identifiers: ids } });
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
          protocols: ["appport"],
          interfaces: [{ protocol: "appport", url: origin }],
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
      evidence: { kind: "appport.public-discovery", ...(result.contract ? { digest: result.contract.digest } : {}), data: evidence },
    },
  });

  const service = observation(
    context,
    APPPORT_ADAPTER,
    "service",
    serviceIds,
    statements({
      name: result.application?.name,
      version: result.application?.version,
      "appport.application.id": result.application?.id,
      "appport.contractDigest": result.contract?.digest,
      "appport.discoveryState": result.state,
      "appport.discoveryReasons": result.reasons.length ? result.reasons : undefined,
      "appport.unpublishedCapabilityCount": result.notPublishedCount,
      protocols: ["appport"],
      interfaces: [{ protocol: "appport", url: origin }],
      // AppPort states this itself; recorded so no consumer reads more into discovery.
      "appport.established": result.established,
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
