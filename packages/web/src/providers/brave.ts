import { ProviderError, type ProviderDescriptor, type ProviderPage, type ProviderResult, type WebQuery, type WebSearchProvider } from "../contract.js";
import { abortError, statusError } from "../http.js";
import { canonicalUrl } from "../rank.js";

/**
 * Brave Search API, web search endpoint.
 *
 * Terms reviewed 2026-12-09 (Terms of Service "Last updated: 1 Sep, 2026"; see ADR 0005).
 * What this adapter enforces from them:
 * - no caching or storage beyond the request ("transient storage required for operation
 *   of Customer Applications", §3(b)(i)): cacheSeconds 0, durableStorage false;
 * - results are never shared across customers or redistributed by Search itself (§3(b)(xii));
 * - attribution is optional (§4(d)); none is added.
 * What it cannot enforce, and the operator owns: that their deployment is their own
 * application for their own end users (§1, §4(c)), and not a resold search API (§3(b)(x),
 * §3(b)(xii)). The hosted multi-customer model needs a negotiated Order Form (§14(b)).
 *
 * API facts used (docs read 2026-12-09): GET /res/v1/web/search, header
 * X-Subscription-Token; count 1..20; offset is a page index 0..9; freshness pd|pw|pm|py;
 * safesearch off|moderate|strict; no total count; `query.more_results_available`; no
 * provider score; no documented request id header.
 */

export const BRAVE_TERMS_VERSION = "brave-search-api-tos-2026-09-01";

export interface BraveOptions {
  apiKey: string;
  baseUrl?: string;
}

const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;
const ORIGINAL_MAX_CHARS = 8000;

export const BRAVE_DESCRIPTOR: ProviderDescriptor = {
  id: "brave",
  name: "Brave Search API",
  apiVersion: "res/v1 web/search",
  maxResultsPerRequest: 20,
  maxOffset: 9 * 20,
  features: ["offset", "country", "language", "includeDomains", "excludeDomains", "freshness", "safeSearch"],
  scoreSemantics: null,
  retention: {
    source: [
      { url: "https://api-dashboard.search.brave.com/terms-of-service", reviewed: "2026-12-09" },
      { url: "https://brave.com/search/api/", reviewed: "2026-12-09" },
    ],
    cacheSeconds: 0,
    shareAcrossCustomers: false,
    durableStorage: false,
    commercialUse: "permitted-with-conditions",
    notes:
      "Operator-licensed use only: the operator's own Brave subscription, used by the operator's own application for its end users, results held only for the request. Reselling or redistributing results, caching, building a database, derivative works, model training or benchmarking with results, and replicating the Brave API are prohibited by the standard terms; a hosted multi-customer Search service needs a negotiated Brave Order Form.",
  },
};

function str(v: unknown, max = 2000): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
}

function bounded(raw: Record<string, unknown>): Record<string, unknown> {
  const text = JSON.stringify(raw);
  if (text.length <= ORIGINAL_MAX_CHARS) return JSON.parse(text) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let used = 2;
  for (const [k, v] of Object.entries(raw)) {
    const part = JSON.stringify(v) ?? "null";
    if (used + k.length + part.length + 4 > ORIGINAL_MAX_CHARS) {
      out["_truncated"] = true;
      break;
    }
    out[k] = v;
    used += k.length + part.length + 4;
  }
  return out;
}

function domainMatches(host: string, domain: string): boolean {
  const d = domain.toLowerCase().replace(/^\.+|\.+$/g, "");
  return host === d || host.endsWith(`.${d}`);
}

