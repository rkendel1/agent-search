import type { IdentifierInput, RelationshipInput, ResourceType } from "@appport/search-core";
import type { AdapterObservation, AdapterOutput, DocumentAdapter, DocumentContext, Finding, FollowUp } from "./types.js";
import { boundJson, decode, httpUrl, invalid, isObject, observation, parseJsonDocument, statements, str } from "./util.js";

/**
 * Machine-facing website adapters: llms.txt, RFC 9727 API catalogs, and HTML pages
 * (title, description, JSON-LD, `service-desc` links). All text is untrusted data.
 * Links become relationships (to stub resources) or proposed follow-ups, never
 * automatic retrievals.
 */

const looksLikeOpenApi = (url: string) => /(openapi|swagger)[^/]*\.(json|ya?ml)(\?|$)/i.test(new URL(url).pathname + new URL(url).search) || /\/openapi(\.json|\.ya?ml)?$/i.test(new URL(url).pathname);

function siteIdentifiers(context: DocumentContext): IdentifierInput[] {
  return context.url ? [{ scheme: "url", value: new URL(context.url).origin + "/" }] : [];
}

/** llms.txt: "# Title", "> summary", then "## Section" lists of "- [name](url): notes". */
export const llmsTxtAdapter: DocumentAdapter = {
  id: "llms-txt",
  version: "0.1.0",
  accept: ["text/plain", "text/markdown", "text/x-markdown"],
  retainOriginal: true,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const text = decode(body).slice(0, 512 * 1024);
    if (!context.url) return invalid({ severity: "error", code: "llms.no-url", message: "llms.txt needs its URL" });
    const lines = text.split(/\r?\n/);
    const titleLine = lines.find((l) => l.trim() !== "");
    if (!titleLine || !/^#\s+\S/.test(titleLine.trim())) {
      return invalid({ severity: "error", code: "llms.no-title", message: "llms.txt must start with an H1 title" });
    }
    const title = titleLine.trim().replace(/^#\s+/, "").slice(0, 300);
    const summary = lines.find((l) => /^>\s?/.test(l.trim()))?.trim().replace(/^>\s?/, "").slice(0, 2000);
    const links: { section: string; title: string; url: string; notes?: string }[] = [];
    let section = "";
    for (const line of lines) {
      const h2 = line.match(/^##\s+(.+)$/);
      if (h2) {
        section = h2[1]!.trim().slice(0, 200);
        continue;
      }
      const m = line.match(/^\s*[-*]\s*\[([^\]]{1,300})\]\(([^)\s]{1,2000})\)(?::\s*(.*))?$/);
      if (m) {
        const url = httpUrl(m[2], context.url);
        if (url) links.push({ section, title: m[1]!.trim(), url, ...(m[3] ? { notes: m[3].trim().slice(0, 500) } : {}) });
      }
      if (links.length >= 300) break;
    }
    const origin = new URL(context.url).origin;
    const relationships: RelationshipInput[] = links
      .filter((l) => new URL(l.url).origin === origin)
      .slice(0, 100)
      .map((l) => ({ kind: "has_documentation" as const, target: { type: "document" as const, identifiers: [{ scheme: "url" as const, value: l.url }] } }));
    const followUps: FollowUp[] = links
      .filter((l) => new URL(l.url).origin === origin && looksLikeOpenApi(l.url))
      .slice(0, 5)
      .map((l) => ({ rule: "openapi-document" as const, url: l.url, reason: `linked from llms.txt: ${l.title.slice(0, 100)}` }));
    const ids = siteIdentifiers(context);
    return {
      status: "parsed",
      protocol: { name: "llms.txt" },
      observations: [
        {
          input: observation(
            context,
            llmsTxtAdapter,
            "website",
            ids,
            statements({ name: title, description: summary, "llms.txt.url": context.url, "llms.txt.links": boundJson(links.slice(0, 100)) }),
            { relationships, protocol: { name: "llms.txt" } },
          ),
        },
      ],
      primary: { resourceType: "website", identifiers: ids },
      followUps,
      findings: links.length >= 300 ? [{ severity: "info", code: "llms.links-truncated", message: "only the first 300 links were read" }] : [],
    };
  },
};

/** RFC 9727 API catalog (application/linkset+json): `service-desc` links name API descriptions. */
export const apiCatalogAdapter: DocumentAdapter = {
  id: "api-catalog",
  version: "0.1.0",
  accept: ["application/linkset+json", "application/json"],
  retainOriginal: true,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const parsed = parseJsonDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    const doc = parsed.value;
    if (!isObject(doc) || !Array.isArray(doc["linkset"])) return invalid({ severity: "error", code: "api-catalog.shape", message: "expected { linkset: [...] }" });
    const followUps: FollowUp[] = [];
    const relationships: RelationshipInput[] = [];
    const entries: unknown[] = [];
    for (const ctx of doc["linkset"].slice(0, 100)) {
      if (!isObject(ctx)) continue;
      const anchor = httpUrl(ctx["anchor"], context.url);
      const rels: Record<string, string[]> = {};
      for (const rel of ["service-desc", "service-doc", "service-meta", "item"]) {
        const targets = Array.isArray(ctx[rel]) ? ctx[rel] : [];
        rels[rel] = targets.filter(isObject).map((t) => httpUrl(t["href"], context.url)).filter((u): u is string => !!u).slice(0, 20);
      }
      for (const u of rels["service-desc"] ?? []) {
        followUps.push({ rule: "openapi-document", url: u, reason: `service-desc in API catalog${anchor ? ` for ${anchor}` : ""}` });
      }
      for (const u of rels["service-doc"] ?? []) {
        relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: u }] } });
      }
      entries.push({ anchor, ...rels });
    }
    const ids = siteIdentifiers(context);
    if (!ids.length) return invalid({ severity: "error", code: "api-catalog.no-url", message: "API catalog needs its URL" });
    return {
      status: "parsed",
      protocol: { name: "api-catalog", version: "rfc9727" },
      observations: [{ input: observation(context, apiCatalogAdapter, "website", ids, statements({ "apiCatalog.entries": boundJson(entries) }), { relationships }) }],
      primary: { resourceType: "website", identifiers: ids },
      followUps: followUps.slice(0, 20),
      findings: [],
    };
  },
};

