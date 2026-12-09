import { htmlAdapter } from "@appport/search-ingest";
import type { Retriever } from "@appport/search-retrieval";

/**
 * search.retrieve: fetch one page under Search's own controls, on request.
 *
 * A web result is a lead. When a caller wants to know what the page actually says, this
 * retrieves it with the same Retriever as ingestion (public destinations only, DNS
 * checked and pinned per hop, every redirect revalidated, size and time bounded, no
 * cookies or credentials) after a robots.txt check, and extracts title, description and
 * a text excerpt. The result is evidence of an HTTP retrieval, distinct from the
 * provider's metadata and from a browser rendering. Nothing is stored; to record the page
 * in the ledger, ingest it (`POST /v1/ingest` with a document seed).
 */

export interface RetrieveOutput {
  ok: boolean;
  category?: string;
  message?: string;
  page?: { title?: string; description?: string; text: string; textTruncated: boolean; lang?: string; canonical?: string };
  evidence: {
    method: "http-retrieval";
    untrusted: true;
    requestedUrl: string;
    finalUrl?: string;
    status?: number;
    mediaType?: string;
    bytes?: number;
    contentHash?: string;
    redirects: { from: string; to: string; status: number }[];
    robots: "allowed" | "disallowed" | "unavailable";
    retrievedAt: string;
    durationMs?: number;
    adapter?: { id: string; version: string };
    stored: false;
  };
}

const TEXT_CHARS = 20_000;

function decode(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d{1,6});/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)));
}

/** Visible text, roughly: scripts, styles, templates and comments removed, tags dropped, whitespace collapsed. */
export function visibleText(html: string): string {
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  return decode(
    body
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)\s*>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export async function retrievePage(url: string, deps: { retriever: Retriever; robotsAllows: (url: string) => Promise<{ allowed: boolean; refused?: string }> }, signal?: AbortSignal): Promise<RetrieveOutput> {
  const retrievedAt = new Date().toISOString();
  const base = { method: "http-retrieval" as const, untrusted: true as const, requestedUrl: url, redirects: [], retrievedAt, stored: false as const };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, category: "invalid-url", message: "not an absolute URL", evidence: { ...base, robots: "unavailable" } };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, category: "invalid-url", message: "only http(s) URLs can be retrieved", evidence: { ...base, robots: "unavailable" } };
  const robots = await deps.robotsAllows(u.href);
  if (robots.refused) return { ok: false, category: "retrieval-failed", message: `${robots.refused}: the destination is refused by the retrieval policy`, evidence: { ...base, robots: "unavailable" } };
  if (!robots.allowed) return { ok: false, category: "robots-disallowed", message: "robots.txt does not allow this page", evidence: { ...base, robots: "disallowed" } };
  const r = await deps.retriever.retrieve({ url: u.href, network: "web", accept: ["text/html", "application/xhtml+xml", "text/plain"], limits: { totalTimeoutMs: 15_000, maxBytes: 2 * 1024 * 1024 } as never, ...(signal ? { signal } : {}) });
  const evidence = {
    ...base,
    robots: "allowed" as const,
    finalUrl: r.url,
    redirects: r.redirects.map((h) => ({ from: (h as { from: string }).from, to: (h as { to: string }).to, status: (h as { status: number }).status })),
    durationMs: r.durationMs,
    adapter: r.adapter,
    ...(r.ok ? { status: r.status, ...(r.mediaType ? { mediaType: r.mediaType } : {}), bytes: r.bytes, ...(r.contentHash ? { contentHash: r.contentHash } : {}) } : r.status ? { status: r.status } : {}),
  };
  if (!r.ok) return { ok: false, category: r.category, message: r.message, evidence };
  const html = new TextDecoder(r.charset && /^utf-?8$/i.test(r.charset) ? "utf-8" : "utf-8", { fatal: false }).decode(r.body);
  if (r.mediaType === "text/plain") {
    const text = html.slice(0, TEXT_CHARS);
    return { ok: true, page: { text, textTruncated: html.length > TEXT_CHARS }, evidence };
  }
  const parsed = htmlAdapter.parse(r.body, { url: r.url, network: "web", visibility: { kind: "public" } as never, observedAt: retrievedAt, origin: { kind: "retrieved", sourceKind: "crawler", sourceId: "search.retrieve" } });
  const statements = (parsed.observations[0]?.input as { statements?: { predicate: string; value: unknown }[] } | undefined)?.statements ?? [];
  const pick = (p: string) => {
    const v = statements.find((s) => s.predicate === p)?.value;
    return typeof v === "string" ? v : undefined;
  };
  const text = visibleText(html);
  const lang = html.match(/<html\b[^>]*\blang\s*=\s*["']?([A-Za-z-]{2,20})/i)?.[1];
  const canonicalHref = html.match(/<link\b[^>]*rel\s*=\s*["']?canonical["']?[^>]*>/i)?.[0]?.match(/href\s*=\s*["']([^"']+)["']/i)?.[1];
  let canonical: string | undefined;
  try {
    canonical = canonicalHref ? new URL(canonicalHref, r.url).href : undefined;
  } catch {
    canonical = undefined;
  }
  const title = pick("name");
  const description = pick("description");
  return {
    ok: true,
    page: { ...(title ? { title } : {}), ...(description ? { description } : {}), text: text.slice(0, TEXT_CHARS), textTruncated: text.length > TEXT_CHARS, ...(lang ? { lang } : {}), ...(canonical ? { canonical } : {}) },
    evidence,
  };
}
