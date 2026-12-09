import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BRAVE_DESCRIPTOR,
  ProviderError,
  ProviderGateway,
  boundedHttp,
  braveProvider,
  canonicalUrl,
  mergeSources,
  normalizeBraveResult,
  rankWeb,
  termMatch,
  toPublicWebResult,
  type ProviderPage,
  type ProviderResult,
  type WebSearchProvider,
} from "../src/index.js";
import { braveBody, braveResult, fakeBrave } from "./fixtures.js";

const http = boundedHttp({ allowInsecureLoopback: true });
const TOKEN = "test-token-do-not-leak-7f3a";

function gateway(base: string, opts: ConstructorParameters<typeof ProviderGateway>[1] = {}) {
  return new ProviderGateway(braveProvider({ apiKey: TOKEN, baseUrl: base }), { http, ratePerSecond: 1000, backoffMs: 5, ...opts });
}

test("1/8: the Brave adapter normalizes results and leaves missing metadata missing", async () => {
  const minimal = { url: "https://bare.example/x", title: "Bare" };
  const brave = await fakeBrave(() => ({ status: 200, body: braveBody([braveResult(1), minimal, { title: "no url" }, { url: "javascript:alert(1)" }, braveResult(2, { url: "https://Example2.ORG:443/a?utm_source=x&id=3#frag" })]) }));
  try {
    const out = await gateway(brave.url).search({ q: "durable agent memory", limit: 10 }, { partition: "k1" });
    assert.ok(out.ok);
    const [a, b, c] = out.page.results;
    assert.equal(out.page.results.length, 3);
    assert.equal(a!.url, "https://example1.org/articles/memory-1");
    assert.equal(a!.title, "Durable agent memory, part 1");
    assert.equal(a!.snippet, "How agents keep durable memory across sessions: approach 1.");
    assert.equal(a!.domain, "example1.org");
    assert.equal(a!.displayUrl, "example1.org › articles › memory-1");
    assert.deepEqual(a!.published, { value: "2026-02-15T10:00:00", iso: new Date("2026-02-15T10:00:00").toISOString() });
    assert.equal(a!.rank, 1);
    assert.equal(a!.score, undefined, "Brave supplies no score; none is invented");
    assert.equal(a!.original["profile"] !== undefined, true, "the original fields are preserved beside the normalized ones");
    // Missing metadata stays missing.
    assert.deepEqual(Object.keys(b!).sort(), ["domain", "original", "providerUrl", "rank", "title", "url"]);
    assert.equal(b!.rank, 2);
    // Conservative normalization: case, default port, fragment and tracking params only.
    assert.equal(c!.url, "https://example2.org/a?id=3");
    assert.equal(c!.providerUrl, "https://Example2.ORG:443/a?utm_source=x&id=3#frag");
    assert.equal(c!.rank, 5);
    assert.ok(out.page.warnings.some((w) => /2 provider result\(s\) without a usable/.test(w)));
    assert.equal(out.page.moreAvailable, true);
    assert.equal(out.page.requestId, undefined, "Brave documents no request id; none is invented");
    // The request Brave received.
    const call = brave.calls[0]!;
    assert.equal(call.path, "/res/v1/web/search");
    assert.equal(call.token, TOKEN);
    assert.equal(call.params["safesearch"], "strict");
    assert.equal(call.params["text_decorations"], "false");
  } finally {
    await brave.close();
  }
});

test("relative ages are kept as stated, without a fabricated date", () => {
  const r = normalizeBraveResult({ url: "https://a.example/", age: "3 days ago" }, 1) as ProviderResult;
  assert.deepEqual(r.published, { value: "3 days ago" });
});

