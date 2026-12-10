import type { DiscoveryProvenance, Network, ObservationInput, ResourceType, SourceKind, IdentifierInput, Visibility } from "@appport/search-core";

/**
 * The adapter contract. Adapters are pure: they turn one document (bytes plus where it
 * came from) into normalized observations and proposed follow-ups. They perform no
 * network access, write nothing, and cannot schedule work: follow-ups are proposals
 * that the pipeline accepts only through an approved discovery rule and budget.
 */

export interface DocumentContext {
  /** The URL the document was obtained from (final URL after redirects), if any. */
  url?: string;
  network: Network;
  visibility: Visibility;
  /** When the document was retrieved or submitted. */
  observedAt: string;
  /** Who stands behind the document: a crawler retrieval or a publisher submission. */
  origin: { kind: "retrieved"; sourceKind: SourceKind; sourceId: string } | { kind: "submitted"; publisherId: string };
  /** Content reference, when the bytes were hashed (and stored, where allowed). */
  content?: { hash: string; mediaType?: string; bytes?: number; ref?: string };
  discovery?: DiscoveryProvenance;
  /** Media type reported by the server or submitter. */
  mediaType?: string;
}

export type FindingSeverity = "error" | "warning" | "info";

export interface Finding {
  severity: FindingSeverity;
  code: string;
  message: string;
  /** JSON-pointer-ish location in the document. */
  path?: string;
}

/** Follow-up retrieval kinds an adapter may propose. The pipeline decides. */
export type FollowUpRule = "openapi-document" | "mcp-registry-page" | "a2a-card-legacy";

export interface FollowUp {
  rule: FollowUpRule;
  url: string;
  reason: string;
}

export interface AdapterObservation {
  input: ObservationInput;
  /** Attach only to an existing resource (e.g. a registry tombstone); never create one. */
  requireExisting?: boolean;
}

export interface AdapterOutput {
  /** "parsed": observations are meaningful. "invalid": the document was rejected; nothing should be recorded from it. */
  status: "parsed" | "invalid" | "empty";
  protocol?: { name: string; version?: string };
  observations: AdapterObservation[];
  /** The resource the document primarily describes, for retrieval/availability evidence. */
  primary?: { resourceType: ResourceType; identifiers: IdentifierInput[] };
  /**
   * True only when the document lists every capability its primary resource advertises (not a
   * page, not cut at a limit). Only then may capabilities missing from it be retired.
   */
  complete?: boolean;
  followUps: FollowUp[];
  findings: Finding[];
}

export interface DocumentAdapter {
  readonly id: string;
  readonly version: string;
  /** Media types this adapter will parse. */
  readonly accept: readonly string[];
  /** Whether original documents of this kind may be retained as evidence by default. */
  readonly retainOriginal: boolean;
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput;
}
