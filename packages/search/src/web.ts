import { createHash } from "node:crypto";
import { AppPortError } from "@appport/protocol";
import { SearchError, type QueryResponse, type SearchApi, type SearchResult } from "@appport/search-index";
import { mergeSources, rankWeb, termMatch, terms, toPublicWebResult, type GatewayOutcome, type ProviderGateway, type PublicWebResult, type WebQuery } from "@appport/search-web";
import type { Grant } from "./authority.js";
import type { UsageRecorder } from "./limits.js";

/**
 * search.query across sources.
 *
 * `sources` names where results come from: "index" (what this instance has recorded, with
 * evidence) and "web" (a general web search provider, transient). Without `sources` a
 * request means what it always meant, the index, unless every requested type is
 * "webpage", which only the web source has. The response says which sources were used and
 * how each fared; nothing is mixed silently.
 *
 * - Index-only requests are answered exactly as before (results gain `source: "index"`).
 * - Web results keep the provider's order with recorded adjustments (rankWeb). There is no
 *   total: providers return a window, not a count.
 * - Combined pages are a stable merge of one index page and one web page (mergeSources).
 *   The cursor carries each source's own position; pages are not a global ordering.
 * - A failed source is reported in `sources.<name>` and the others still answer. If every
 *   requested source fails, the request fails.
 * - Provider output is never written to the ledger, the index or usage records: usage
 *   records hold counts, durations, categories and estimated cost only.
 */

export type SourceName = "index" | "web";
export const WEB_TYPE = "webpage";
const CURSOR_PREFIX = "wc1.";

export interface WebOptions {
  country?: string;
  language?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  freshness?: "day" | "week" | "month" | "year";
  safeSearch?: "off" | "moderate" | "strict";
}

export interface QueryInput {
  q?: string;
  types?: string[];
  filters?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
  sources?: SourceName[];
  web?: WebOptions;
}

export type IndexResult = SearchResult & { source: "index" };

export interface SourceReport {
  status: "ok" | "failed" | "skipped" | "exhausted";
  returned: number;
  /** Index only: the exact number of matching resources this key may see. */
  total?: number;
  /** Web only: a total is never reported, because providers return a window. */
  totalAvailable?: "unknown";
  /** Web only: provider identity and response facts. */
  provider?: { id: string; name: string; requestId?: string; retrievedAt?: string; cached: boolean; attempts: number; moreAvailable?: boolean };
  offset?: number;
  warnings?: string[];
  duplicatesRemoved?: number;
  error?: { category: string; message: string; retryable: boolean; retryAfterMs?: number };
  note?: string;
}

interface CursorState {
  h: string;
  i?: string | null;
  w?: number | null;
}

