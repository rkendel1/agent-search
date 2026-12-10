import { test } from "node:test";
import assert from "node:assert/strict";
import { LedgerError, publisherRef } from "../src/index.js";
import { PUBLIC, agentObservation, crawler, memoryLedger, publisher } from "./helpers.js";

const CARD = "https://travel.example.com/.well-known/agent-card.json";

test("first observation creates a resource; equivalent URL forms attach to it", async () => {
  const ledger = memoryLedger();
  const a = await ledger.observe(agentObservation());
  assert.equal(a.outcome, "created");
  const b = await ledger.observe(
    agentObservation({ identifiers: [{ scheme: "a2a-agent-card", value: "HTTPS://TRAVEL.example.com:443/.well-known/agent-card.json#x" }] }),
  );
  assert.equal(b.outcome, "attached");
  assert.equal(b.resourceId, a.resourceId);
});

test("resource id is opaque: not derived from the URL", async () => {
  const ledger = memoryLedger();
  const { resourceId } = await ledger.observe(agentObservation());
  assert.match(resourceId!, /^res_[0-9a-z]+$/);
  assert.ok(!resourceId!.includes("travel"));
});

test("a resource accumulates identifiers: multiple endpoints resolve to one resource", async () => {
  const ledger = memoryLedger();
  const first = await ledger.observe(agentObservation());
  const second = await ledger.observe(
    agentObservation({
      source: publisher("pub_1"),
      identifiers: [
        { scheme: "a2a-agent-card", value: CARD },
        { scheme: "publisher-ref", value: publisherRef("pub_1", "travel-agent") },
      ],
    }),
  );
  assert.equal(second.resourceId, first.resourceId);
  // The new identifier alone now finds the same resource.
  const found = await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "publisher-ref", value: "pub_1/travel-agent" });
  assert.equal(found, first.resourceId);
  const view = await ledger.describe(first.resourceId!, PUBLIC);
  assert.equal(view.identifiers.length, 2);
});

test("sharing a hostname never merges resources; it only yields a duplicate candidate", async () => {
  const ledger = memoryLedger();
  const a = await ledger.observe(
    agentObservation({
      identifiers: [
        { scheme: "a2a-agent-card", value: "https://agents.example.com/travel/agent-card.json" },
        { scheme: "hostname", value: "agents.example.com" },
      ],
    }),
  );
  const b = await ledger.observe(
    agentObservation({
      identifiers: [
        { scheme: "a2a-agent-card", value: "https://agents.example.com/billing/agent-card.json" },
        { scheme: "hostname", value: "AGENTS.example.com." },
      ],
    }),
  );
  assert.notEqual(a.resourceId, b.resourceId);
  assert.equal(b.duplicateCandidates.length, 1);
  assert.equal(b.duplicateCandidates[0]!.otherResourceId, a.resourceId);
  assert.equal((await ledger.duplicateCandidates(PUBLIC)).length, 1);
});

test("the same URL as different resource types is two resources", async () => {
  const ledger = memoryLedger();
  const url = "https://example.com/";
  const site = await ledger.observe(agentObservation({ resourceType: "website", identifiers: [{ scheme: "url", value: url }] }));
  const org = await ledger.observe(agentObservation({ resourceType: "organization", identifiers: [{ scheme: "url", value: url }] }));
  assert.notEqual(site.resourceId, org.resourceId);
});

test("identifiers matching two resources are a conflict: kept, not attached, not auto-merged", async () => {
  const ledger = memoryLedger();
  const x = await ledger.observe(agentObservation({ identifiers: [{ scheme: "a2a-agent-card", value: "https://x.example/card.json" }] }));
  const y = await ledger.observe(agentObservation({ identifiers: [{ scheme: "mcp-endpoint", value: "https://y.example/mcp" }] }));
  const both = await ledger.observe(
    agentObservation({
      identifiers: [
        { scheme: "a2a-agent-card", value: "https://x.example/card.json" },
        { scheme: "mcp-endpoint", value: "https://y.example/mcp" },
      ],
      statements: [{ predicate: "name", value: "Ambiguous" }],
    }),
  );
  assert.equal(both.outcome, "conflict");
  assert.deepEqual(both.conflictCandidates, [x.resourceId, y.resourceId].sort());
  assert.equal(both.resourceId, undefined);
  // Nothing attached to either resource.
  assert.equal((await ledger.describe(x.resourceId!, PUBLIC)).display.name, "Travel Research Agent");
  assert.equal((await ledger.describe(y.resourceId!, PUBLIC)).display.name, "Travel Research Agent");
  // The observation and its statements are preserved for review.
  const conflicts = await ledger.conflicts(PUBLIC);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]!.statements, [{ predicate: "name", value: "Ambiguous" }]);

  // After an explicit merge, the same observation attaches.
  await ledger.merge(y.resourceId!, x.resourceId!, PUBLIC, "operator:test", "same agent");
  const again = await ledger.observe(
    agentObservation({
      identifiers: [
        { scheme: "a2a-agent-card", value: "https://x.example/card.json" },
        { scheme: "mcp-endpoint", value: "https://y.example/mcp" },
      ],
    }),
  );
  assert.equal(again.outcome, "attached");
  assert.equal(again.resourceId, x.resourceId);
});

