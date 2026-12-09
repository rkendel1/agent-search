import { test } from "node:test";
import assert from "node:assert/strict";
import { LedgerError, ResourceLedger } from "../src/index.js";
import { ACME, ACME_ONLY, PUBLIC, agentObservation, clock, crawler, memoryLedger, publisher } from "./helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const probe = { kind: "protocol-probe" as const, id: "probe", adapter: "mcp", adapterVersion: "0.1.0" };

test("a new observation never overwrites history; point-in-time reads see the past", async () => {
  const ledger = memoryLedger();
  const v1 = await ledger.observe(agentObservation({ observedAt: "2026-12-01T00:00:00.000Z" }));
  await ledger.observe(
    agentObservation({ observedAt: "2026-12-05T00:00:00.000Z", statements: [{ predicate: "description", value: "Now also books flights" }] }),
  );
  const now = await ledger.describe(v1.resourceId!, PUBLIC, { at: "2026-12-06T00:00:00.000Z" });
  assert.equal(now.display.description, "Now also books flights");
  // Name was not restated; the source's earlier name claim still stands.
  assert.equal(now.display.name, "Travel Research Agent");
  const then = await ledger.describe(v1.resourceId!, PUBLIC, { at: "2026-12-02T00:00:00.000Z" });
  assert.equal(then.display.description, "Researches destinations and hotels");
  assert.equal((await ledger.history(v1.resourceId!, PUBLIC)).observations.length, 2);
});

test("out-of-order arrival: an older observation does not displace a newer claim", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation({ observedAt: "2026-12-05T00:00:00.000Z", statements: [{ predicate: "name", value: "New" }] }));
  await ledger.observe(agentObservation({ observedAt: "2026-12-01T00:00:00.000Z", statements: [{ predicate: "name", value: "Old" }] }));
  const view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.display.name, "New");
  assert.equal(view.lastObservedAt, "2026-12-05T00:00:00.000Z");
});

test("explicit retraction ends a source's claim but keeps the statement in history", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation());
  await ledger.observe(agentObservation({ observedAt: "2026-12-03T00:00:00.000Z", statements: [], retracts: ["description"] }));
  const view = await ledger.describe(r.resourceId!, PUBLIC, { at: "2026-12-04T00:00:00.000Z" });
  assert.equal(view.claims.description, undefined);
  const before = await ledger.describe(r.resourceId!, PUBLIC, { at: "2026-12-02T00:00:00.000Z" });
  assert.equal(before.display.description, "Researches destinations and hotels");
});

test("conflicting descriptions from two sources are kept side by side with attribution", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation());
  await ledger.observe(
    agentObservation({
      source: publisher("pub_1"),
      observedAt: "2026-11-01T00:00:00.000Z",
      statements: [{ predicate: "description", value: "Official: travel research for Japan" }],
    }),
  );
  let view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.claims.description!.length, 2);
  assert.deepEqual(view.claims.description!.map((c) => c.sourceKey).sort(), ["crawler:web-crawler", "publisher:pub_1"]);
  // Without ownership verification the more recent declaration displays.
  assert.equal(view.display.description, "Researches destinations and hotels");

  // Once the publisher's ownership is verified, its declaration takes display precedence. Both remain.
  await ledger.recordVerification(
    {
      resourceId: r.resourceId!,
      dimension: "ownership",
      target: "publisher:pub_1",
      outcome: "verified",
      method: "well-known-token",
      verifier: probe,
      checkedAt: "2026-12-01T12:00:00.000Z",
      evidence: { kind: "http-response", digest: "sha256:abc" },
    },
    PUBLIC,
  );
  view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.display.description, "Official: travel research for Japan");
  assert.equal(view.claims.description!.length, 2);
  assert.ok(view.evidence.labels.includes("ownership-verified"));
});

