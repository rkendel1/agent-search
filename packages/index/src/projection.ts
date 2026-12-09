import { createHash } from "node:crypto";
import type { ResourceLedger, ResourceView, Viewer } from "@appport/search-core";
import { visibilityOfScope } from "@appport/search-core";
import { termFrequencies } from "./text.js";

/** Bump when the projection or the analyzer changes: the index must then be rebuilt. */
export const INDEX_FORMAT = 1;

/** Identifier schemes in the order that best gives a resource's primary URL. */
const URL_SCHEMES = ["a2a-agent-card", "openapi-document", "appport-origin", "mcp-endpoint", "api-endpoint", "url", "capability-ref"];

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
  availability: string;
  publisherClaimed: boolean;
  lastObservedAt?: string;
  terms: Record<string, number>;
  length: number;
  /** Digest of everything above: unchanged digest, no write. */
  hash: string;
}

const str = (v: unknown, max = 2000): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const strs = (v: unknown, max = 50): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max) : []);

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
  const providers = await related(view.relationships.incoming.filter((r) => r.kind === "implements" || r.kind === "exposes").map((r) => r.from));

  const claims = Object.values(view.claims).flat();
  const sourceKinds = [...new Set(claims.map((c) => c.source.kind))].sort();
  const retrievalMethods = [...new Set(claims.map((c) => methodOf(c.source)))].sort();

  const { terms, length } = termFrequencies([
    { text: title, weight: 3 },
    { text: tags.join(" "), weight: 2 },
    { text: capabilities.map((c) => c.title).join(" "), weight: 1.5 },
    { text: providers.map((p) => p.title).join(" "), weight: 1 },
    { text: description ?? "", weight: 1 },
    { text: protocols.join(" "), weight: 1 },
    { text: view.resource.type.replace("_", " "), weight: 0.5 },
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
    availability: view.evidence.availability,
    publisherClaimed: view.evidence.declaredBy.some((k) => k.startsWith("publisher:")),
    ...(view.lastObservedAt ? { lastObservedAt: view.lastObservedAt } : {}),
    terms,
    length,
  };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 32);
  return { ...body, hash };
}
