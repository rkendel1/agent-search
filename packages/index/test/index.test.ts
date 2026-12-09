import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResourceLedger, type ObservationInput, type SourceRef, type Viewer } from "@appport/search-core";
import { IndexProjector, SearchApi, SearchError, readState } from "../src/index.js";

const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
const ACME: Viewer = { scopes: [{ scope: "organization", organizationId: "acme" }] };
const crawler: SourceRef = { kind: "crawler", id: "web-crawler", adapter: "a2a-agent-card", adapterVersion: "0.1.0" };
const browser: SourceRef = { kind: "crawler", id: "web-crawler", adapter: "browser-html", adapterVersion: "0.1.0" };
const publisher: SourceRef = { kind: "publisher", id: "pub_1", adapter: "publish-api", adapterVersion: "1" };

function ledger(path = "memory") {
  return new ResourceLedger({ path, namespace: path === "memory" ? `t${Math.random().toString(36).slice(2)}` : "appport-search" });
}

function agent(host: string, name: string, description: string, extra: Partial<ObservationInput> = {}): ObservationInput {
  return {
    source: crawler,
    network: "web",
    visibility: { scope: "public" },
    resourceType: "agent",
    identifiers: [{ scheme: "a2a-agent-card", value: `https://${host}/.well-known/agent-card.json` }],
    basis: "declared",
    observedAt: "2026-12-01T00:00:00.000Z",
    statements: [
      { predicate: "name", value: name },
      { predicate: "description", value: description },
      { predicate: "protocols", value: ["a2a"] },
    ],
    ...extra,
  };
}

async function setup(path = "memory") {
  const l = ledger(path);
  const projector = new IndexProjector({ ledger: l });
  const api = new SearchApi({ ledger: l, projector, refreshIntervalMs: 0 });
  return { l, projector, api };
}

async function seed(l: ResourceLedger) {
  const travel = await l.observe(
    agent("travel.example.com", "Travel Research Agent", "Researches destinations and hotels", {
      relationships: [{ kind: "implements", target: { type: "capability", identifiers: [{ scheme: "capability-ref", value: "https://travel.example.com/.well-known/agent-card.json#a2a-skill=hotels" }] } }],
    }),
  );
  await l.observe({
    source: crawler,
    network: "web",
    visibility: { scope: "public" },
    resourceType: "capability",
    identifiers: [{ scheme: "capability-ref", value: "https://travel.example.com/.well-known/agent-card.json#a2a-skill=hotels" }],
    basis: "declared",
    observedAt: "2026-12-01T00:00:00.000Z",
    statements: [{ predicate: "name", value: "Hotel search" }, { predicate: "description", value: "Finds hotels by city and date" }],
  });
  const weather = await l.observe(agent("weather.example.com", "Weather Agent", "Forecasts for any city"));
  const flights = await l.observe(agent("flights.example.com", "Flight Booking Agent", "Searches and compares flights and hotels"));
  const secret = await l.observe(agent("internal.acme.test", "Acme Hotel Agent", "Internal hotel rates", { visibility: { scope: "organization", organizationId: "acme" } }));
  return { travel: travel.resourceId!, weather: weather.resourceId!, flights: flights.resourceId!, secret: secret.resourceId! };
}

test("an unbuilt index says so; the first tick builds it; search works without any model", async () => {
  const { l, projector, api } = await setup();
  await seed(l);
  await assert.rejects(api.query(["public"], { q: "hotels" }), (e: SearchError) => e.code === "UNAVAILABLE");
  await projector.tick(); // starts the initial build
  await projector.rebuild(); // joins it
  const r = await api.query(["public"], { q: "hotels" });
  assert.deepEqual(new Set(r.results.map((x) => x.title)), new Set(["Travel Research Agent", "Flight Booking Agent", "Hotel search"]));
  assert.match(r.coverage.note, /not a live web search/);
  assert.equal(r.coverage.documents, 4);
  const top = r.results[0]!;
  assert.ok(top.evidence.indexed.generation >= 1);
  assert.deepEqual(top.evidence.retrieved.methods, ["http"]);
  assert.equal(top.evidence.publisherClaimed, false);
  assert.deepEqual(top.evidence.verified, []);
  await l.close();
});