test("declared, observed and verified are separate facts; endpoint verified does not imply capability verified", async () => {
  const c = clock("2026-12-10T00:00:00.000Z");
  const ledger = memoryLedger(c.now);
  const r = await ledger.observe(
    agentObservation({
      resourceType: "mcp_server",
      identifiers: [{ scheme: "mcp-endpoint", value: "https://hotels.example/mcp" }],
      statements: [{ predicate: "tool", value: { name: "check_availability" } }],
    }),
  );
  let view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.deepEqual(view.evidence.labels, ["self-declared", "unverified"]);

  await ledger.observe(
    agentObservation({
      resourceType: "mcp_server",
      source: probe,
      basis: "observed",
      identifiers: [{ scheme: "mcp-endpoint", value: "https://hotels.example/mcp" }],
      statements: [{ predicate: "latency_ms", value: 140 }],
    }),
  );
  await ledger.recordVerification(
    {
      resourceId: r.resourceId!,
      dimension: "endpoint",
      target: "https://hotels.example/mcp",
      outcome: "verified",
      method: "mcp.initialize",
      verifier: probe,
      checkedAt: "2026-12-09T00:00:00.000Z",
      expiresAt: "2026-12-16T00:00:00.000Z",
      evidence: { kind: "mcp-initialize-response", digest: "sha256:def" },
    },
    PUBLIC,
  );
  view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.claims.latency_ms![0]!.basis, "observed");
  assert.equal(view.claims.tool![0]!.basis, "declared");
  assert.ok(view.evidence.labels.includes("endpoint-verified"));
  assert.ok(!view.evidence.labels.includes("capability-verified"));
  assert.equal(view.evidence.dimensions.capability.state, "unverified");
  assert.equal(view.evidence.availability, "available");

  // Verification expires.
  c.advance(10 * 24 * 3600 * 1000);
  view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.evidence.dimensions.endpoint.state, "expired");
  assert.ok(view.evidence.labels.includes("unverified"));
});

test("a later failed endpoint check makes a resource unavailable; earlier evidence is kept", async () => {
  const ledger = memoryLedger(clock("2026-12-10T00:00:00.000Z").now);
  const r = await ledger.observe(agentObservation());
  const base = { resourceId: r.resourceId!, dimension: "endpoint" as const, target: "https://travel.example.com/a2a", method: "http.get", verifier: probe };
  await ledger.recordVerification({ ...base, outcome: "verified", checkedAt: "2026-12-01T00:00:00.000Z", evidence: { kind: "http", data: { status: 200 } } }, PUBLIC);
  await ledger.recordVerification({ ...base, outcome: "failed", checkedAt: "2026-12-02T00:00:00.000Z", evidence: { kind: "http", data: { error: "ECONNREFUSED" } } }, PUBLIC);
  const view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.evidence.availability, "unavailable");
  assert.ok(view.evidence.labels.includes("unavailable"));
  const earlier = await ledger.describe(r.resourceId!, PUBLIC, { at: "2026-12-01T12:00:00.000Z" });
  assert.equal(earlier.evidence.availability, "available");
});

test("private resources are invisible outside their organization and never share identity with public ones", async () => {
  const ledger = memoryLedger();
  const priv = await ledger.observe(
    agentObservation({
      visibility: { scope: "organization", organizationId: "acme" },
      network: "private",
      statements: [{ predicate: "name", value: "Acme internal travel desk" }],
    }),
  );
  const pub = await ledger.observe(agentObservation());
  assert.notEqual(priv.resourceId, pub.resourceId);

  await assert.rejects(ledger.describe(priv.resourceId!, PUBLIC), (e: LedgerError) => e.code === "NOT_FOUND");
  await assert.rejects(ledger.history(priv.resourceId!, PUBLIC), (e: LedgerError) => e.code === "NOT_FOUND");
  const card = { scheme: "a2a-agent-card" as const, value: "https://travel.example.com/.well-known/agent-card.json" };
  assert.equal(await ledger.findByIdentifier(PUBLIC, "agent", card), pub.resourceId);
  assert.equal(await ledger.findByIdentifier(ACME_ONLY, "agent", card), priv.resourceId);
  assert.equal((await ledger.describe(priv.resourceId!, ACME)).display.name, "Acme internal travel desk");

  // Another organization cannot verify, retire or merge it either.
  const other = { scopes: [{ scope: "organization" as const, organizationId: "globex" }] };
  await assert.rejects(ledger.retire(priv.resourceId!, other, "x"), (e: LedgerError) => e.code === "NOT_FOUND");
  await assert.rejects(ledger.merge(priv.resourceId!, pub.resourceId!, ACME, "x"), (e: LedgerError) => e.code === "CONFLICT");
});