test("query options map to Brave parameters; pagination is by whole pages", async () => {
  const brave = await fakeBrave(() => ({ status: 200, body: braveBody([braveResult(1, { url: "https://docs.example.org/a" }), braveResult(2, { url: "https://other.example/b" })], false) }));
  try {
    const out = await gateway(brave.url).search({ q: "x", limit: 10, offset: 20, country: "de", language: "DE", freshness: "week", includeDomains: ["example.org"], excludeDomains: [] }, { partition: "k" });
    assert.ok(out.ok);
    const p = brave.calls[0]!.params;
    assert.equal(p["offset"], "2");
    assert.equal(p["count"], "10");
    assert.equal(p["country"], "DE");
    assert.equal(p["search_lang"], "de");
    assert.equal(p["freshness"], "pw");
    assert.equal(p["q"], "x site:example.org");
    assert.deepEqual(out.page.results.map((r) => r.domain), ["docs.example.org"], "results outside the included domain are removed");
    assert.equal(out.page.results[0]!.rank, 21);
    assert.equal(out.page.moreAvailable, false);
    const bad = await gateway(brave.url).search({ q: "x", limit: 10, offset: 5 }, { partition: "k" });
    assert.ok(!bad.ok && bad.error.category === "invalid-request");
    assert.equal(brave.calls.length, 1, "an invalid request is not sent");
  } finally {
    await brave.close();
  }
});

test("2: the public result exposes only normalized fields and honest evidence", () => {
  const raw = braveResult(1, { deep_results: { buttons: [] }, thumbnail: { src: "x" } });
  const r = normalizeBraveResult(raw, 1) as ProviderResult;
  const { ranked } = rankWeb([r], "durable memory");
  const pub = toPublicWebResult(ranked[0]!, BRAVE_DESCRIPTOR, { retrievedAt: "2026-12-09T00:00:00.000Z" });
  const text = JSON.stringify(pub);
  for (const providerKey of ["meta_url", "page_age", "deep_results", "thumbnail", "family_friendly", "profile", "original", "providerUrl"]) assert.ok(!text.includes(providerKey), `${providerKey} leaked`);
  assert.equal(pub.source, "web");
  assert.equal(pub.type, "webpage");
  assert.deepEqual(pub.evidence.verified, []);
  assert.equal(pub.evidence.publisherClaimed, false);
  assert.equal(pub.evidence.contentRetrieved, false);
  assert.equal(pub.evidence.browserRendered, false);
  assert.deepEqual(pub.evidence.retrieved.methods, []);
  assert.deepEqual(pub.labels, ["provider-result", "unverified"]);
  assert.equal(pub.provider.score, undefined);
  assert.equal(pub.retention.storage, "transient");
  assert.equal(pub.retention.cacheSeconds, 0);
});

test("9: provider errors are categorized; the token never appears in an error", async () => {
  const cases: [number, unknown, string][] = [
    [422, { error: { code: "SUBSCRIPTION_TOKEN_INVALID", detail: "bad" } }, "unauthorized"],
    [402, { error: { code: "CREDIT_EXHAUSTED" } }, "quota-exhausted"],
    [429, { error: { code: "QUOTA_LIMITED" } }, "quota-exhausted"],
    [429, { error: { code: "RATE_LIMITED" } }, "rate-limited"],
    [503, {}, "upstream-error"],
    [200, "not-json", "invalid-response"],
  ];
  for (const [status, body, category] of cases) {
    const brave = await fakeBrave(() => (body === "not-json" ? { status, raw: "<html>" } : { status, body }));
    try {
      const out = await gateway(brave.url, { maxAttempts: 1 }).search({ q: "secret medical question", limit: 5 }, { partition: "k" });
      assert.ok(!out.ok);
      assert.equal(out.error.category, category, `HTTP ${status}`);
      assert.ok(!out.error.message.includes(TOKEN));
      assert.ok(!out.error.message.includes("secret medical"), "the query is not echoed into errors");
    } finally {
      await brave.close();
    }
  }
});

