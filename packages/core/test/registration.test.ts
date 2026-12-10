import { test } from "node:test";
import assert from "node:assert/strict";
import { LedgerError } from "../src/index.js";
import { PUBLIC, agentObservation, memoryLedger, prove, publisher } from "./helpers.js";

test("requireExisting records nothing when no resource matches", async () => {
  const ledger = memoryLedger();
  await assert.rejects(
    ledger.observe(agentObservation({ basis: "observed", statements: [{ predicate: "retrieval", value: { ok: false } }] }), { requireExisting: true }),
    (e: LedgerError) => e.code === "NOT_FOUND",
  );
  assert.equal(
    await ledger.findByIdentifier(PUBLIC, "agent", { scheme: "a2a-agent-card", value: "https://travel.example.com/.well-known/agent-card.json" }),
    null,
  );
});

test("descriptor availability follows the latest observed retrieval, without implying verification", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation());
  const probe = { kind: "crawler" as const, id: "web-crawler", adapter: "retrieval", adapterVersion: "1" };
  await ledger.observe(
    agentObservation({ source: probe, basis: "observed", observedAt: "2026-12-02T00:00:00.000Z", statements: [{ predicate: "retrieval", value: { ok: true, status: 200 } }] }),
    { requireExisting: true },
  );
  let view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.evidence.descriptor, "available");
  assert.ok(view.evidence.labels.includes("unverified"));
  await ledger.observe(
    agentObservation({ source: probe, basis: "observed", observedAt: "2026-12-03T00:00:00.000Z", statements: [{ predicate: "retrieval", value: { ok: false, category: "not-found", status: 404 } }] }),
    { requireExisting: true },
  );
  view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(view.evidence.descriptor, "unavailable");
  assert.ok(view.evidence.labels.includes("unavailable"));
  // The earlier declaration is still there.
  assert.equal(view.display.name, "Travel Research Agent");
});

test("registration: the first publisher registers; another publisher is refused and nothing is written", async () => {
  const ledger = memoryLedger();
  // Both prove the origin (e.g. a domain that changed hands): the holder rule still decides.
  await prove(ledger, "pub_a");
  await prove(ledger, "pub_b");
  const a = await ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a" });
  assert.equal(a.registered, true);
  assert.equal((await ledger.getRegistration(a.resourceId!, PUBLIC))!.publisherId, "pub_a");

  await assert.rejects(
    ledger.observe(agentObservation({ source: publisher("pub_b"), statements: [{ predicate: "description", value: "hijacked" }] }), { registrant: "pub_b" }),
    (e: LedgerError) => e.code === "FORBIDDEN",
  );
  const view = await ledger.describe(a.resourceId!, PUBLIC);
  assert.ok(!JSON.stringify(view.claims).includes("hijacked"));
  assert.equal((await ledger.history(a.resourceId!, PUBLIC)).observations.length, 1);

  // The registrant may update; another publisher may not retire.
  const upd = await ledger.observe(agentObservation({ source: publisher("pub_a"), observedAt: "2026-12-02T00:00:00.000Z" }), { registrant: "pub_a" });
  assert.equal(upd.outcome, "attached");
  await assert.rejects(ledger.retire(a.resourceId!, PUBLIC, "publisher:pub_b", "x", { registrant: "pub_b" }), (e: LedgerError) => e.code === "FORBIDDEN");
  await ledger.retire(a.resourceId!, PUBLIC, "publisher:pub_a", "discontinued", { registrant: "pub_a" });
});

test("registration of a crawled resource: the first registrant claims it; crawled history stays", async () => {
  const ledger = memoryLedger();
  const crawled = await ledger.observe(agentObservation());
  await prove(ledger, "pub_a");
  const reg = await ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a" });
  assert.equal(reg.resourceId, crawled.resourceId);
  assert.equal(reg.registered, true);
  assert.equal((await ledger.history(crawled.resourceId!, PUBLIC)).observations.length, 2);
});

test("concurrent registrations by two publishers: exactly one wins", async () => {
  for (let round = 0; round < 5; round++) {
    const ledger = memoryLedger();
    await prove(ledger, "pub_a");
    await prove(ledger, "pub_b");
    const results = await Promise.allSettled(
      ["pub_a", "pub_b", "pub_a", "pub_b"].map((p) => ledger.observe(agentObservation({ source: publisher(p) }), { registrant: p })),
    );
    const ok = results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ resourceId?: string }>).value);
    const owner = (await ledger.getRegistration(ok[0]!.resourceId!, PUBLIC))!.publisherId;
    for (const r of results) {
      if (r.status === "rejected") assert.equal((r.reason as LedgerError).code, "FORBIDDEN");
    }
    const { observations } = await ledger.history(ok[0]!.resourceId!, PUBLIC);
    assert.ok(observations.every((o) => o.source.id === owner), "only the winning publisher's observations were recorded");
  }
});