test("discover interprets an intent deterministically into types and keywords", async () => {
  const { l, projector, api } = await setup();
  await seed(l);
  await projector.rebuild();
  const r = await api.discover(["public"], { intent: "find an agent that books hotels" });
  assert.deepEqual(r.interpretation.types, ["agent"]);
  assert.equal(r.interpretation.method, "keywords");
  assert.ok(r.results.every((x) => x.type === "agent"));
  assert.ok(r.results.some((x) => x.title === "Travel Research Agent"));
  const p = await api.discover(["public"], { intent: "a2a weather" });
  assert.deepEqual(p.interpretation.protocols, ["a2a"]);
  assert.deepEqual(p.results.map((x) => x.title), ["Weather Agent"]);
  await l.close();
});

test("ledger updates reach the index incrementally and idempotently", async () => {
  const { l, projector, api } = await setup();
  const ids = await seed(l);
  await projector.rebuild();
  await l.observe(agent("weather.example.com", "Weather Agent", "Forecasts and severe storm alerts", { observedAt: "2026-12-02T00:00:00.000Z" }));
  const first = await projector.tick();
  assert.ok(first.written >= 1);
  const again = await projector.tick();
  assert.equal(again.written, 0, "re-applying the same changes writes nothing");
  const r = await api.query(["public"], { q: "storm" });
  assert.deepEqual(r.results.map((x) => x.id), [ids.weather]);
  // A new resource appears.
  const n = await l.observe(agent("storm.example.com", "Storm Chaser", "Live storm tracking"));
  await projector.tick();
  assert.ok((await api.query(["public"], { q: "storm" })).results.some((x) => x.id === n.resourceId));
  await l.close();
});

test("retire, suspend and merge propagate to query, get and related", async () => {
  const { l, projector, api } = await setup();
  const ids = await seed(l);
  await projector.rebuild();

  await l.retire(ids.weather, PUBLIC, "operator:test", "gone");
  await projector.tick();
  assert.equal((await api.query(["public"], { q: "weather" })).total, 0, "retired is hidden by default");
  const retired = await api.query(["public"], { q: "weather", filters: { status: ["retired"] } });
  assert.deepEqual(retired.results.map((x) => x.status), ["retired"]);

  await l.suspend(ids.flights, PUBLIC, "operator:test", "abuse");
  await projector.tick();
  assert.ok(!(await api.query(["public"], { q: "flights" })).results.some((x) => x.id === ids.flights));
  await assert.rejects(api.query(["public"], { q: "x", filters: { status: ["suspended"] } }), (e: SearchError) => e.code === "INVALID_ARGUMENT");
  await assert.rejects(api.get(["public"], { id: ids.flights }), (e: SearchError) => e.code === "NOT_FOUND");

  const dup = await l.observe(agent("travel2.example.com", "Travel Research Agent (mirror)", "Mirror of travel research"));
  await projector.tick();
  await l.merge(dup.resourceId!, ids.travel, PUBLIC, "operator:test", "same agent");
  await projector.tick();
  const merged = await api.query(["public"], { q: "mirror" });
  assert.ok(!merged.results.some((x) => x.id === dup.resourceId), "the merged-away id has no document");
  const got = await api.get(["public"], { id: dup.resourceId! });
  assert.equal(got.id, ids.travel);
  assert.equal(got.resolvedFrom, dup.resourceId);
  await l.close();
});