test("11: timeouts and caller cancellation stop the request", async () => {
  const brave = await fakeBrave(() => ({ status: 200, body: braveBody([braveResult(1)]), delayMs: 400 }));
  try {
    const slow = await gateway(brave.url, { timeoutMs: 80, maxAttempts: 1 }).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!slow.ok && slow.error.category === "timeout");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    const cancelled = await gateway(brave.url, { timeoutMs: 5000 }).search({ q: "x", limit: 5 }, { partition: "k", signal: ac.signal });
    assert.ok(!cancelled.ok && cancelled.error.category === "cancelled");
    assert.ok(Date.now() - started < 350, "cancellation does not wait for the provider");
    assert.equal(cancelled.attempts, 1, "a cancelled request is not retried");
  } finally {
    await brave.close();
  }
});

test("12: retries are bounded and only for retryable failures", async () => {
  const flaky = await fakeBrave((_c, n) => (n === 1 ? { status: 503, body: {} } : { status: 200, body: braveBody([braveResult(1)]) }));
  const down = await fakeBrave(() => ({ status: 500, body: {} }));
  const denied = await fakeBrave(() => ({ status: 422, body: { error: { code: "SUBSCRIPTION_TOKEN_INVALID" } } }));
  const longWait = await fakeBrave(() => ({ status: 429, body: {}, headers: { "retry-after": "60" } }));
  try {
    const a = await gateway(flaky.url).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(a.ok && a.attempts === 2 && a.page.usage.requests === 2);
    const b = await gateway(down.url, { maxAttempts: 3 }).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!b.ok && b.attempts === 3 && down.calls.length === 3);
    const c = await gateway(denied.url, { maxAttempts: 3 }).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!c.ok && c.attempts === 1, "an auth failure is not retried");
    const d = await gateway(longWait.url, { maxAttempts: 3 }).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!d.ok && d.attempts === 1 && d.error.category === "rate-limited", "a long Retry-After is reported, not slept through");
    assert.equal(d.error.options.retryAfterMs, 60_000);
  } finally {
    await Promise.all([flaky.close(), down.close(), denied.close(), longWait.close()]);
  }
});

test("13: the local rate limit and concurrency cap are respected", async () => {
  const brave = await fakeBrave(() => ({ status: 200, body: braveBody([braveResult(1)]), delayMs: 30 }));
  try {
    let t = 0;
    const clock = { now: () => t };
    const g = new ProviderGateway(braveProvider({ apiKey: TOKEN, baseUrl: brave.url }), {
      http,
      ratePerSecond: 2,
      burst: 2,
      maxQueueWaitMs: 100,
      now: () => clock.now(),
      sleep: async (ms) => {
        t += ms;
      },
    });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await g.search({ q: `q${i}`, limit: 5 }, { partition: "k" }));
    assert.equal(results.filter((r) => r.ok).length, 2, "two tokens in the bucket");
    assert.ok(results.slice(2).every((r) => !r.ok && r.error.category === "busy"));
    assert.equal(brave.calls.length, 2, "nothing over the limit reached the provider");
    t += 1000;
    assert.ok((await g.search({ q: "later", limit: 5 }, { partition: "k" })).ok, "tokens refill over time");

    const conc = new ProviderGateway(braveProvider({ apiKey: TOKEN, baseUrl: brave.url }), { http, ratePerSecond: 1000, concurrency: 1, maxQueueWaitMs: 5 });
    const both = await Promise.all([conc.search({ q: "a", limit: 5 }, { partition: "k" }), conc.search({ q: "b", limit: 5 }, { partition: "k" })]);
    assert.deepEqual(both.map((r) => r.ok).sort(), [false, true]);
  } finally {
    await brave.close();
  }
});