test("merging resources registered by different publishers is refused", async () => {
  const ledger = memoryLedger();
  await prove(ledger, "pub_a");
  await prove(ledger, "pub_b", "https://other.example");
  const a = await ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a" });
  const b = await ledger.observe(
    agentObservation({ source: publisher("pub_b"), identifiers: [{ scheme: "a2a-agent-card", value: "https://other.example/card.json" }] }),
    { registrant: "pub_b" },
  );
  await assert.rejects(ledger.merge(b.resourceId!, a.resourceId!, PUBLIC, "op"), (e: LedgerError) => e.code === "CONFLICT");
});

test("verification with an idempotency key is recorded once", async () => {
  const ledger = memoryLedger();
  const r = await ledger.observe(agentObservation());
  const v = {
    resourceId: r.resourceId!,
    dimension: "protocol" as const,
    target: "appport/1",
    outcome: "verified" as const,
    method: "test",
    verifier: publisher("x"),
    checkedAt: "2026-12-01T00:00:00.000Z",
    evidence: { kind: "test" },
  };
  const [a, b] = await Promise.all([ledger.recordVerification(v, PUBLIC, { idempotencyKey: "k" }), ledger.recordVerification(v, PUBLIC, { idempotencyKey: "k" })]);
  assert.equal(a.id, b.id);
  const view = await ledger.describe(r.resourceId!, PUBLIC);
  assert.equal(Object.keys(view.evidence.dimensions.protocol.targets).length, 1);
});

test("register binds an observed resource to one publisher; transfer moves it explicitly and keeps the history", async () => {
  const ledger = memoryLedger();
  const { resourceId } = await ledger.observe(agentObservation());
  const a = await ledger.createPublisher({ name: "A", visibility: { scope: "public" } });
  const b = await ledger.createPublisher({ name: "B", kind: "organization", organizationId: "b", visibility: { scope: "public" } });
  await prove(ledger, a.id);
  await prove(ledger, b.id);
  const first = await ledger.register(resourceId!, PUBLIC, a.id, `publisher:${a.id}`);
  assert.equal(first.created, true);
  // Idempotent for the holder; refused for anyone else, under concurrency too.
  assert.equal((await ledger.register(resourceId!, PUBLIC, a.id, `publisher:${a.id}`)).created, false);
  await assert.rejects(ledger.register(resourceId!, PUBLIC, b.id, `publisher:${b.id}`), (e: LedgerError) => e.code === "FORBIDDEN");
  // A transfer must name the current holder.
  await assert.rejects(ledger.transferRegistration(resourceId!, PUBLIC, b.id, a.id, "x"), (e: LedgerError) => e.code === "CONFLICT");
  const moved = await ledger.transferRegistration(resourceId!, PUBLIC, a.id, b.id, `publisher:${b.id}`, "sold");
  assert.equal(moved.publisherId, b.id);
  assert.equal((await ledger.getRegistration(resourceId!, PUBLIC))!.publisherId, b.id);
  const history = await ledger.registrationHistory(resourceId!, PUBLIC);
  assert.deepEqual(history.map((e) => [e.action, e.publisherId, e.fromPublisherId ?? null, e.reason ?? null]), [
    ["registered", a.id, null, null],
    ["transferred", b.id, a.id, "sold"],
  ]);
  // An organization publisher needs its organization id.
  await assert.rejects(ledger.createPublisher({ name: "C", kind: "organization", visibility: { scope: "public" } }), (e: LedgerError) => e.code === "INVALID_INPUT");
});

test("concurrent registrations of one resource: exactly one publisher wins", async () => {
  const ledger = memoryLedger();
  const { resourceId } = await ledger.observe(agentObservation());
  const pubs = await Promise.all([1, 2, 3, 4].map((i) => ledger.createPublisher({ name: `P${i}`, visibility: { scope: "public" } })));
  for (const p of pubs) await prove(ledger, p.id);
  const results = await Promise.allSettled(pubs.map((p) => ledger.register(resourceId!, PUBLIC, p.id, `publisher:${p.id}`)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => ((r as PromiseRejectedResult).reason as LedgerError).code === "FORBIDDEN"));
});

