import type { IdentifierInput, ObservationInput, ResourceType, SourceRef, StatementInput, RelationshipInput } from "@appport/search-core";
import type { AdapterOutput, DocumentContext, Finding } from "./types.js";

export const MAX_DOCUMENT_CHARS = 4 * 1024 * 1024;

export function decode(body: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function str(v: unknown, max = 4000): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max) : t;
}

export function strArray(v: unknown, maxItems = 100): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === "string" && x.trim() !== "").slice(0, maxItems).map((x) => x.trim().slice(0, 500));
  return out;
}

/** An absolute http(s) URL, resolved against a base when relative. */
export function httpUrl(v: unknown, base?: string): string | undefined {
  if (typeof v !== "string" || !v.trim()) return undefined;
  try {
    const u = base ? new URL(v.trim(), base) : new URL(v.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    if (u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

export function parseJsonDocument(body: Uint8Array): { ok: true; value: unknown } | { ok: false; finding: Finding } {
  const text = decode(body);
  if (text.length > MAX_DOCUMENT_CHARS) return { ok: false, finding: { severity: "error", code: "document.too-large", message: "document exceeds the parse limit" } };
  try {
    return { ok: true, value: JSON.parse(text.replace(/^﻿/, "")) };
  } catch (error) {
    return { ok: false, finding: { severity: "error", code: "document.not-json", message: `not valid JSON: ${(error as Error).message.slice(0, 200)}` } };
  }
}

export function invalid(...findings: Finding[]): AdapterOutput {
  return { status: "invalid", observations: [], followUps: [], findings };
}

export function sourceFor(context: DocumentContext, adapter: { id: string; version: string }): SourceRef {
  if (context.origin.kind === "submitted") {
    return { kind: "publisher", id: context.origin.publisherId, adapter: adapter.id, adapterVersion: adapter.version, ...(context.url ? { originalId: context.url } : {}) };
  }
  return {
    kind: context.origin.sourceKind,
    id: context.origin.sourceId,
    adapter: adapter.id,
    adapterVersion: adapter.version,
    ...(context.url ? { originalId: context.url } : {}),
  };
}

/** Build one observation with the context's provenance. */
export function observation(
  context: DocumentContext,
  adapter: { id: string; version: string },
  resourceType: ResourceType,
  identifiers: IdentifierInput[],
  statements: StatementInput[],
  extra: { relationships?: RelationshipInput[]; protocol?: { name: string; version?: string }; basis?: ObservationInput["basis"] } = {},
): ObservationInput {
  return {
    source: sourceFor(context, adapter),
    network: context.network,
    visibility: context.visibility,
    resourceType,
    identifiers,
    basis: extra.basis ?? "declared",
    observedAt: context.observedAt,
    statements: statements.filter((s) => s.value !== undefined),
    ...(context.content ? { content: context.content } : {}),
    rights: { retention: context.content?.ref ? "full" : "metadata-only" },
    ...(extra.relationships?.length ? { relationships: extra.relationships } : {}),
    ...(extra.protocol ? { protocol: extra.protocol } : {}),
    ...(context.discovery ? { discovery: context.discovery } : {}),
  };
}

/** A statement list helper that drops undefined values. */
export function statements(entries: Record<string, unknown>): StatementInput[] {
  return Object.entries(entries)
    .filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))
    .map(([predicate, value]) => ({ predicate, value }));
}

/** Bound a JSON value's size and depth so a hostile document cannot bloat the ledger. */
export function boundJson(value: unknown, maxChars = 20_000, maxDepth = 12): unknown {
  const prune = (v: unknown, depth: number): unknown => {
    if (depth > maxDepth) return "[depth limit]";
    if (Array.isArray(v)) return v.slice(0, 200).map((x) => prune(x, depth + 1));
    if (isObject(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v).slice(0, 200)) out[k.slice(0, 200)] = prune(x, depth + 1);
      return out;
    }
    if (typeof v === "string") return v.length > 4000 ? v.slice(0, 4000) : v;
    return v;
  };
  const pruned = prune(value, 0);
  const text = JSON.stringify(pruned);
  return text && text.length > maxChars ? { truncated: true, chars: text.length } : pruned;
}

/**
 * Whether a security requirement list (OpenAPI, A2A 0.3 `security`, A2A 1.0 `securityRequirements`)
 * requires authentication. The list holds alternatives: true when every alternative names a scheme,
 * false when the list is empty or some alternative is empty (anonymous access is one of the
 * options), undefined when there is no list.
 */
export function requiresAuth(requirements: unknown): boolean | undefined {
  if (!Array.isArray(requirements)) return undefined;
  if (requirements.length === 0) return false;
  const named = (r: unknown) => isObject(r) && Object.keys(isObject(r["schemes"]) ? r["schemes"] : r).length > 0;
  return requirements.every(named);
}