function isoDate(v: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

/** Normalize one Brave web result. Returns null (with a reason) when the URL is unusable. */
export function normalizeBraveResult(raw: Record<string, unknown>, rank: number): ProviderResult | { dropped: string } {
  const providerUrl = str(raw["url"], 4000);
  if (!providerUrl) return { dropped: "result without a url" };
  const url = canonicalUrl(providerUrl);
  if (!url) return { dropped: "result with a non-http(s) or invalid url" };
  const meta = (raw["meta_url"] && typeof raw["meta_url"] === "object" ? raw["meta_url"] : {}) as Record<string, unknown>;
  const netloc = str(meta["netloc"], 300);
  // Display parts are kept exactly as given (the path carries its own separators).
  const metaPath = typeof meta["path"] === "string" ? meta["path"].slice(0, 1000) : undefined;
  const pageAge = str(raw["page_age"], 100);
  const age = str(raw["age"], 100);
  const title = str(raw["title"], 500);
  const snippet = str(raw["description"], 2000);
  const language = str(raw["language"], 20);
  const published = pageAge ? { value: pageAge, ...(isoDate(pageAge) ? { iso: isoDate(pageAge)! } : {}) } : age ? { value: age, ...(isoDate(age) ? { iso: isoDate(age)! } : {}) } : undefined;
  return {
    url,
    providerUrl,
    ...(netloc ? { displayUrl: `${netloc}${metaPath ?? ""}` } : {}),
    ...(title ? { title } : {}),
    ...(snippet ? { snippet } : {}),
    domain: new URL(url).hostname,
    ...(published ? { published } : {}),
    rank,
    ...(language ? { language } : {}),
    original: bounded(raw),
  };
}

function braveError(status: number, json: unknown, retryAfter: string | null): ProviderError {
  const code = (json as { error?: { code?: string } } | undefined)?.error?.code;
  switch (code) {
    case "RATE_LIMITED":
      return new ProviderError("rate-limited", "Brave rate limit reached", { status, retryable: true, retryAfterMs: 1000 });
    case "QUOTA_LIMITED":
    case "CREDIT_EXHAUSTED":
    case "USAGE_LIMIT_EXCEEDED":
      return new ProviderError("quota-exhausted", `Brave reports the subscription quota or credit is exhausted (${code})`, { status });
    case "SUBSCRIPTION_TOKEN_INVALID":
    case "SUBSCRIPTION_NOT_FOUND":
      return new ProviderError("unauthorized", `Brave rejected the configured subscription token (${code})`, { status });
    case "OPTION_NOT_IN_PLAN":
    case "RESOURCE_NOT_ALLOWED":
      return new ProviderError("invalid-request", `the Brave plan does not include an option this request used (${code})`, { status });
    default:
      return statusError(status, "Brave", retryAfter);
  }
}

export function braveProvider(options: BraveOptions): WebSearchProvider {
  if (!options.apiKey) throw new ProviderError("not-configured", "a Brave subscription token is required");
  const base = (options.baseUrl ?? "https://api.search.brave.com").replace(/\/+$/, "");
  return {
    descriptor: BRAVE_DESCRIPTOR,
    async search(query: WebQuery, { http, signal }): Promise<ProviderPage> {
      const warnings: string[] = [];
      const count = Math.max(1, Math.min(query.limit, 20));
      const offset = query.offset ?? 0;
      if (offset % count !== 0) throw new ProviderError("invalid-request", "Brave pages by whole pages: offset must be a multiple of the limit");
      const page = offset / count;
      if (page > 9) throw new ProviderError("invalid-request", "Brave returns at most 10 pages for a query");
      if ((query.includeDomains?.length ?? 0) > 1) throw new ProviderError("invalid-request", "Brave supports one included domain per request");
      let q = query.q.trim();
      const include = query.includeDomains?.[0];
      if (include) q = `${q} site:${include}`;
      const params = new URLSearchParams({ q, count: String(count), offset: String(page), safesearch: query.safeSearch ?? "strict", text_decorations: "false", result_filter: "web" });
      if (query.country) params.set("country", query.country.toUpperCase());
      if (query.language) params.set("search_lang", query.language.toLowerCase());
      if (query.freshness) params.set("freshness", FRESHNESS[query.freshness]);
      const url = `${base}/res/v1/web/search?${params}`;
      if (signal.aborted) throw abortError(signal);
      const res = await http.getJson(url, { headers: { "x-subscription-token": options.apiKey }, signal });
      const retrievedAt = new Date().toISOString();
      if (res.status !== 200) throw braveError(res.status, res.json, res.headers.get("retry-after"));
      const body = res.json as { web?: { results?: unknown }; query?: { more_results_available?: unknown; altered?: unknown } } | undefined;
      if (!body || typeof body !== "object") throw new ProviderError("invalid-response", "Brave returned an empty or non-object body");
      const raw = body.web?.results;
      if (raw !== undefined && !Array.isArray(raw)) throw new ProviderError("invalid-response", "Brave web.results is not an array");
      const altered = str(body.query?.altered, 600);
      if (altered) warnings.push(`the provider altered the query to: ${altered}`);
      const results: ProviderResult[] = [];
      let dropped = 0;
      let excluded = 0;
      for (const [i, item] of ((raw as unknown[]) ?? []).entries()) {
        if (!item || typeof item !== "object") {
          dropped++;
          continue;
        }
        const n = normalizeBraveResult(item as Record<string, unknown>, offset + i + 1);
        if ("dropped" in n) {
          dropped++;
          continue;
        }
        if (include && !domainMatches(n.domain, include)) {
          excluded++;
          continue;
        }
        if (query.excludeDomains?.some((d) => domainMatches(n.domain, d))) {
          excluded++;
          continue;
        }
        results.push(n);
      }
      if (dropped) warnings.push(`${dropped} provider result(s) without a usable http(s) URL were dropped`);
      if (excluded) warnings.push(`${excluded} provider result(s) outside the requested domains were removed after retrieval`);
      const requestId = res.headers.get("x-request-id") ?? undefined;
      const more = body.query?.more_results_available;
      return {
        results,
        ...(requestId ? { requestId } : {}),
        retrievedAt,
        ...(typeof more === "boolean" ? { moreAvailable: more && page < 9 } : {}),
        warnings,
        usage: { requests: 1 },
      };
    },
  };
}
