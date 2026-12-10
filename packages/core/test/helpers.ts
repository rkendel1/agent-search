import { ResourceLedger, type ObservationInput, type SourceRef, type Viewer } from "../src/index.js";

export const PUBLIC: Viewer = { scopes: [{ scope: "public" }] };
export const ACME: Viewer = { scopes: [{ scope: "public" }, { scope: "organization", organizationId: "acme" }] };
export const ACME_ONLY: Viewer = { scopes: [{ scope: "organization", organizationId: "acme" }] };

export const crawler: SourceRef = { kind: "crawler", id: "web-crawler", adapter: "a2a-card", adapterVersion: "0.1.0" };
export const publisher = (id: string): SourceRef => ({ kind: "publisher", id, adapter: "publish-api", adapterVersion: "1" });

/** A controllable clock so time-dependent behaviour is deterministic. */
export function clock(start = "2026-12-01T00:00:00.000Z") {
  let t = Date.parse(start);
  return {
    now: () => new Date(t),
    advance(ms: number) {
      t += ms;
    },
    iso: () => new Date(t).toISOString(),
  };
}

export function memoryLedger(now?: () => Date) {
  return new ResourceLedger({ path: "memory", namespace: `t${Math.random().toString(36).slice(2)}`, ...(now ? { now } : {}) });
}

export function agentObservation(overrides: Partial<ObservationInput> = {}): ObservationInput {
  return {
    source: crawler,
    network: "web",
    visibility: { scope: "public" },
    resourceType: "agent",
    identifiers: [{ scheme: "a2a-agent-card", value: "https://travel.example.com/.well-known/agent-card.json" }],
    basis: "declared",
    observedAt: "2026-12-01T00:00:00.000Z",
    statements: [
      { predicate: "name", value: "Travel Research Agent" },
      { predicate: "description", value: "Researches destinations and hotels" },
    ],
    ...overrides,
  };
}

/** Record a current origin-ownership proof, as an ownership checker would after a passed challenge. */
export async function prove(ledger: import("../src/index.js").ResourceLedger, publisherId: string, origin = "https://travel.example.com"): Promise<void> {
  await ledger.recordOriginProof({ publisherId, origin, status: "verified", method: "test-fixture", checkedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z", recordedBy: "test" });
}