test("identity boundary: registering needs a current origin proof; only the publisher itself registers; holding stays compatible", async () => {
  const ledger = memoryLedger();
  const card = { scheme: "a2a-agent-card" as const, value: "https://travel.example.com/.well-known/agent-card.json" };
  const code = (c: string, m: RegExp) => (e: LedgerError) => e.code === c && m.test(e.message);
  // No proof: refused through observe and through register, and nothing is written.
  await assert.rejects(ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a" }), code("FORBIDDEN", /ORIGIN_NOT_PROVEN/));
  const crawled = await ledger.observe(agentObservation());
  await assert.rejects(ledger.register(crawled.resourceId!, PUBLIC, "pub_a", "publisher:pub_a"), code("FORBIDDEN", /ORIGIN_NOT_PROVEN/));
  assert.equal(await ledger.getRegistration(crawled.resourceId!, PUBLIC), null);
  assert.equal((await ledger.history(crawled.resourceId!, PUBLIC)).observations.length, 1);
  // An explicit authority naming an unproven origin is refused, never narrowed.
  await assert.rejects(ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a", authority: { origins: ["https://travel.example.com"], publisherId: "pub_a" } }), code("FORBIDDEN", /ORIGIN_NOT_PROVEN/));
  // A registrant observation must come from that publisher: not a crawler, a federation import or another publisher.
  await prove(ledger, "pub_a");
  await assert.rejects(ledger.observe(agentObservation(), { registrant: "pub_a" }), code("FORBIDDEN", /REGISTRANT_SOURCE/));
  await assert.rejects(ledger.observe(agentObservation({ source: { ...publisher("pub_a"), kind: "federation" } }), { registrant: "pub_a" }), code("FORBIDDEN", /REGISTRANT_SOURCE/));
  await assert.rejects(ledger.observe(agentObservation({ source: publisher("pub_b") }), { registrant: "pub_a" }), code("FORBIDDEN", /REGISTRANT_SOURCE/));
  await assert.rejects(ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a", authority: { networkId: "net_x" } }), code("FORBIDDEN", /NETWORK_REGISTRANT/));
  await assert.rejects(ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a", authority: { publisherId: "pub_b" } }), code("FORBIDDEN", /OTHER_PUBLISHER/));
  // With the proof: registered. A federation-ref-only resource can never be registered.
  const reg = await ledger.observe(agentObservation({ source: publisher("pub_a") }), { registrant: "pub_a" });
  assert.equal(reg.registered, true);
  const fed = await ledger.observe(agentObservation({ source: { ...publisher("per_x"), kind: "federation" }, identifiers: [{ scheme: "federation-ref", value: "net_x/res_1" }] }), { authority: { networkId: "net_x" } });
  await assert.rejects(ledger.register(fed.resourceId!, PUBLIC, "pub_a", "publisher:pub_a"), code("FORBIDDEN", /ORIGIN_NOT_PROVEN/));
  // The proof is revoked: the holder keeps updating what it holds; it cannot acquire anything new there.
  await ledger.recordOriginProof({ publisherId: "pub_a", origin: "https://travel.example.com", status: "revoked", method: "operator", checkedAt: "2026-12-02T00:00:00.000Z", recordedBy: "test", reason: "domain sold" });
  const upd = await ledger.observe(agentObservation({ source: publisher("pub_a"), identifiers: [card], observedAt: "2026-12-03T00:00:00.000Z" }), { registrant: "pub_a" });
  assert.equal(upd.resourceId, reg.resourceId);
  await assert.rejects(
    ledger.observe(agentObservation({ source: publisher("pub_a"), identifiers: [{ scheme: "a2a-agent-card", value: "https://travel.example.com/other/agent-card.json" }] }), { registrant: "pub_a" }),
    code("FORBIDDEN", /ORIGIN_NOT_PROVEN/),
  );
  // The proof history is kept.
  const proof = await ledger.originProof("pub_a", "https://travel.example.com");
  assert.deepEqual(proof!.history.map((h) => h.status), ["verified", "revoked"]);
  // A publisher's own namespace needs no origin proof.
  const own = await ledger.observe(agentObservation({ source: publisher("pub_c"), identifiers: [{ scheme: "publisher-ref", value: "pub_c/agent" }] }), { registrant: "pub_c" });
  assert.equal(own.registered, true);
});