test("relationships carry provenance; an unknown target is created and later attached to by its own observation", async () => {
  const ledger = memoryLedger();
  const agent = await ledger.observe(
    agentObservation({
      relationships: [{ kind: "uses", target: { type: "mcp_server", identifiers: [{ scheme: "mcp-endpoint", value: "https://hotels.example/mcp" }] } }],
    }),
  );
  assert.equal(agent.relationships.length, 1);
  assert.equal(agent.relationships[0]!.targetCreated, true);
  const serverId = agent.relationships[0]!.to;

  const server = await ledger.observe(
    agentObservation({
      resourceType: "mcp_server",
      source: probe,
      basis: "declared",
      identifiers: [{ scheme: "mcp-endpoint", value: "https://hotels.example/mcp/" }],
      statements: [{ predicate: "name", value: "Hotel inventory" }],
    }),
  );
  // Note the trailing slash: a different path, therefore a different endpoint and resource.
  assert.notEqual(server.resourceId, serverId);

  const exact = await ledger.observe(
    agentObservation({ resourceType: "mcp_server", source: probe, identifiers: [{ scheme: "mcp-endpoint", value: "https://hotels.example/mcp" }] }),
  );
  assert.equal(exact.resourceId, serverId);
  const view = await ledger.describe(serverId, PUBLIC);
  assert.equal(view.relationships.incoming.length, 1);
  assert.equal(view.relationships.incoming[0]!.from, agent.resourceId);
  assert.equal(view.relationships.incoming[0]!.sourceKey, "crawler:web-crawler");
  // A target created from a reference was not itself observed until its own observation.
  assert.ok(view.lastObservedAt);
});

test("lifecycle: retired resources stay retired when re-crawled; transitions are evented; invalid ones refused", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation());
  await ledger.retire(r.resourceId!, PUBLIC, "publisher:pub_1", "discontinued");
  const again = await ledger.observe(agentObservation({ observedAt: "2026-12-08T00:00:00.000Z" }));
  assert.equal(again.resourceId, r.resourceId);
  let view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.resource.status, "retired");
  assert.ok(view.evidence.labels.includes("retired"));

  await ledger.suspend(r.resourceId!, PUBLIC, "operator:trust", "reported impersonation");
  view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.ok(view.evidence.labels.includes("suspended"));
  await assert.rejects(ledger.suspend(r.resourceId!, PUBLIC, "op"), (e: LedgerError) => e.code === "CONFLICT");
  await ledger.reactivate(r.resourceId!, PUBLIC, "operator:trust", "cleared");

  const { events } = await ledger.history(r.resourceId!, PUBLIC);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["created", "retired", "suspended", "reactivated"],
  );
  assert.equal(events[2]!.reason, "reported impersonation");
});

test("publishers are records in a scope; private publishers are not visible publicly", async () => {
  const ledger = memoryLedger();
  const pub = await ledger.createPublisher({ name: "Example Travel Co", visibility: { scope: "public" } });
  assert.equal((await ledger.getPublisher(pub.id, PUBLIC)).name, "Example Travel Co");
  const priv = await ledger.createPublisher({ name: "Acme IT", visibility: { scope: "organization", organizationId: "acme" } });
  await assert.rejects(ledger.getPublisher(priv.id, PUBLIC), (e: LedgerError) => e.code === "NOT_FOUND");
});

test("the ledger is durable: a file-backed ledger survives reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-ledger-"));
  try {
    const one = new ResourceLedger({ path: dir });
    const r = await one.observe(agentObservation({ source: crawler }));
    await one.close();
    const two = new ResourceLedger({ path: dir });
    const view = await two.describe(r.resourceId!, PUBLIC);
    assert.equal(view.display.name, "Travel Research Agent");
    const again = await two.observe(agentObservation());
    assert.equal(again.outcome, "attached");
    await two.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