test("the circuit opens after repeated upstream failures, fails fast, and closes after a good trial", async () => {
  let healthy = false;
  const brave = await fakeBrave(() => (healthy ? { status: 200, body: braveBody([braveResult(1)]) } : { status: 502, body: {} }));
  try {
    let t = 0;
    const g = new ProviderGateway(braveProvider({ apiKey: TOKEN, baseUrl: brave.url }), { http, ratePerSecond: 1000, maxAttempts: 1, breakerThreshold: 3, breakerOpenMs: 10_000, now: () => t });
    for (let i = 0; i < 3; i++) assert.equal((await g.search({ q: `f${i}`, limit: 5 }, { partition: "k" })).ok, false);
    assert.equal(g.state().circuit, "open");
    const fast = await g.search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!fast.ok && fast.error.category === "circuit-open");
    assert.equal(brave.calls.length, 3, "an open circuit sends nothing");
    t += 10_001;
    healthy = true;
    assert.ok((await g.search({ q: "y", limit: 5 }, { partition: "k" })).ok);
    assert.equal(g.state().circuit, "closed");
  } finally {
    await brave.close();
  }
});

test("15: retention terms are enforced: no cache when terms forbid it; partitioned cache otherwise", async () => {
  const brave = await fakeBrave(() => ({ status: 200, body: braveBody([braveResult(1)]) }));
  try {
    const g = gateway(brave.url);
    await g.search({ q: "same", limit: 5 }, { partition: "k1" });
    await g.search({ q: "same", limit: 5 }, { partition: "k1" });
    assert.equal(brave.calls.length, 2, "Brave terms allow transient use only: every query goes upstream");
    assert.equal(g.cache.size, 0);

    let t = 0;
    const permissive: WebSearchProvider = {
      descriptor: { ...BRAVE_DESCRIPTOR, id: "cacheable", retention: { ...BRAVE_DESCRIPTOR.retention, cacheSeconds: 60, shareAcrossCustomers: false } },
      search: (q, ctx) => braveProvider({ apiKey: TOKEN, baseUrl: brave.url }).search(q, ctx),
    };
    const c = new ProviderGateway(permissive, { http, ratePerSecond: 1000, now: () => t });
    await c.search({ q: "same", limit: 5 }, { partition: "k1" });
    const hit = await c.search({ q: "same", limit: 5 }, { partition: "k1" });
    assert.ok(hit.ok && hit.cached && hit.page.usage.requests === 0);
    const other = await c.search({ q: "same", limit: 5 }, { partition: "k2" });
    assert.ok(other.ok && !other.cached, "one customer's cached response is not served to another");
    t += 61_000;
    assert.ok(!((await c.search({ q: "same", limit: 5 }, { partition: "k1" })) as { cached?: boolean }).cached, "entries expire with the permitted period");
    assert.equal(c.cache.forgetUrl("https://example1.org/articles/memory-1") > 0, true, "a page can be forgotten on request");
  } finally {
    await brave.close();
  }
});

test("the transport refuses non-https endpoints and oversized responses", async () => {
  await assert.rejects(boundedHttp().getJson("http://api.example/x", { headers: {}, signal: AbortSignal.timeout(1000) }), (e: ProviderError) => e.category === "invalid-request");
  const big = await fakeBrave(() => ({ status: 200, raw: JSON.stringify(braveBody([braveResult(1, { description: "x".repeat(5000) })])) }));
  try {
    const small = boundedHttp({ allowInsecureLoopback: true, maxResponseBytes: 1000 });
    const out = await new ProviderGateway(braveProvider({ apiKey: TOKEN, baseUrl: big.url }), { http: small, ratePerSecond: 1000 }).search({ q: "x", limit: 5 }, { partition: "k" });
    assert.ok(!out.ok && out.error.category === "response-too-large");
  } finally {
    await big.close();
  }
});

test("18: duplicates are removed only when URLs are identical after conservative normalization", () => {
  const mk = (url: string, rank: number, domain = new URL(url).hostname): ProviderResult => ({ url: canonicalUrl(url)!, providerUrl: url, domain, rank, title: `t${rank}`, original: {} });
  const { ranked, duplicatesRemoved } = rankWeb(
    [mk("https://a.example/page", 1), mk("https://a.example/page#x", 2), mk("https://a.example/page?utm_medium=x", 3), mk("https://a.example/other", 4), mk("https://www.a.example/page/", 5), mk("http://a.example/page", 6)],
    "page",
    { maxPerDomain: 0 },
  );
  assert.equal(duplicatesRemoved, 2);
  assert.deepEqual(ranked.map((r) => r.providerRank), [1, 4, 5, 6], "a different page on the same domain is not a duplicate; www/slash/scheme variants are kept");
  assert.deepEqual(ranked[0]!.duplicateRanks, [2, 3]);
  assert.equal(ranked[2]!.possibleDuplicateOf, "https://a.example/page", "a near-duplicate is flagged, not merged");
  assert.equal(ranked[3]!.possibleDuplicateOf, "https://a.example/page");
});