test("a rebuild reproduces the same results and invalidates old cursors", async () => {
  const { l, projector, api } = await setup();
  await seed(l);
  await projector.rebuild();
  const before = await api.query(["public"], { q: "agent", limit: 2 });
  assert.ok(before.nextCursor);
  const all = await api.query(["public"], { q: "agent", limit: 50 });
  const genBefore = all.index.generation;
  await api.rebuild();
  const after = await api.query(["public"], { q: "agent", limit: 50 });
  assert.notEqual(after.index.generation, genBefore);
  const strip = (r: typeof all) => r.results.map(({ evidence: { indexed: _i, ...e }, ...rest }) => ({ ...rest, evidence: e }));
  assert.deepEqual(strip(after), strip(all));
  await assert.rejects(api.query(["public"], { q: "agent", limit: 2, cursor: before.nextCursor! }), (e: SearchError) => e.code === "CURSOR_STALE");
  // Rebuilt from scratch: old generation documents are gone.
  const state = await readState(l.db);
  assert.equal(state!.rebuild!.state, "completed");
  assert.equal(state!.activeGen, after.index.generation);
  await l.close();
});

test("organization resources never leak to other viewers: query, totals, coverage, paging, get, related, scores", async () => {
  const { l, projector, api } = await setup();
  const ids = await seed(l);
  await projector.rebuild();
  const pub = await api.query(["public"], { q: "hotel", limit: 50 });
  assert.ok(!pub.results.some((x) => x.id === ids.secret));
  assert.equal(pub.coverage.documents, 4);
  // Page through everything one at a time.
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.query(["public"], { limit: 1, ...(cursor ? { cursor } : {}) });
    seen.push(...page.results.map((x) => x.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(!seen.includes(ids.secret));
  assert.equal(seen.length, 4);
  await assert.rejects(api.get(["public"], { id: ids.secret }), (e: SearchError) => e.code === "NOT_FOUND");
  await assert.rejects(api.related(["public"], { id: ids.secret }), (e: SearchError) => e.code === "NOT_FOUND");
  // The org viewer sees its own resource.
  const org = await api.query(["public", "org:acme"], { q: "hotel" });
  assert.ok(org.results.some((x) => x.id === ids.secret));
  assert.deepEqual((await api.query(["org:acme"], { q: "hotel" })).results.map((x) => x.id), [ids.secret]);
  // Scores seen by the public are computed from public documents only: identical with and without the org document.
  const { l: l2, projector: p2, api: a2 } = await setup();
  const ids2 = await seed(l2);
  await l2.suspend(ids2.secret, ACME, "operator:test");
  await p2.rebuild();
  const pub2 = await a2.query(["public"], { q: "hotel", limit: 50 });
  assert.deepEqual(pub2.results.map((x) => [x.title, x.score]), pub.results.map((x) => [x.title, x.score]));
  // A cursor cannot be replayed under different scopes.
  const p1 = await api.query(["public", "org:acme"], { q: "hotel", limit: 1 });
  await assert.rejects(api.query(["public"], { q: "hotel", limit: 1, cursor: p1.nextCursor! }), (e: SearchError) => e.code === "INVALID_ARGUMENT");
  await l.close();
  await l2.close();
});

test("related follows relationships within the caller's visibility; capabilities carry their providers", async () => {
  const { l, projector, api } = await setup();
  const ids = await seed(l);
  await projector.rebuild();
  const rel = await api.related(["public"], { id: ids.travel, relationship: "implements" });
  assert.deepEqual(rel.related.map((r) => [r.kind, r.direction, r.resource.title]), [["implements", "outgoing", "Hotel search"]]);
  const cap = rel.related[0]!.resource;
  assert.deepEqual(cap.providers.map((p) => p.title), ["Travel Research Agent"]);
  const back = await api.related(["public"], { id: cap.id, direction: "incoming" });
  assert.deepEqual(back.related.map((r) => r.resource.id), [ids.travel]);
  await assert.rejects(api.related(["public"], { id: ids.travel, relationship: "owns" }), (e: SearchError) => e.code === "INVALID_ARGUMENT");
  // Renaming the capability updates the provider's document too.
  await l.observe({
    source: crawler,
    network: "web",
    visibility: { scope: "public" },
    resourceType: "capability",
    identifiers: [{ scheme: "capability-ref", value: "https://travel.example.com/.well-known/agent-card.json#a2a-skill=hotels" }],
    basis: "declared",
    observedAt: "2026-12-03T00:00:00.000Z",
    statements: [{ predicate: "name", value: "Lodging finder" }],
  });
  await projector.tick();
  const r = await api.query(["public"], { q: "lodging", types: ["agent"] });
  assert.deepEqual(r.results.map((x) => x.id), [ids.travel]);
  await l.close();
});

test("evidence distinguishes browser rendering, HTTP retrieval and publisher claims", async () => {
  const { l, projector, api } = await setup();
  const rendered = await l.observe({ ...agent("spa.example.com", "Rendered App", "Only visible after JavaScript runs"), source: browser, resourceType: "website", identifiers: [{ scheme: "url", value: "https://spa.example.com/" }], basis: "extracted" });
  const claimed = await l.observe({ ...agent("pub.example.com", "Published Agent", "Registered by its publisher"), source: publisher });
  await projector.rebuild();
  const r = await api.query(["public"], { q: "rendered" });
  assert.deepEqual(r.results[0]!.evidence.retrieved.methods, ["browser"]);
  const p = await api.query(["public"], { q: "published" });
  assert.equal(p.results[0]!.evidence.publisherClaimed, true);
  assert.deepEqual(p.results[0]!.evidence.retrieved.methods, ["submitted"]);
  const g = await api.get(["public"], { id: rendered.resourceId! });
  assert.ok(g.evidence.retrieved.every((x) => x.retrieval === "browser"));
  const gp = await api.get(["public"], { id: claimed.resourceId! });
  assert.deepEqual(gp.evidence.publisherClaimed, ["publisher:pub_1"]);
  assert.ok(gp.evidence.claimed.length > 0);
  await l.close();
});

test("input errors are specific", async () => {
  const { l, projector, api } = await setup();
  await seed(l);
  await projector.rebuild();
  const bad = async (p: Promise<unknown>, code: string) => assert.rejects(p, (e: SearchError) => e instanceof SearchError && e.code === code);
  await bad(api.query(["public"], { q: "x".repeat(600) }), "INVALID_ARGUMENT");
  await bad(api.query(["public"], { limit: 0 }), "INVALID_ARGUMENT");
  await bad(api.query(["public"], { limit: 51 }), "INVALID_ARGUMENT");
  await bad(api.query(["public"], { types: ["spaceship"] }), "INVALID_ARGUMENT");
  await bad(api.query(["public"], { cursor: "garbage" }), "INVALID_ARGUMENT");
  await bad(api.query([], { q: "x" }), "FORBIDDEN");
  await bad(api.query(["root"], { q: "x" }), "FORBIDDEN");
  await bad(api.discover(["public"], { intent: " " }), "INVALID_ARGUMENT");
  await bad(api.get(["public"], { id: "res_missing" }), "NOT_FOUND");
  await l.close();
});

test("a restart loses no index state: a new process reads the same results without rebuilding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-index-"));
  try {
    const a = await setup(dir);
    await seed(a.l);
    await a.projector.rebuild();
    const before = await a.api.query(["public"], { q: "hotels" });
    await a.projector.release();
    await a.l.close();

    const b = await setup(dir);
    const after = await b.api.query(["public"], { q: "hotels" });
    assert.deepEqual(after.results.map((x) => [x.id, x.score]), before.results.map((x) => [x.id, x.score]));
    assert.equal(after.index.generation, before.index.generation);
    // A second writer cannot take the lease while the first is live.
    const c = new IndexProjector({ ledger: b.l });
    assert.equal(await b.projector.acquire(), true);
    assert.equal(await c.acquire(), false);
    await b.l.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
