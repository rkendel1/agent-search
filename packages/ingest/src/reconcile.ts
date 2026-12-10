import { LedgerError, type IdentifierInput, type ResourceLedger, type ResourceType, type Viewer } from "@appport/search-core";

/**
 * What a document advertises decides which of its capabilities are current.
 *
 * When a complete document (an Agent Card, an OpenAPI document, a full MCP `tools/list`) no longer
 * lists a capability that the same source listed before, that capability is retired: it stays in
 * the ledger with its whole history, and discovery stops returning it by default. When a later
 * document lists it again, it is reactivated, but only if this same actor retired it for this
 * reason. A resource retired by an operator, by its registrant, or for another reason is left alone.
 *
 * Nothing is retired from a partial document (a page, or a list cut at a limit): its adapter does
 * not mark it complete. The crawler never retires a resource a publisher registered.
 */

export const DOCUMENT_RETIRE_PREFIX = "document:";

const ADVERTISES = new Set(["exposes", "implements"]);

export interface ReconcileTarget {
  resourceType: ResourceType;
  identifiers: IdentifierInput[];
}

/** The capabilities a resource currently advertises through edges asserted by one source. */
export async function advertisedBy(ledger: ResourceLedger, viewer: Viewer, target: ReconcileTarget, sourceKey: string): Promise<{ resourceId?: string; ids: Set<string> }> {
  const resourceId = await findAny(ledger, viewer, target);
  if (!resourceId) return { ids: new Set() };
  const view = await ledger.describe(resourceId, viewer).catch(() => null);
  if (!view) return { resourceId, ids: new Set() };
  return { resourceId, ids: new Set(view.relationships.outgoing.filter((r) => ADVERTISES.has(r.kind) && r.sourceKey === sourceKey).map((r) => r.to)) };
}

async function findAny(ledger: ResourceLedger, viewer: Viewer, target: ReconcileTarget): Promise<string | undefined> {
  for (const identifier of target.identifiers) {
    const id = await ledger.findByIdentifier(viewer, target.resourceType, identifier);
    if (id) return id;
  }
  return undefined;
}

export interface ReconcileOptions {
  ledger: ResourceLedger;
  viewer: Viewer;
  target: ReconcileTarget;
  sourceKey: string;
  /** What the source advertised before this document was recorded. */
  before: Set<string>;
  /** The lifecycle actor: the crawler id, or `publisher:<id>`. */
  actor: string;
  /** Set for a publisher submission: transitions are made as that registrant. */
  registrant?: string;
  /** The document, named in the reason. */
  document: string;
  at: string;
}

export interface ReconcileResult {
  retired: string[];
  reactivated: string[];
  /** Capabilities that were not changed, with the reason. */
  skipped: { id: string; reason: string }[];
}

export async function reconcileAdvertised(o: ReconcileOptions): Promise<ReconcileResult> {
  const result: ReconcileResult = { retired: [], reactivated: [], skipped: [] };
  const { ids: after } = await advertisedBy(o.ledger, o.viewer, o.target, o.sourceKey);
  const registrant = o.registrant ? { registrant: o.registrant } : {};
  for (const id of o.before) {
    if (after.has(id)) continue;
    const view = await o.ledger.describe(id, o.viewer).catch(() => null);
    if (!view || view.resource.status !== "active") continue;
    if (!o.registrant) {
      const registration = await o.ledger.getRegistration(id, o.viewer).catch(() => null);
      if (registration) {
        result.skipped.push({ id, reason: "registered by a publisher; only its registrant retires it" });
        continue;
      }
    }
    try {
      await o.ledger.retire(id, o.viewer, o.actor, `${DOCUMENT_RETIRE_PREFIX} no longer listed in ${o.document} (checked ${o.at})`, registrant);
      result.retired.push(id);
    } catch (error) {
      if (error instanceof LedgerError && (error.code === "FORBIDDEN" || error.code === "NOT_FOUND" || error.code === "INVALID_INPUT")) {
        result.skipped.push({ id, reason: error.message.slice(0, 200) });
        continue;
      }
      throw error;
    }
  }
  for (const id of after) {
    const { events } = await o.ledger.history(id, o.viewer);
    const last = events.at(-1);
    if (last?.to !== "retired" || last.actor !== o.actor || !last.reason?.startsWith(DOCUMENT_RETIRE_PREFIX)) continue;
    try {
      await o.ledger.reactivate(id, o.viewer, o.actor, `${DOCUMENT_RETIRE_PREFIX} listed again in ${o.document} (checked ${o.at})`, registrant);
      result.reactivated.push(id);
    } catch (error) {
      if (error instanceof LedgerError) {
        result.skipped.push({ id, reason: error.message.slice(0, 200) });
        continue;
      }
      throw error;
    }
  }
  return result;
}