test("domain diversity defers, never drops, and says so", () => {
  const mk = (host: string, rank: number): ProviderResult => ({ url: `https://${host}/${rank}`, providerUrl: `https://${host}/${rank}`, domain: host, rank, original: {} });
  const { ranked } = rankWeb([mk("big.example", 1), mk("big.example", 2), mk("big.example", 3), mk("small.example", 4), mk("www.big.example", 5)], "x");
  assert.deepEqual(ranked.map((r) => r.providerRank), [1, 2, 4, 3, 5]);
  assert.match(ranked[3]!.adjustments[0]!, /domain diversity: deferred/);
});

test("the combined merge keeps each source's order, puts verified first, and ignores provider scores", () => {
  const item = (source: "index" | "web", pos: number, coverage: number, verified = false) => ({ item: `${source}${pos}`, source, sourcePosition: pos, verified, match: { matchedTerms: [], coverage, titleMatches: 0 } });
  const merged = mergeSources([item("index", 1, 0.2), item("index", 2, 0.9), item("index", 3, 0.1, true)], [item("web", 1, 0.5), item("web", 2, 0.5)]);
  assert.deepEqual(merged.map((m) => m.item), ["index3", "web1", "web2", "index1", "index2"]);
  assert.equal(merged[0]!.tier, "verified");
  // Within a source the original order holds even though index2 matches better than index1.
  assert.ok(merged.findIndex((m) => m.item === "index1") < merged.findIndex((m) => m.item === "index2"));
  assert.deepEqual(termMatch(["durable", "memory"], "Durable memory", undefined), { matchedTerms: ["durable", "memory"], coverage: 1, titleMatches: 2 });
});

test("24: any adapter honouring the contract works behind the gateway (contract test)", async () => {
  const page = (n: number): ProviderPage => ({
    results: Array.from({ length: n }, (_, i) => ({ url: `https://c${i}.example/`, providerUrl: `https://c${i}.example/`, domain: `c${i}.example`, rank: i + 1, score: 1 - i / 10, original: { anything: true } })),
    requestId: "req-1",
    retrievedAt: new Date().toISOString(),
    warnings: [],
    usage: { requests: 1, reportedCost: { amount: 0.001, unit: "usd" } },
  });
  const fake: WebSearchProvider = { descriptor: { ...BRAVE_DESCRIPTOR, id: "contract-fake", name: "Contract fake", scoreSemantics: "cosine similarity, 0..1, comparable only within one response" }, search: async () => page(3) };
  const out = await new ProviderGateway(fake, { ratePerSecond: 1000, priceUsdPerRequest: 0.005 }).search({ q: "x", limit: 3 }, { partition: "k" });
  assert.ok(out.ok);
  assert.equal(out.page.usage.estimatedCostUsd, 0.005);
  const pub = toPublicWebResult(rankWeb(out.page.results, "x").ranked[0]!, fake.descriptor, out.page);
  assert.deepEqual(pub.provider.score, { value: 1, semantics: "cosine similarity, 0..1, comparable only within one response" });
  assert.equal(pub.provider.requestId, "req-1");
  assert.deepEqual(Object.keys(pub).filter((k) => !["source", "id", "type", "url", "domain", "provider", "labels", "evidence", "retention", "matchedTerms", "title", "description", "displayUrl", "published", "language", "duplicates", "possibleDuplicateOf"].includes(k)), []);
});
