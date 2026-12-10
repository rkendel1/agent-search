import { createHash, randomBytes } from "node:crypto";
import {
  STRONG_SCHEMES,
  WEAK_SCHEMES,
  type IdentifierInput,
  type IdentifierScheme,
  type ResourceType,
  type Visibility,
} from "./model.js";

export class InvalidIdentifierError extends Error {
  readonly code = "INVALID_IDENTIFIER";
  constructor(
    readonly identifier: IdentifierInput,
    reason: string,
  ) {
    super(`Invalid ${identifier.scheme} identifier: ${reason}`);
  }
}

const URL_SCHEMES: ReadonlySet<IdentifierScheme> = new Set([
  "url",
  "a2a-agent-card",
  "mcp-endpoint",
  "openapi-document",
  "api-endpoint",
]);

export function isStrong(scheme: IdentifierScheme): boolean {
  return (STRONG_SCHEMES as readonly string[]).includes(scheme);
}

export function isKnownScheme(scheme: string): scheme is IdentifierScheme {
  return (STRONG_SCHEMES as readonly string[]).includes(scheme) || (WEAK_SCHEMES as readonly string[]).includes(scheme);
}

/**
 * Normalize an http(s) URL deterministically: lowercase scheme and host, drop the
 * default port and fragment, give an empty path "/". Path and query are kept as
 * published: rewriting them could merge distinct resources.
 */
export function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new InvalidIdentifierError({ scheme: "url", value: raw }, "not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InvalidIdentifierError({ scheme: "url", value: raw }, `unsupported protocol ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new InvalidIdentifierError({ scheme: "url", value: raw }, "credentials in URL are not accepted");
  }
  url.hash = "";
  // WHATWG URL already lowercases scheme/host, applies IDNA, and drops default ports.
  return url.toString();
}

export function normalizeOrigin(raw: string): string {
  const url = new URL(normalizeUrl(raw));
  return url.origin;
}

export function normalizeHostname(raw: string): string {
  const v = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!v || /[\s/:@]/.test(v)) throw new InvalidIdentifierError({ scheme: "hostname", value: raw }, "not a hostname");
  return new URL(`http://${v}`).hostname;
}

export function normalizeIdentifier(input: IdentifierInput): IdentifierInput {
  if (!isKnownScheme(input.scheme)) {
    throw new InvalidIdentifierError(input, "unknown scheme");
  }
  if (typeof input.value !== "string" || input.value.trim() === "") {
    throw new InvalidIdentifierError(input, "empty value");
  }
  const { scheme } = input;
  if (URL_SCHEMES.has(scheme)) {
    try {
      return { scheme, value: normalizeUrl(input.value) };
    } catch (error) {
      if (error instanceof InvalidIdentifierError) throw new InvalidIdentifierError(input, error.message);
      throw error;
    }
  }
  switch (scheme) {
    case "capability-ref": {
      const hash = input.value.indexOf("#");
      if (hash < 0 || hash === input.value.length - 1) throw new InvalidIdentifierError(input, "a capability-ref needs a #fragment");
      try {
        return { scheme, value: `${normalizeUrl(input.value.slice(0, hash))}#${input.value.slice(hash + 1)}` };
      } catch (error) {
        if (error instanceof InvalidIdentifierError) throw new InvalidIdentifierError(input, error.message);
        throw error;
      }
    }
    case "appport-origin":
      return { scheme, value: normalizeOrigin(input.value) };
    case "hostname":
      return { scheme, value: normalizeHostname(input.value) };
    case "name":
      return { scheme, value: input.value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase() };
    case "doi":
      return { scheme, value: input.value.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase() };
    case "did":
    case "publisher-ref":
      return { scheme, value: input.value.trim() };
    case "federation-ref": {
      const v = input.value.trim();
      if (!/^net_[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.:-]{1,200}$/.test(v)) throw new InvalidIdentifierError(input, "a federation-ref is <network id>/<resource id>");
      return { scheme, value: v };
    }
    default:
      return { scheme, value: input.value.trim() };
  }
}