const JSONLD_TYPES: Record<string, ResourceType> = {
  Organization: "organization",
  Corporation: "organization",
  NGO: "organization",
  GovernmentOrganization: "organization",
  WebSite: "website",
  Dataset: "dataset",
  DataCatalog: "dataset",
  WebAPI: "api",
  SoftwareApplication: "service",
  WebApplication: "service",
  Service: "service",
  Article: "publication",
  ScholarlyArticle: "publication",
  TechArticle: "document",
  Place: "place",
};

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? "") : undefined;
}

/**
 * HTML page: bounded regex extraction of <title>, meta description, JSON-LD blocks and
 * link[rel=service-desc|api-catalog]. Scripts are never executed; the DOM is not built.
 */
export const htmlAdapter: DocumentAdapter = {
  id: "html-page",
  version: "0.1.0",
  accept: ["text/html", "application/xhtml+xml"],
  retainOriginal: false,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    if (!context.url) return invalid({ severity: "error", code: "html.no-url", message: "an HTML page needs its URL" });
    const html = decode(body).slice(0, 1024 * 1024);
    const findings: Finding[] = [];
    const title = html.match(/<title[^>]*>([\s\S]{0,500}?)<\/title>/i)?.[1];
    let description: string | undefined;
    const followUps: FollowUp[] = [];
    const relationships: RelationshipInput[] = [];
    for (const tag of html.match(/<(meta|link)\b[^>]{0,2000}>/gi)?.slice(0, 500) ?? []) {
      if (/^<meta/i.test(tag)) {
        const n = (attr(tag, "name") ?? attr(tag, "property") ?? "").toLowerCase();
        if (!description && (n === "description" || n === "og:description")) description = attr(tag, "content")?.slice(0, 2000);
      } else {
        const rel = (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/);
        const href = httpUrl(attr(tag, "href"), context.url);
        if (!href) continue;
        if (rel.includes("service-desc")) followUps.push({ rule: "openapi-document", url: href, reason: "link rel=service-desc" });
        if (rel.includes("service-doc")) relationships.push({ kind: "has_documentation", target: { type: "document", identifiers: [{ scheme: "url", value: href }] } });
      }
    }
    const observations: AdapterObservation[] = [];
    const blocks = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]{0,200000}?)<\/script>/gi)].slice(0, 20);
    for (const [i, block] of blocks.entries()) {
      let data: unknown;
      try {
        data = JSON.parse(block[1]!.trim());
      } catch {
        findings.push({ severity: "warning", code: "jsonld.invalid", message: "a JSON-LD block is not valid JSON", path: `/jsonld/${i}` });
        continue;
      }
      const items = (Array.isArray(data) ? data : isObject(data) && Array.isArray(data["@graph"]) ? data["@graph"] : [data]).filter(isObject).slice(0, 20);
      for (const item of items) {
        const rawType = Array.isArray(item["@type"]) ? item["@type"][0] : item["@type"];
        const type = typeof rawType === "string" ? JSONLD_TYPES[rawType.replace(/^.*[/#:]/, "")] : undefined;
        if (!type) continue;
        const url = httpUrl(item["url"], context.url) ?? (typeof item["@id"] === "string" ? httpUrl(item["@id"], context.url) : undefined);
        if (!url) {
          findings.push({ severity: "info", code: "jsonld.no-url", message: `JSON-LD ${String(rawType)} has no url; not recorded as a resource` });
          continue;
        }
        const ids: IdentifierInput[] = [{ scheme: "url", value: url }];
        observations.push({
          input: observation(
            context,
            htmlAdapter,
            type,
            ids,
            statements({ name: str(item["name"], 300), description: str(item["description"]), "schemaorg.type": String(rawType), "schemaorg.item": boundJson(item, 10_000) }),
            { protocol: { name: "schema.org" } },
          ),
        });
        relationships.push({ kind: "describes", target: { type, identifiers: ids } });
      }
    }
    const pageIds: IdentifierInput[] = [{ scheme: "url", value: context.url }];
    observations.unshift({
      input: observation(
        context,
        htmlAdapter,
        "document",
        pageIds,
        statements({ name: title ? decodeEntities(title.trim()).slice(0, 300) : undefined, description: description ? decodeEntities(description) : undefined }),
        { relationships, basis: "extracted" },
      ),
    });
    return {
      status: "parsed",
      protocol: { name: "html" },
      observations,
      primary: { resourceType: "document", identifiers: pageIds },
      followUps: followUps.slice(0, 5),
      findings,
    };
  },
};