export interface QueryDeps {
  api: SearchApi;
  web: ProviderGateway | undefined;
  webUnavailableReason: string | undefined;
  usage: UsageRecorder;
  webQueriesPerHour: number;
  /** Throws when the key may not use the web source. */
  authorizeWeb: () => Promise<void>;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

export function resolveSources(input: QueryInput): { sources: SourceName[]; defaulted: boolean } {
  if (input.sources?.length) {
    const s = [...new Set(input.sources)];
    for (const x of s) if (x !== "index" && x !== "web") throw new SearchError("INVALID_ARGUMENT", `unknown source "${String(x)}"`, { allowed: ["index", "web"] });
    return { sources: (["index", "web"] as const).filter((x) => s.includes(x)), defaulted: false };
  }
  const onlyWeb = !!input.types?.length && input.types.every((t) => t === WEB_TYPE);
  return { sources: onlyWeb ? ["web"] : ["index"], defaulted: true };
}

function queryHash(input: QueryInput, sources: SourceName[], limit: number): string {
  return createHash("sha256")
    .update(JSON.stringify([input.q ?? "", [...(input.types ?? [])].sort(), input.filters ?? null, input.web ?? null, sources, limit]))
    .digest("base64url")
    .slice(0, 16);
}

function encodeCursor(c: CursorState): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(raw: string, hash: string): CursorState {
  if (!raw.startsWith(CURSOR_PREFIX)) throw new SearchError("INVALID_ARGUMENT", "this cursor is not from a web or combined search");
  let c: CursorState;
  try {
    c = JSON.parse(Buffer.from(raw.slice(CURSOR_PREFIX.length), "base64url").toString("utf8")) as CursorState;
  } catch {
    throw new SearchError("INVALID_ARGUMENT", "malformed cursor");
  }
  if (!c || c.h !== hash) throw new SearchError("INVALID_ARGUMENT", "this cursor belongs to a different query; repeat the original query, sources and limit with it");
  return c;
}

/** Index results gain `source: "index"`; nothing else changes. */
export function markIndex(r: QueryResponse): QueryResponse & { results: IndexResult[] } {
  return { ...r, results: r.results.map((x) => ({ ...x, source: "index" as const })) };
}

export async function runQuery(deps: QueryDeps, grant: Grant, input: QueryInput, signal?: AbortSignal): Promise<{ output: unknown; units: Record<string, number> }> {
  const { sources, defaulted } = resolveSources(input);
  const wantsWeb = sources.includes("web");
  const limit = input.limit ?? 10;
  const indexTypes = input.types?.filter((t) => t !== WEB_TYPE);
  if (wantsWeb && input.types?.length && !input.types.includes(WEB_TYPE)) {
    throw new SearchError("INVALID_ARGUMENT", `the web source returns only type "${WEB_TYPE}"; add it to types, or search sources ["index"]`);
  }
  if (!wantsWeb && input.types?.includes(WEB_TYPE) && !indexTypes?.length) {
    throw new SearchError("INVALID_ARGUMENT", `the index holds no "${WEB_TYPE}" results; search sources ["web"]`);
  }
  if (input.web && !wantsWeb) throw new SearchError("INVALID_ARGUMENT", "web options need the web source");

  // Index only: the original contract, untouched.
  if (!wantsWeb) {
    const r = markIndex(await deps.api.query(grant.scopes, { ...input, ...(indexTypes ? { types: indexTypes } : {}) } as never));
    return { output: r, units: { results: r.results.length } };
  }

  if (!input.q?.trim()) throw new SearchError("INVALID_ARGUMENT", "a web search needs a query (q)");
  if (terms(input.q).length === 0 && input.q.trim().length < 2) throw new SearchError("INVALID_ARGUMENT", "the query is too short for a web search");
  const hash = queryHash(input, sources, limit);
  const state: CursorState = input.cursor ? decodeCursor(input.cursor, hash) : { h: hash, ...(sources.includes("index") ? { i: undefined } : {}), w: 0 };
  const reports: Partial<Record<SourceName, SourceReport>> = {};
  const units: Record<string, number> = {};

  // Index part.
  let indexPage: (QueryResponse & { results: IndexResult[] }) | undefined;
  if (sources.includes("index")) {
    if (input.types?.length && !indexTypes?.length) reports.index = { status: "skipped", returned: 0, note: `the requested types are web-only` };
    else if (state.i === null) reports.index = { status: "exhausted", returned: 0 };
    else {
      indexPage = markIndex(await deps.api.query(grant.scopes, { ...(input.q ? { q: input.q } : {}), ...(indexTypes?.length ? { types: indexTypes } : {}), ...(input.filters ? { filters: input.filters } : {}), limit, ...(state.i ? { cursor: state.i } : {}) } as never));
      reports.index = { status: "ok", returned: indexPage.results.length, total: indexPage.total };
    }
  }

  // Web part: permission, configuration and the key's budget first.
  try {
    await deps.authorizeWeb();
  } catch {
    throw new SearchError("FORBIDDEN", "this key may not search the web (needs search.web)");
  }
  let blocked: SourceReport["error"] | undefined;
  if (!deps.web) blocked = { category: "not-configured", message: deps.webUnavailableReason ?? "web search is not configured on this server", retryable: false };
  else if ((await deps.usage.count(grant.id, "search.web", new Date(Date.now() - 3_600_000))) >= deps.webQueriesPerHour) {
    if (sources.length === 1) throw new AppPortError("search.BUDGET_EXHAUSTED", `this key's web search budget is exhausted: ${deps.webQueriesPerHour} per hour`, { retryable: true });
    blocked = { category: "budget-exhausted", message: `this key's web search budget is exhausted: ${deps.webQueriesPerHour} per hour`, retryable: true };
  }

  // Web part.
  let webResults: PublicWebResult[] = [];
  let webMatches: ReturnType<typeof termMatch>[] = [];
  let nextWeb: number | null = null;
  if (blocked) reports.web = { status: "failed", returned: 0, totalAvailable: "unknown", error: blocked };
  else if (state.w === null) reports.web = { status: "exhausted", returned: 0, totalAvailable: "unknown" };
  else {
    const offset = state.w ?? 0;
    const outcome = await searchWeb(deps, grant, input, limit, offset, signal);
    units["webRequests"] = outcome.ok ? outcome.page.usage.requests : outcome.attempts;
    if (outcome.ok) {
      const { ranked, duplicatesRemoved } = rankWeb(outcome.page.results, input.q);
      webResults = ranked.map((r) => toPublicWebResult(r, deps.web!.provider.descriptor, outcome.page));
      webMatches = ranked.map((r) => r.match);
      const requested = Math.min(limit, deps.web!.provider.descriptor.maxResultsPerRequest);
      const more = outcome.page.moreAvailable ?? outcome.page.results.length >= requested;
      const nextOffset = offset + requested;
      nextWeb = more && (deps.web!.provider.descriptor.maxOffset === undefined || nextOffset <= deps.web!.provider.descriptor.maxOffset) ? nextOffset : null;
      const d = deps.web!.provider.descriptor;
      reports.web = {
        status: "ok",
        returned: webResults.length,
        totalAvailable: "unknown",
        offset,
        provider: { id: d.id, name: d.name, ...(outcome.page.requestId ? { requestId: outcome.page.requestId } : {}), retrievedAt: outcome.page.retrievedAt, cached: outcome.cached, attempts: outcome.attempts, ...(outcome.page.moreAvailable !== undefined ? { moreAvailable: outcome.page.moreAvailable } : {}) },
        ...(outcome.page.warnings.length ? { warnings: outcome.page.warnings } : {}),
        ...(duplicatesRemoved ? { duplicatesRemoved } : {}),
        ...(requested < limit ? { note: `the provider returns at most ${requested} results per request` } : {}),
      };
    } else {
      const e = outcome.error;
      nextWeb = offset;
      reports.web = {
        status: "failed",
        returned: 0,
        totalAvailable: "unknown",
        offset,
        ...(deps.web ? { provider: { id: deps.web.provider.descriptor.id, name: deps.web.provider.descriptor.name, cached: false, attempts: outcome.attempts } } : {}),
        error: { category: e.category, message: e.message, retryable: e.retryable, ...(e.options.retryAfterMs !== undefined ? { retryAfterMs: e.options.retryAfterMs } : {}) },
      };
    }
  }

  // Every requested source failed: fail the request honestly.
  const answered = Object.values(reports).some((r) => r && r.status !== "failed");
  if (!answered) {
    const e = reports.web!.error!;
    const code = e.category === "busy" || e.category === "rate-limited" ? "RATE_LIMITED" : e.category === "invalid-request" ? "INVALID_ARGUMENT" : "UNAVAILABLE";
    throw new SearchError(code, `web search failed: ${e.message}`, { source: "web", ...e });
  }

  // Compose.
  let results: (IndexResult | PublicWebResult)[];
  let ordering: string;
  if (sources.length === 1) {
    results = webResults;
    ordering = "web: the provider's order, with duplicate removal and domain-diversity adjustments recorded on each result";
  } else {
    const qTerms = terms(input.q);
    const index = (indexPage?.results ?? []).map((r, i) => ({ item: r as IndexResult | PublicWebResult, source: "index" as const, sourcePosition: i + 1, verified: r.evidence.verified.length > 0, match: termMatch(qTerms, r.title, r.description) }));
    const web = webResults.map((r, i) => ({ item: r as IndexResult | PublicWebResult, source: "web" as const, sourcePosition: i + 1, verified: false, match: webMatches[i]! }));
    const merged = mergeSources(index, web);
    results = merged.map((m) => ({ ...m.item, ranking: { position: 0, tier: m.tier, source: m.source, sourcePosition: m.sourcePosition, termCoverage: m.match.coverage, matchedTerms: m.match.matchedTerms } }) as never);
    ordering = "combined: one page from each source, merged; independently verified resources first, then by query-term coverage computed identically for both sources; each source keeps its own order; provider scores are not compared";
  }
  results = results.map((r, i) => ({ ...r, ranking: { ...((r as { ranking?: object }).ranking ?? {}), position: i + 1 } }) as never);

  const nextIndex = sources.includes("index") ? (reports.index?.status === "ok" ? (indexPage?.nextCursor ?? null) : reports.index?.status === "skipped" ? null : (state.i ?? null)) : undefined;
  const hasNext = (nextIndex !== undefined && nextIndex !== null) || nextWeb !== null;
  const cursor = hasNext ? encodeCursor({ h: hash, ...(nextIndex !== undefined ? { i: nextIndex } : {}), w: nextWeb }) : undefined;
  units["results"] = results.length;
  return {
    output: {
      results,
      ...(cursor ? { nextCursor: cursor } : {}),
      sources: reports,
      request: { sources, sourcesDefaulted: defaulted, limit },
      ordering,
      partial: Object.values(reports).some((r) => r?.status === "failed"),
      ...(indexPage ? { index: indexPage.index, coverage: indexPage.coverage } : {}),
      notice:
        "Web results come from a third-party search provider. They are unverified leads: Search has not retrieved, rendered or verified them, and they are not stored. Use search.retrieve or search.browse to obtain a page under Search's own controls.",
    },
    units,
  };
}

async function searchWeb(deps: QueryDeps, grant: Grant, input: QueryInput, limit: number, offset: number, signal?: AbortSignal): Promise<GatewayOutcome> {
  if (!deps.web) throw new Error("searchWeb called without a provider");
  const d = deps.web.provider.descriptor;
  const w = input.web ?? {};
  for (const [k, v] of Object.entries({ country: w.country, language: w.language, includeDomains: w.includeDomains?.length, excludeDomains: w.excludeDomains?.length, freshness: w.freshness, safeSearch: w.safeSearch })) {
    if (v && !d.features.includes(k as never)) throw new SearchError("INVALID_ARGUMENT", `the configured web provider does not support "${k}"`);
  }
  const query: WebQuery = {
    q: input.q!.trim(),
    limit: Math.min(limit, d.maxResultsPerRequest),
    ...(offset ? { offset } : {}),
    ...(w.country ? { country: w.country } : {}),
    ...(w.language ? { language: w.language } : {}),
    ...(w.includeDomains?.length ? { includeDomains: w.includeDomains } : {}),
    ...(w.excludeDomains?.length ? { excludeDomains: w.excludeDomains } : {}),
    ...(w.freshness ? { freshness: w.freshness } : {}),
    ...(w.safeSearch ? { safeSearch: w.safeSearch } : {}),
  };
  const outcome = await deps.web.search(query, { partition: grant.id, ...(signal ? { signal } : {}) });
  // Metering: counts, timing, outcome and cost only. Never the query text or any result.
  const units: Record<string, number> = { providerRequests: outcome.ok ? outcome.page.usage.requests : outcome.attempts, results: outcome.ok ? outcome.page.results.length : 0, cached: outcome.ok && outcome.cached ? 1 : 0 };
  if (outcome.ok && outcome.page.usage.estimatedCostUsd !== undefined) units["estimatedCostMicroUsd"] = Math.round(outcome.page.usage.estimatedCostUsd * 1e6);
  if (outcome.ok && outcome.page.usage.reportedCost) units["reportedCost"] = outcome.page.usage.reportedCost.amount;
  await deps.usage
    .record({ credentialId: grant.id, owner: grant.owner, tenant: grant.tenant, capability: "search.web", outcome: outcome.ok ? "ok" : "error", units, durationMs: outcome.durationMs, ...(outcome.ok ? {} : { errorCode: outcome.error.category }) })
    .catch((e) => deps.log("usage.record-failed", { message: (e as Error).message }));
  deps.log(outcome.ok ? "web.query" : "web.query-failed", { provider: d.id, key: grant.id, ms: outcome.durationMs, attempts: outcome.attempts, ...(outcome.ok ? { results: outcome.page.results.length, cached: outcome.cached } : { category: outcome.error.category }) });
  return outcome;
}