/** Deduplicate after normalization, preserving first-seen order. */
export function normalizeIdentifiers(inputs: readonly IdentifierInput[]): IdentifierInput[] {
  const seen = new Set<string>();
  const out: IdentifierInput[] = [];
  for (const input of inputs) {
    const n = normalizeIdentifier(input);
    const k = `${n.scheme}\u0000${n.value}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(n);
    }
  }
  return out;
}

export function scopeKeyOf(visibility: Visibility): string {
  if (visibility.scope === "public") return "public";
  if (!visibility.organizationId) throw new Error("organization visibility requires organizationId");
  return `org:${visibility.organizationId}`;
}

/** The visibility a scope key denotes. */
export function visibilityOfScope(scopeKey: string): Visibility {
  if (scopeKey === "public") return { scope: "public" };
  if (scopeKey.startsWith("org:") && scopeKey.length > 4) return { scope: "organization", organizationId: scopeKey.slice(4) };
  throw new Error(`unknown scope key ${scopeKey}`);
}

function sha256(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

/** Unique key for a strong identifier within a scope and resource type. */
export function identifierKey(scopeKey: string, type: ResourceType, id: IdentifierInput): string {
  return `idk_${sha256([scopeKey, type, id.scheme, id.value]).slice(0, 40)}`;
}

/** Non-unique key used to find duplicate candidates by a weak identifier. */
export function weakKey(scopeKey: string, type: ResourceType, id: IdentifierInput): string {
  return `wk_${sha256([scopeKey, type, id.scheme, id.value]).slice(0, 40)}`;
}

export function digest(parts: readonly string[]): string {
  return sha256(parts).slice(0, 40);
}

let lastMs = -1;
let counter = 0;

/**
 * Time-sortable opaque id. Never derived from resource content.
 *
 * Monotonic within a process: ids minted in the same millisecond (or after the
 * clock steps backwards) sort in creation order. Across processes, ordering
 * within one millisecond is not defined.
 */
export function newId(prefix: string, now: Date = new Date()): string {
  let ms = now.getTime();
  if (ms <= lastMs) {
    ms = lastMs;
    counter++;
  } else {
    lastMs = ms;
    counter = 0;
  }
  return `${prefix}_${ms.toString(36).padStart(9, "0")}${counter.toString(36).padStart(4, "0")}${randomBytes(8).toString("hex")}`;
}

/**
 * Who may speak for an observation: what its caller actually retrieved it from, never what
 * the content says. `origins` are the origins the content was retrieved from (after
 * redirects); `publisherId` a registered publisher submitting its own document;
 * `networkId` a federated Search network describing its own records.
 */
export interface Authority {
  origins?: readonly string[];
  publisherId?: string;
  networkId?: string;
}

/**
 * The authority an identifier belongs to, as a comparable key, or null when nothing can
 * speak for it (did, doi). Deterministic and content-independent:
 *  - URL schemes, capability-ref, appport-origin: "origin:<scheme://host[:port]>";
 *  - mcp-registry-name: "host:<registry host>" (its first path segment);
 *  - publisher-ref: "publisher:<id>" (its first path segment);
 *  - federation-ref: "network:<id>".
 */
export function identifierAuthority(id: IdentifierInput): string | null {
  switch (id.scheme) {
    case "publisher-ref":
      return `publisher:${id.value.split("/")[0]}`;
    case "federation-ref":
      return `network:${id.value.split("/")[0]}`;
    case "mcp-registry-name":
      return `host:${id.value.split("/")[0]!.toLowerCase()}`;
    case "did":
    case "doi":
    case "hostname":
    case "name":
      return null;
    default:
      try {
        return `origin:${new URL(id.value).origin}`;
      } catch {
        return null;
      }
  }
}

/** The keys an authority may speak for. */
export function authorityKeys(authority: Authority): Set<string> {
  const keys = new Set<string>();
  for (const o of authority.origins ?? []) {
    const origin = normalizeOrigin(o);
    keys.add(`origin:${origin}`);
    keys.add(`host:${new URL(origin).host}`);
  }
  if (authority.publisherId) keys.add(`publisher:${authority.publisherId}`);
  if (authority.networkId) keys.add(`network:${authority.networkId}`);
  return keys;
}

/** Whether an identifier is within an authority. */
export function withinAuthority(id: IdentifierInput, keys: ReadonlySet<string>): boolean {
  const a = identifierAuthority(id);
  return a !== null && keys.has(a);
}
