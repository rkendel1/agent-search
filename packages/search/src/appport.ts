import { canonicalize, capabilityDigest, type AppPortManifest } from "@appport/protocol";
import type { CapabilityView } from "./client.js";

/**
 * Helpers for continuing from a Search result into AppPort. Pure functions: they connect to
 * nothing and invoke nothing. Connecting, authorizing and invoking are done by the developer
 * with AppPort's own packages (`@appport/client`, a transport such as `@appport/transport-http`,
 * and the application's authority for grants).
 *
 *   const view = await search.capability(id);
 *   const target = appportTarget(view);                       // where and what
 *   const app = await AppPort.discover({ origin: target.origin, transports: { http: createHttpTransport } });
 *   const report = compareContract(view, await app.load());   // is Search's record still the live contract?
 *   await app.call(target.capability, input, { invocation: { grantRef } });
 */

export interface AppPortTarget {
  origin: string;
  applicationId?: string;
  capability: string;
  version?: string | number;
  /** The capability digest Search recorded, from a reference AppPort verified. */
  digest?: string;
}

/** Where a capability lives in AppPort terms, or an error saying why it cannot be reached through AppPort. */
export function appportTarget(view: CapabilityView): AppPortTarget {
  if (view.next.via !== "appport" || !("target" in view.next)) throw new Error(`not an AppPort capability: ${view.next.reason}`);
  return { ...view.next.target };
}

export type ContractComparison =
  | { status: "match"; live: { applicationId: string; applicationVersion: string; digest: string }; recorded: { digest: string } }
  | { status: "changed"; live: { applicationId: string; applicationVersion: string; digest: string }; recorded: { digest?: string }; differences: string[] }
  | { status: "missing"; live: { applicationId: string; applicationVersion: string }; differences: string[] }
  | { status: "unknown"; reason: string };

/**
 * Compare Search's record of a capability with the application's live manifest (from
 * `AppPortClient.load()`). Digests are AppPort's own (`capabilityDigest`); when they differ,
 * the parts that changed are named. A difference is reported, never repaired: Search's record
 * changes only when the operator re-ingests the origin, and its history is kept.
 */
export function compareContract(view: CapabilityView, manifest: AppPortManifest): ContractComparison {
  let target: AppPortTarget;
  try {
    target = appportTarget(view);
  } catch (e) {
    return { status: "unknown", reason: (e as Error).message };
  }
  const live = { applicationId: manifest.application.id, applicationVersion: manifest.application.version };
  const version = typeof target.version === "number" ? target.version : Number(target.version);
  if (target.applicationId && target.applicationId !== manifest.application.id) {
    return { status: "missing", live, differences: [`the live application is ${manifest.application.id}, not ${target.applicationId}`] };
  }
  const entry = manifest.capabilities.find((c) => c.name === target.capability);
  const def = entry?.definitions.find((d) => d.version === version);
  if (!entry || !def) {
    return { status: "missing", live, differences: [entry ? `version ${version} of ${target.capability} is no longer offered (live: ${entry.versions.join(", ")})` : `${target.capability} is not in the live manifest`] };
  }
  const digest = capabilityDigest(manifest, target.capability, version)!;
  if (target.digest && digest === target.digest) return { status: "match", live: { ...live, digest }, recorded: { digest: target.digest } };
  const same = (a: unknown, b: unknown) => canonicalize(a ?? null) === canonicalize(b ?? null);
  const differences: string[] = [];
  if (!target.digest) differences.push("Search holds no verified digest for this capability, so the live contract cannot be matched to it");
  if (view.contract.inputSchema && !same(view.contract.inputSchema.value, def.inputSchema)) differences.push("inputSchema");
  if (view.contract.outputSchema && !same(view.contract.outputSchema.value, def.outputSchema)) differences.push("outputSchema");
  if (view.requirements.permissions && !same(view.requirements.permissions.value, def.authorization)) differences.push("permissions");
  if (view.requirements.effect && view.requirements.effect.value !== def.effect) differences.push("effect");
  if (view.description !== undefined && def.description !== undefined && view.description !== def.description) differences.push("description");
  if (differences.length === 0) differences.push("other contract details (the capability digest differs)");
  return { status: "changed", live: { ...live, digest }, recorded: { ...(target.digest ? { digest: target.digest } : {}) }, differences };
}
