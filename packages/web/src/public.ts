import { createHash } from "node:crypto";
import type { ProviderDescriptor, ProviderPage } from "./contract.js";
import type { RankedWebResult } from "./rank.js";

/**
 * The public shape of a web result: the same evidence layers as an index result, filled
 * in honestly. A provider result has been indexed by nobody here, retrieved by nobody here,
 * observed by nobody here, claimed by no registered publisher and verified by nobody: the
 * only thing known is that a named search provider returned it, at a time, at a rank.
 *
 * Only normalized fields appear. The provider's original fields stay inside the process.
 */
export interface PublicWebResult {
  source: "web";
  /** Stable for a URL; not a resource id (search.get does not accept it). */
  id: string;
  type: "webpage";
  url: string;
  displayUrl?: string;
  title?: string;
  description?: string;
  domain: string;
  /** Exactly as the provider stated it; `iso` only when the stated value was a date. */
  published?: { value: string; iso?: string };
  language?: string;
  provider: {
    id: string;
    name: string;
    rank: number;
    /** Present only when the provider supplied a score. Its scale is the provider's own. */
    score?: { value: number; semantics: string };
    requestId?: string;
    retrievedAt: string;
  };
  labels: string[];
  evidence: {
    indexed: null;
    retrieved: { methods: [] };
    observed: { availability: "unknown" };
    publisherClaimed: false;
    verified: [];
    sourceKinds: ["search-provider"];
    contentRetrieved: false;
    browserRendered: false;
  };
  retention: { storage: "transient"; cacheSeconds: number; sharedAcrossCustomers: boolean; attribution?: string };
  duplicates?: { removedRanks: number[] };
  possibleDuplicateOf?: string;
  matchedTerms: string[];
}

export function webResultId(url: string): string {
  return `web_${createHash("sha256").update(url).digest("hex").slice(0, 24)}`;
}

export function toPublicWebResult(r: RankedWebResult, descriptor: ProviderDescriptor, page: Pick<ProviderPage, "requestId" | "retrievedAt">): PublicWebResult {
  const x = r.result;
  const t = descriptor.retention;
  return {
    source: "web",
    id: webResultId(x.url),
    type: "webpage",
    url: x.url,
    ...(x.displayUrl ? { displayUrl: x.displayUrl } : {}),
    ...(x.title ? { title: x.title } : {}),
    ...(x.snippet ? { description: x.snippet } : {}),
    domain: x.domain,
    ...(x.published ? { published: { ...x.published } } : {}),
    ...(x.language ? { language: x.language } : {}),
    provider: {
      id: descriptor.id,
      name: descriptor.name,
      rank: r.providerRank,
      ...(x.score !== undefined && descriptor.scoreSemantics ? { score: { value: x.score, semantics: descriptor.scoreSemantics } } : {}),
      ...(page.requestId ? { requestId: page.requestId } : {}),
      retrievedAt: page.retrievedAt,
    },
    labels: ["provider-result", "unverified"],
    evidence: {
      indexed: null,
      retrieved: { methods: [] },
      observed: { availability: "unknown" },
      publisherClaimed: false,
      verified: [],
      sourceKinds: ["search-provider"],
      contentRetrieved: false,
      browserRendered: false,
    },
    retention: { storage: "transient", cacheSeconds: t.cacheSeconds, sharedAcrossCustomers: t.shareAcrossCustomers, ...(t.attribution ? { attribution: t.attribution } : {}) },
    ...(r.duplicateRanks.length ? { duplicates: { removedRanks: [...r.duplicateRanks] } } : {}),
    ...(r.possibleDuplicateOf ? { possibleDuplicateOf: r.possibleDuplicateOf } : {}),
    matchedTerms: r.match.matchedTerms,
  };
}