test("merge keeps the loser addressable, re-points identifiers and preserves both histories", async () => {
  const ledger = memoryLedger();
  const x = await ledger.observe(agentObservation({ identifiers: [{ scheme: "a2a-agent-card", value: "https://x.example/card.json" }] }));
  const y = await ledger.observe(
    agentObservation({
      source: publisher("pub_y"),
      identifiers: [{ scheme: "mcp-endpoint", value: "https://y.example/mcp" }],
      statements: [{ predicate: "description", value: "from y" }],
    }),
  );
  await ledger.merge(y.resourceId!, x.resourceId!, PUBLIC, "operator:test");

  const viaLoser = await ledger.describe(y.resourceId!, PUBLIC);
  assert.equal(viaLoser.resource.id, x.resourceId);
  assert.equal(viaLoser.resolvedFrom, y.resourceId);
  assert.equal(viaLoser.identifiers.length, 2);
  assert.deepEqual(
    viaLoser.claims.description!.map((c) => c.value).sort(),
    ["Researches destinations and hotels", "from y"],
  );
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "mcp-endpoint", value: "https://y.example/mcp" }), x.resourceId);

  const history = await ledger.history(x.resourceId!, PUBLIC);
  assert.equal(history.observations.length, 2);
  assert.deepEqual(history.events.map((e) => e.kind).sort(), ["absorbed", "created", "created", "merged"]);
});

test("merge refuses different types and self-merge", async () => {
  const ledger = memoryLedger();
  const a = await ledger.observe(agentObservation());
  const b = await ledger.observe(agentObservation({ resourceType: "mcp_server", identifiers: [{ scheme: "mcp-endpoint", value: "https://m.example/mcp" }] }));
  await assert.rejects(ledger.merge(b.resourceId!, a.resourceId!, PUBLIC, "op"), (e: LedgerError) => e.code === "CONFLICT");
  await assert.rejects(ledger.merge(a.resourceId!, a.resourceId!, PUBLIC, "op"), (e: LedgerError) => e.code === "CONFLICT");
});

test("concurrent first observations of the same thing create exactly one resource", async () => {
  const ledger = memoryLedger();
  const results = await Promise.all(Array.from({ length: 12 }, () => ledger.observe(agentObservation())));
  const ids = new Set(results.map((r) => r.resourceId));
  assert.equal(ids.size, 1);
  assert.equal(results.filter((r) => r.outcome === "created").length, 1);
  const history = await ledger.history([...ids][0]!, PUBLIC);
  assert.equal(history.observations.length, 12);
});

test("idempotency key: a replay writes nothing and returns the original result", async () => {
  const ledger = memoryLedger();
  const first = await ledger.observe(agentObservation({ idempotencyKey: "fetch-1" }));
  const replay = await ledger.observe(agentObservation({ idempotencyKey: "fetch-1", statements: [{ predicate: "name", value: "Changed" }] }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.observationId, first.observationId);
  assert.equal((await ledger.describe(first.resourceId!, PUBLIC)).display.name, "Travel Research Agent");
  assert.equal((await ledger.history(first.resourceId!, PUBLIC)).observations.length, 1);
});

test("idempotency keys are scoped: the same key in another scope is a new observation, not a replay of the other scope's", async () => {
  const ledger = memoryLedger();
  const pub = await ledger.observe(agentObservation({ idempotencyKey: "submit-1" }));
  const org = await ledger.observe(agentObservation({ idempotencyKey: "submit-1", visibility: { scope: "organization", organizationId: "acme" } }));
  assert.notEqual(org.replayed, true);
  assert.notEqual(org.observationId, pub.observationId);
  assert.notEqual(org.resourceId, pub.resourceId);
  // The org resource is visible to the org only; the public one is unchanged.
  await assert.rejects(ledger.describe(org.resourceId!, PUBLIC), (e: LedgerError) => e.code === "NOT_FOUND");
  assert.equal((await ledger.history(pub.resourceId!, PUBLIC)).observations.length, 1);
  // Replays within a scope still replay.
  assert.equal((await ledger.observe(agentObservation({ idempotencyKey: "submit-1", visibility: { scope: "organization", organizationId: "acme" } }))).replayed, true);
});

test("invalid observations are refused before anything is written", async () => {
  const ledger = memoryLedger();
  await assert.rejects(
    ledger.observe(agentObservation({ identifiers: [{ scheme: "hostname", value: "example.com" }] })),
    (e: LedgerError) => e.code === "INVALID_INPUT",
  );
  await assert.rejects(
    ledger.observe(agentObservation({ identifiers: [{ scheme: "a2a-agent-card", value: "javascript:alert(1)" }] })),
    (e: LedgerError) => e.code === "INVALID_INPUT",
  );
  await assert.rejects(ledger.observe(agentObservation({ observedAt: "yesterday" })), (e: LedgerError) => e.code === "INVALID_INPUT");
  await assert.rejects(
    ledger.observe(agentObservation({ source: { ...crawler, adapterVersion: "" } })),
    (e: LedgerError) => e.code === "INVALID_INPUT",
  );
  assert.equal((await ledger.conflicts(PUBLIC)).length, 0);
});
