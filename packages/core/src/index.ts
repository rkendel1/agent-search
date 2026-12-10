export * from "./model.js";
export {
  InvalidIdentifierError,
  authorityKeys,
  identifierAuthority,
  identifierKey,
  withinAuthority,
  type Authority,
  isStrong,
  normalizeIdentifier,
  normalizeIdentifiers,
  normalizeUrl,
  scopeKeyOf,
  visibilityOfScope,
} from "./identifiers.js";
export { VERIFICATION_LABELS, summarizeEvidence, type DimensionState, type DimensionSummary, type EvidenceSummary, type TargetState } from "./evidence.js";
export {
  LedgerError,
  ResourceLedger,
  type Claim,
  type DuplicateCandidate,
  type LedgerErrorCode,
  type LedgerOptions,
  type OriginProofRecord,
  type ObserveOptions,
  type ObserveResult,
  type ResourceView,
} from "./ledger.js";

/** The `publisher-ref` identifier value for a publisher's own id for a resource. */
export function publisherRef(publisherId: string, localId: string): string {
  if (!publisherId || !localId) throw new Error("publisherId and localId are required");
  return `${publisherId}/${localId}`;
}
