import type { Seed } from "@appport/search-ingest";

/**
 * Search providers: external sources that turn a query into discovery work.
 *
 * A provider never answers a search directly and never writes the index. It proposes
 * seeds; the discovery pipeline retrieves them under the same destination policy,
 * robots rules and budgets as everything else, and records observations with their
 * provenance in the ledger. A provider result is a lead, not verification. A failing
 * provider shows up as failed discovery tasks; the index is untouched.
 *
 * Only providers whose terms were reviewed are included (see the provider ADR). No
 * general web search provider is configured.
 */

export interface SearchProvider {
  readonly id: string;
  /** "directory": a curated public listing. */
  readonly kind: "directory";
  readonly description: string;
  /** What may be kept from its responses, per its terms. */
  readonly terms: { url: string; reviewed: string; storage: string };
  seeds(query: string): Seed[];
}

/**
 * The official MCP Registry's public read API (`GET /v0.1/servers?search=`, frozen v0.1).
 * `search` is a substring match on server names, not full-text search. The registry's
 * aggregator guide expects consumers to persist what they read and to poll infrequently
 * rather than per user request: this provider runs only as an explicit ingestion run,
 * never on a query.
 */
export function mcpRegistryProvider(options: { baseUrl?: string; pageSize?: number } = {}): SearchProvider {
  const base = (options.baseUrl ?? "https://registry.modelcontextprotocol.io").replace(/\/+$/, "");
  const pageSize = Math.min(Math.max(options.pageSize ?? 30, 1), 100);
  return {
    id: "mcp-registry",
    kind: "directory",
    description: "Server listings from the MCP Registry. Each listing is recorded as a directory observation of an MCP server.",
    terms: {
      url: "https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/registry-aggregators.mdx",
      reviewed: "2026-12-09",
      storage: "Unauthenticated read-only API; aggregators are expected to persist data in their own store and poll infrequently (about hourly). Preview service: no uptime or durability guarantee. Code Apache-2.0/MIT, docs CC-BY-4.0.",
    },
    seeds(query: string): Seed[] {
      const q = String(query ?? "").trim();
      if (!q || q.length > 200) throw new Error("a provider query needs 1 to 200 characters");
      return [{ kind: "mcp-registry", url: `${base}/v0.1/servers?search=${encodeURIComponent(q)}&limit=${pageSize}` }];
    },
  };
}
