/**
 * The universal resource model.
 *
 * A resource is an identity minted by Search. Everything said about it arrives as
 * attributed statements inside observations, and every deliberate check is a
 * separate verification record. None of these overwrite one another.
 */

export const RESOURCE_TYPES = [
  "document",
  "website",
  "agent",
  "capability",
  "service",
  "api",
  "mcp_server",
  "dataset",
  "organization",
  "publication",
  "place",
  "other",
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

/** Where a resource lives. Kept per record; never inferred across networks. */
export const NETWORKS = ["web", "tor", "private"] as const;
export type Network = (typeof NETWORKS)[number];

/** Who may see a record. Enforced inside every ledger query. */
export type Visibility = { scope: "public" } | { scope: "organization"; organizationId: string };

/** The set of scopes a caller (an API key) is permitted to read. */
export interface Viewer {
  scopes: readonly Visibility[];
}

/**
 * Identifier schemes. Strong schemes may establish identity; weak schemes may only
 * suggest duplicates and never cause two observations to attach to one resource.
 */
export const STRONG_SCHEMES = [
  "url",
  "a2a-agent-card",
  "mcp-endpoint",
  "openapi-document",
  "appport-origin",
  "api-endpoint",
  "did",
  "doi",
  "publisher-ref",
  /** A server name in the official MCP Registry, e.g. "io.github.example/weather". */
  "mcp-registry-name",
  /**
   * A capability declared inside a machine-readable document: the document URL plus a
   * fragment naming it, e.g. ".../agent-card.json#a2a-skill=research". Unlike `url`, the
   * fragment is part of the identity.
   */
  "capability-ref",
  /**
   * A resource as another Search network identifies it: "<network id>/<that network's
   * resource id>". Bound to that network: only an import from it can claim one.
   */
  "federation-ref",
] as const;
export const WEAK_SCHEMES = ["hostname", "name"] as const;
export type StrongScheme = (typeof STRONG_SCHEMES)[number];
export type WeakScheme = (typeof WEAK_SCHEMES)[number];
export type IdentifierScheme = StrongScheme | WeakScheme;

export interface IdentifierInput {
  scheme: IdentifierScheme;
  value: string;
}

export type ResourceStatus = "active" | "retired" | "suspended" | "merged";

export interface ResourceRecord {
  id: string;
  type: ResourceType;
  status: ResourceStatus;
  visibility: Visibility;
  scopeKey: string;
  network: Network;
  /** Set when status is "merged". */
  mergedInto?: string;
  /** Ids of resources merged into this one. Their statements are read through this resource. */
  aliases: string[];
  createdAt: string;
  /** Changes only with lifecycle transitions and merges. */
  updatedAt: string;
}

export interface IdentifierRecord {
  /** Deterministic key: sha256(scope, type, scheme, normalized value). */
  id: string;
  resourceId: string;
  resourceType: ResourceType;
  scheme: IdentifierScheme;
  value: string;
  strength: "strong" | "weak";
  scopeKey: string;
  /** The observation that first introduced this identifier. */
  observationId: string;
  createdAt: string;
}

/** How the source came by the facts. */
export type SourceKind =
  | "publisher" // registered publishing (API, SDK, manifest)
  | "crawler" // our open-discovery crawler
  | "search-provider" // a purchased/third-party discovery provider
  | "directory" // a public agent/API directory
  | "protocol-probe" // read-only protocol introspection (A2A card fetch, MCP tools/list)
  | "operator" // an AppPort Search operator action
  | "federation"; // another Search network, through a registered peer (its descriptions, never its evidence)

export interface SourceRef {
  kind: SourceKind;
  /** Stable id of the source instance, e.g. a publisher id or provider name. */
  id: string;
  /** The adapter/parser that produced the observation. */
  adapter: string;
  adapterVersion: string;
  /** Identifier of the item at the source, e.g. the fetched URL or the provider's result id. */
  originalId?: string;
}

/**
 * How a statement's value was obtained.
 *  - declared:  asserted by the resource's operator/publisher (registration, Agent Card, MCP tools/list content).
 *  - extracted: derived by our parser from content that did not declare it (e.g. HTML title).
 *  - observed:  witnessed by us independent of any claim (status code, latency, content hash).
 */
export type StatementBasis = "declared" | "extracted" | "observed";

export interface Rights {
  /** What we may keep from the retrieved content. */
  retention: "full" | "metadata-only" | "no-store";
  license?: string;
  /** e.g. robots directives observed at retrieval time. */
  directives?: string[];
}

export interface ContentRef {
  /** e.g. "sha256:<hex>". */
  hash: string;
  mediaType?: string;
  bytes?: number;
  /** Where the original bytes are stored, when rights allow. */
  ref?: string;
}

export interface StatementInput {
  /** e.g. "name", "description", "interface", "skill", "input_schema", "http.status". */
  predicate: string;
  value: unknown;
}

export type RelationshipKind =
  | "implements"
  | "exposes"
  | "uses"
  | "belongs_to"
  | "published_by"
  | "describes"
  | "has_documentation"
  | "available_through"
  | "fulfills"
  | "links_to";

export interface RelationshipInput {
  kind: RelationshipKind;
  target: { type: ResourceType; identifiers: IdentifierInput[] };
}

export interface ObservationInput {
  source: SourceRef;
  network: Network;
  visibility: Visibility;
  resourceType: ResourceType;
  identifiers: IdentifierInput[];
  basis: StatementBasis;
  /** When the facts held at the source. */
  observedAt: string;
  /** When we retrieved them (defaults to observedAt). */
  retrievedAt?: string;
  content?: ContentRef;
  rights?: Rights;
  statements?: StatementInput[];
  /** Predicates this source no longer asserts. Recorded as retractions; history is kept. */
  retracts?: string[];
  relationships?: RelationshipInput[];
  /**
   * Makes the observation idempotent: replaying the same key returns the original
   * result and writes nothing.
   */
  idempotencyKey?: string;
  /** The protocol and version of the parsed document, when it has one. */
  protocol?: { name: string; version?: string };
  /** How this observation was reached by discovery, when it was. */
  discovery?: DiscoveryProvenance;
}

export interface DiscoveryProvenance {
  runId?: string;
  taskId?: string;
  /** The discovery rule that produced the retrieval, e.g. "origin-probe:a2a". */
  rule?: string;
  depth?: number;
  /** The URL whose content led to this retrieval. */
  discoveredFrom?: string;
}

export interface RegistrationRecord {
  /** Equal to resourceId: one registration per resource. */
  id: string;
  resourceId: string;
  publisherId: string;
  scopeKey: string;
  registeredAt: string;
  observationId: string;
}

/** One change of a resource's registration. Append-only: a transfer never erases who held it before. */
export interface RegistrationEvent {
  id: string;
  resourceId: string;
  action: "registered" | "transferred";
  publisherId: string;
  fromPublisherId?: string;
  actor: string;
  reason?: string;
  at: string;
  scopeKey: string;
}

export type ObservationOutcome = "created" | "attached" | "conflict";

export interface ObservationRecord {
  id: string;
  outcome: ObservationOutcome;
  /** Absent when outcome is "conflict". */
  resourceId?: string;
  /** Resource ids whose strong identifiers matched, when outcome is "conflict". */
  conflictCandidates?: string[];
  source: SourceRef;
  sourceKey: string;
  network: Network;
  visibility: Visibility;
  scopeKey: string;
  resourceType: ResourceType;
  identifiers: IdentifierInput[];
  /**
   * Strong identifiers the content declared outside the observation's authority. Kept as
   * provenance; they never resolve to, attach to or claim a resource.
   */
  declaredIdentifiers?: IdentifierInput[];
  /** The authority the caller asserted (what it actually retrieved from), when it did. */
  authority?: { origins?: string[]; publisherId?: string; networkId?: string };
  basis: StatementBasis;
  observedAt: string;
  retrievedAt: string;
  recordedAt: string;
  content?: ContentRef;
  rights?: Rights;
  /** The submitted statements, kept verbatim even when nothing was attached. */
  statements: StatementInput[];
  retracts: string[];
  relationships: RelationshipInput[];
  protocol?: { name: string; version?: string };
  discovery?: DiscoveryProvenance;
}

export interface StatementRecord {
  id: string;
  resourceId: string;
  observationId: string;
  predicate: string;
  /** null together with retracted=true records a retraction. */
  value: unknown;
  retracted: boolean;
  basis: StatementBasis;
  source: SourceRef;
  sourceKey: string;
  observedAt: string;
  scopeKey: string;
}

export interface RelationshipRecord {
  id: string;
  from: string;
  to: string;
  kind: RelationshipKind;
  observationId: string;
  basis: StatementBasis;
  sourceKey: string;
  observedAt: string;
  scopeKey: string;
}

/**
 * "provenance": this installation's check of a signature on a record a federation peer sent
 * (Slice 10). It says the network's key signed those bytes, nothing about the resource, so it
 * produces no label and no ranking signal (see LABELLED_DIMENSIONS).
 */
export const VERIFICATION_DIMENSIONS = ["ownership", "endpoint", "protocol", "capability", "corroboration", "provenance"] as const;
/** Dimensions that produce a verification label. */
export const LABELLED_DIMENSIONS = ["ownership", "endpoint", "protocol", "capability", "corroboration"] as const;
export type VerificationDimension = (typeof VERIFICATION_DIMENSIONS)[number];
/**
 * The result of one check.
 *  - verified:     the check passed (the product calls this "passed").
 *  - failed:       the check ran and the subject did not meet it.
 *  - inconclusive: the check could not decide (e.g. robots.txt forbids the retrieval, the destination is refused).
 *  - unavailable:  the subject could not be reached (timeout, network, 5xx). Never a withdrawal.
 *  - unverifiable: Search has no safe way to check this protocol (e.g. MCP tools/list needs a session).
 * "expired" is not stored: it is derived from `expiresAt` at read time.
 */
export const VERIFICATION_OUTCOMES = ["verified", "failed", "inconclusive", "unavailable", "unverifiable"] as const;
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

/** A contract as observed by a check: a stable fingerprint and its parts, for change detection. */
export interface ObservedContract {
  /** e.g. "sha256:<hex>", over the contract's items (statements and relationships, no times). */
  fingerprint: string;
  /** The version the document states (A2A card version, OpenAPI info.version, AppPort application version). */
  version?: string;
  /** The protocol version the document follows (e.g. OpenAPI 3.1.0, A2A 1.0). */
  protocolVersion?: string;
  /** False when part of the contract was not checked (e.g. unresolved remote $ref). */
  complete: boolean;
  /** Item key -> digest; bounded. Lets a reader see which items were added, removed or changed. */
  items?: Record<string, string>;
}

export interface VerificationInput {
  resourceId: string;
  dimension: VerificationDimension;
  /** What was checked within the dimension, e.g. an endpoint URL, a protocol name, a capability name. */
  target?: string;
  outcome: VerificationOutcome;
  /** How it was checked, e.g. "dns-txt", "mcp.tools/list", "http.get". */
  method: string;
  verifier: SourceRef;
  checkedAt: string;
  /** After this time the record no longer counts as current verification. */
  expiresAt?: string;
  /** The evidence behind the decision. Kept verbatim. */
  evidence: { kind: string; digest?: string; ref?: string; data?: unknown };
  /** The protocol the check applied to, when it is protocol-specific. */
  protocol?: { name: string; version?: string };
  /** When the check started (checkedAt is when it completed). */
  startedAt?: string;
  /** Request/correlation id tying the record to the request, run and task that produced it. */
  correlationId?: string;
  /** The contract the check observed, when it observed one. */
  contract?: ObservedContract;
  /** Why a check did not pass, classified; detail is bounded. */
  failure?: { category: string; detail?: string };
  /** The records this decision rests on. Each is in the ledger or the run store, never only here. */
  references?: { observations?: string[]; content?: string; run?: string; task?: string; verifications?: string[] };
}

export interface VerificationRecord extends VerificationInput {
  id: string;
  scopeKey: string;
  recordedAt: string;
  /** Copied from contract.fingerprint so records can be found by it. */
  fingerprint?: string;
}

/**
 * A relationship Search derived from its own evidence (not one a document asserted). Never a
 * merge and never shared ownership: two resources stay two resources.
 *  - same-contract:   both resources' latest passing checks observed the identical contract fingerprint (strength exact).
 *  - shares-endpoint: both resources' recorded interfaces name the same endpoint URL (strength strong).
 */
export const ASSOCIATION_KINDS = ["same-contract", "shares-endpoint"] as const;
export type AssociationKind = (typeof ASSOCIATION_KINDS)[number];

export interface AssociationRecord {
  /** Deterministic: digest(scope, kind, sorted pair). */
  id: string;
  kind: AssociationKind;
  /** The pair, sorted, so (a, b) and (b, a) are one association. */
  a: string;
  b: string;
  scopeKey: string;
  /** exact | strong. Semantics are documented per kind; never a probability. */
  strength: "exact" | "strong";
  /** How Search came to it, e.g. "verification.fingerprint", "verification.endpoint". */
  method: string;
  /** current: the latest evidence still supports it. superseded: it no longer does. disputed: the two are registered to different publishers. */
  status: "current" | "superseded" | "disputed";
  /** The value both share (fingerprint or endpoint URL). */
  basis: string;
  evidence: { verifications: string[] };
  firstObservedAt: string;
  lastObservedAt: string;
  /** Status changes, oldest first, bounded. */
  history: { at: string; status: AssociationRecord["status"]; reason: string }[];
}

export interface LifecycleEvent {
  id: string;
  resourceId: string;
  kind: "created" | "retired" | "suspended" | "reactivated" | "merged" | "absorbed";
  from?: ResourceStatus;
  to: ResourceStatus;
  actor: string;
  reason?: string;
  relatedResourceId?: string;
  at: string;
  scopeKey: string;
}

export interface PublisherInput {
  name: string;
  /** Where the publisher's identity (name, kind) is visible. */
  visibility: Visibility;
  /** An individual developer or an organization. Default individual. */
  kind?: "individual" | "organization";
  /** For an organization: its id, so it may also publish into `org:<organizationId>`. */
  organizationId?: string;
  contact?: string;
  /** The account that authenticates as this publisher (e.g. an AppPort Services tenant id). */
  accountRef?: string;
}

export interface PublisherRecord extends PublisherInput {
  id: string;
  scopeKey: string;
  status: "active" | "suspended";
  createdAt: string;
}

/** One entry of the ledger's change journal: which resources a committed write touched. */
export interface ChangeRecord {
  id: string;
  /** observed | verified | retired | suspended | reactivated | merged */
  kind: string;
  scopeKey: string;
  resourceIds: string[];
  /** The record that caused it (observation, verification or lifecycle event id). */
  cause: string;
  at: string;
}
