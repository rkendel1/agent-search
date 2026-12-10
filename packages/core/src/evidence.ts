import {
  VERIFICATION_DIMENSIONS,
  LABELLED_DIMENSIONS,
  type ResourceStatus,
  type StatementRecord,
  type VerificationDimension,
  type VerificationRecord,
} from "./model.js";

export type TargetState = "verified" | "failed" | "expired" | "unverifiable" | "inconclusive" | "unavailable";
export type DimensionState = TargetState | "mixed" | "unverified";

export interface DimensionSummary {
  state: DimensionState;
  /** Latest record per checked target. A target is what was checked within the dimension. */
  targets: Record<string, { state: TargetState; checkedAt: string; method: string; verificationId: string; expiresAt?: string; lastVerifiedAt?: string }>;
}

/**
 * Evidence about a resource, kept independent of relevance.
 *
 * `labels` uses the product vocabulary: self-declared, ownership-verified,
 * endpoint-verified, protocol-verified, capability-verified,
 * independently-corroborated, unverified, verification-failed, declared-mismatch, unavailable,
 * suspended, retired.
 */
export interface EvidenceSummary {
  declared: boolean;
  /** Source keys with a current declared statement. */
  declaredBy: string[];
  /** Source keys whose ownership of the resource is currently verified (ownership target = source key). */
  verifiedOwners: string[];
  dimensions: Record<VerificationDimension, DimensionSummary>;
  /**
   * Whether the resource's descriptor (Agent Card, OpenAPI document, manifest...) was
   * retrievable at the latest attempt, from observed `retrieval` statements. Not verification.
   */
  descriptor: "available" | "unavailable" | "unknown";
  /** Endpoint verification decides when present; otherwise the descriptor's retrievability. */
  availability: "available" | "unavailable" | "unknown";
  status: ResourceStatus;
  labels: string[];
}

export const VERIFICATION_LABELS: Readonly<Record<(typeof LABELLED_DIMENSIONS)[number], string>> = {
  ownership: "ownership-verified",
  endpoint: "endpoint-verified",
  protocol: "protocol-verified",
  capability: "capability-verified",
  corroboration: "independently-corroborated",
};

export function summarizeEvidence(input: {
  status: ResourceStatus;
  statements: readonly StatementRecord[];
  verifications: readonly VerificationRecord[];
  /** ISO time the summary describes; expiry is evaluated against it. */
  at: string;
}): EvidenceSummary {
  // Current declared claims: latest statement per (predicate, source) that is not a retraction.
  const latest = new Map<string, StatementRecord>();
  for (const s of [...input.statements].sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id))) {
    latest.set(`${s.predicate}\u0000${s.sourceKey}`, s);
  }
  const declaredBy = [...new Set([...latest.values()].filter((s) => !s.retracted && s.basis === "declared").map((s) => s.sourceKey))].sort();

  const dimensions = {} as Record<VerificationDimension, DimensionSummary>;
  const ordered = [...input.verifications].sort((a, b) => a.checkedAt.localeCompare(b.checkedAt) || a.id.localeCompare(b.id));
  for (const dimension of VERIFICATION_DIMENSIONS) {
    const targets: DimensionSummary["targets"] = {};
    const lastVerified = new Map<string, string>();
    for (const v of ordered.filter((r) => r.dimension === dimension)) {
      const expired = v.outcome === "verified" && v.expiresAt !== undefined && v.expiresAt <= input.at;
      const key = v.target ?? "*";
      if (v.outcome === "verified") lastVerified.set(key, v.checkedAt);
      targets[key] = {
        state: expired ? "expired" : v.outcome,
        checkedAt: v.checkedAt,
        method: v.method,
        verificationId: v.id,
        ...(v.expiresAt ? { expiresAt: v.expiresAt } : {}),
        // The latest record decides the state; the last pass stays visible after a later failure.
        ...(lastVerified.has(key) ? { lastVerifiedAt: lastVerified.get(key)! } : {}),
      };
    }
    const states = new Set(Object.values(targets).map((t) => t.state));
    let state: DimensionState;
    if (states.size === 0) state = "unverified";
    else if (states.size === 1) state = [...states][0]!;
    else state = "mixed";
    dimensions[dimension] = { state, targets };
  }

  const verifiedOwners = Object.entries(dimensions.ownership.targets)
    .filter(([, t]) => t.state === "verified")
    .map(([target]) => target)
    .sort();

  // Latest observed retrieval of the descriptor, from any source.
  const retrievals = input.statements
    .filter((s) => s.predicate === "retrieval" && s.basis === "observed" && !s.retracted && s.value && typeof s.value === "object")
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id));
  const lastRetrieval = retrievals.at(-1)?.value as { ok?: unknown } | undefined;
  const descriptor: EvidenceSummary["descriptor"] = !lastRetrieval ? "unknown" : lastRetrieval.ok === true ? "available" : "unavailable";

  const endpointStates = Object.values(dimensions.endpoint.targets);
  const availability: EvidenceSummary["availability"] =
    endpointStates.length === 0
      ? descriptor
      : endpointStates.some((t) => t.state === "verified")
        ? "available"
        : endpointStates.every((t) => t.state === "failed")
          ? "unavailable"
          : "unknown";

  const labels: string[] = [];
  if (declaredBy.length > 0) labels.push("self-declared");
  for (const d of LABELLED_DIMENSIONS) {
    const s = dimensions[d];
    if (Object.values(s.targets).some((t) => t.state === "verified")) labels.push(VERIFICATION_LABELS[d]);
  }
  if (!LABELLED_DIMENSIONS.some((d) => labels.includes(VERIFICATION_LABELS[d]))) labels.push("unverified");
  // A check of the published contract that ran and did not pass, at its latest attempt.
  const failedTargets = (["protocol", "capability"] as const).flatMap((d) => Object.entries(dimensions[d].targets).filter(([, t]) => t.state === "failed").map(([target]) => target));
  if (failedTargets.some((t) => !t.endsWith(":declared-consistency"))) labels.push("verification-failed");
  // The registered publisher's submission differs from what Search retrieved (a separate question).
  if (failedTargets.some((t) => t.endsWith(":declared-consistency"))) labels.push("declared-mismatch");
  if (availability === "unavailable") labels.push("unavailable");
  if (input.status === "suspended") labels.push("suspended");
  if (input.status === "retired") labels.push("retired");

  return { declared: declaredBy.length > 0, declaredBy, verifiedOwners, dimensions, descriptor, availability, status: input.status, labels };
}
