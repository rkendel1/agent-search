import { test } from "node:test";
import assert from "node:assert/strict";
import { RANKING_BOUNDS, RANKING_SIGNALS, assuranceOf, evidenceRanking } from "../src/index.js";

const NOW = new Date("2026-12-10T00:00:00Z");
const DAY = 24 * 3600_000;
const fresh = { availability: "available", lastObservedAt: "2026-12-09T00:00:00Z" };

test("ranking: each documented signal applies its factor; ownership and registration are not signals", () => {
  assert.deepEqual(evidenceRanking(fresh, ["self-declared", "unverified"], [], NOW, 30 * DAY), { factor: 1, signals: [] });
  assert.equal(evidenceRanking(fresh, ["ownership-verified", "self-declared"], [], NOW, 30 * DAY).factor, 1, "ownership verification never changes a score");
  assert.equal(evidenceRanking(fresh, ["protocol-verified"], [], NOW, 30 * DAY).factor, RANKING_SIGNALS["verified"]!.factor);
  assert.equal(evidenceRanking(fresh, ["verification-failed"], [], NOW, 30 * DAY).factor, RANKING_SIGNALS["verification-failed"]!.factor);
  assert.equal(evidenceRanking({ ...fresh, availability: "unavailable" }, [], [], NOW, 30 * DAY).factor, RANKING_SIGNALS["unavailable"]!.factor);
  assert.equal(evidenceRanking({ availability: "available", lastObservedAt: "2026-10-01T00:00:00Z" }, [], [], NOW, 30 * DAY).signals[0]!.signal, "stale");
  // A latest failure on the same resource cancels the boost of an older pass.
  const both = evidenceRanking(fresh, ["protocol-verified", "verification-failed"], [], NOW, 30 * DAY);
  assert.deepEqual(both.signals.map((s) => s.signal), ["verification-failed"]);
});

test("ranking: a capability takes signals from its provider when it has none; the factor is bounded", () => {
  const r = evidenceRanking(fresh, ["self-declared"], [{ id: "res_provider", labels: ["protocol-verified"], availability: "available" }], NOW, 30 * DAY);
  assert.deepEqual(r.signals.map((s) => [s.signal, s.via]), [["verified", "res_provider"]]);
  const worst = evidenceRanking({ availability: "unavailable" }, ["verification-failed", "declared-mismatch"], [], NOW, 30 * DAY);
  assert.deepEqual(worst.signals.map((s) => s.signal), ["verification-failed", "declared-mismatch", "unavailable", "stale"]);
  assert.ok(worst.factor >= RANKING_BOUNDS.min && worst.factor < 0.7, `bounded below: ${worst.factor}`);
  assert.ok(evidenceRanking(fresh, ["protocol-verified", "capability-verified"], [], NOW, 30 * DAY).factor <= RANKING_BOUNDS.max, "bounded above");
  for (const s of Object.values(RANKING_SIGNALS)) assert.ok(s.meaning.length > 10, "every signal documents its meaning");
});

test("assurance keeps asserted, observed, verified, stale, conflicting, unavailable and unknown apart", () => {
  const base = { labels: [], declaredBy: [], sourceKinds: [], conflicts: 0, stale: false, availability: "unknown", own: [], providers: [] };
  assert.equal(assuranceOf(base).state, "unknown");
  assert.equal(assuranceOf(base).unknown, true);
  const asserted = assuranceOf({ ...base, declaredBy: ["publisher:pub_1"], sourceKinds: ["publisher"] });
  assert.equal(asserted.state, "publisher-asserted");
  assert.equal(asserted.independentlyObserved, false);
  const observed = assuranceOf({ ...base, declaredBy: ["publisher:pub_1"], sourceKinds: ["publisher", "crawler"] });
  assert.equal(observed.state, "independently-observed");
  const check = { dimension: "protocol" as const, target: "a2a:descriptor", state: "verified", checkedAt: "2026-12-09T00:00:00Z", method: "m", lastVerifiedAt: "2026-12-09T00:00:00Z" };
  const viaProvider = assuranceOf({ ...base, sourceKinds: ["crawler"], providers: [{ id: "res_p", targets: [check] }] });
  assert.equal(viaProvider.state, "independently-verified");
  assert.deepEqual(viaProvider.independentlyVerified?.via, { provider: "res_p" });
  const failed = assuranceOf({ ...base, sourceKinds: ["crawler"], own: [check, { ...check, target: "x", state: "failed" }] });
  assert.equal(failed.state, "independently-observed", "a failing latest check is not 'verified'");
  assert.ok(failed.latestCheckFailed);
  const ownershipOnly = assuranceOf({ ...base, labels: ["ownership-verified"], declaredBy: ["publisher:p"], sourceKinds: ["publisher"] });
  assert.equal(ownershipOnly.state, "publisher-asserted", "ownership is not verification");
  assert.equal(assuranceOf({ ...base, labels: ["declared-mismatch"] }).conflicting, true);
  assert.equal(assuranceOf({ ...base, availability: "unavailable" }).unavailable, true);
});
