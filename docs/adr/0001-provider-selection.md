# ADR 0001: Search providers

Status: accepted (Slice 3). Date: 2026-12-09.

## Context

Search needs sources beyond the origins a user ingests. The brief requires:

- a provider-neutral interface;
- a terms review before any provider is used;
- that a provider result is never treated as verification;
- no hidden provider dependencies;
- no claim of universal coverage.

## Decision

- `SearchProvider` is the interface (`packages/search/src/providers.ts`). A provider turns a query into **seeds** for the existing discovery pipeline. It never writes results directly. Everything a provider returns goes through the same Retriever, adapters, budgets, robots.txt checks and ledger provenance as any other fetch. Its claims carry `source.kind: "directory"` and the label `self-declared` / `unverified`.
- **One provider is configured: the official MCP Registry** (`registry.modelcontextprotocol.io`, `/v0.1/servers?search=`).

  **Terms review (2026-12-09).** The registry's aggregator guidance describes an unauthenticated, read-only API. Aggregators are expected to persist data and poll infrequently (about hourly), not per user request. It is a preview service with no uptime or durability guarantee. Code is Apache-2.0/MIT and docs are CC-BY-4.0. `search=` is a documented substring match on server name.

  Search's use fits that guidance:
  - registry data is ingested into the ledger by an explicit, budgeted ingest run;
  - it is never queried live per search request.
- **No general web-search provider is configured.** None was reviewed and approved in this slice. Adding one means a terms review, a recorded review in the provider definition, and an explicit config entry. Nothing is enabled implicitly.
- Unknown provider ids are rejected with `INVALID_INPUT` (400). A failing provider (e.g. HTTP 403) produces a failed task, visible in run status, and leaves the index unchanged. The acceptance test covers this.

## Consequences

- Coverage is what has been ingested, and every response says so.
- Registry quality issues (duplicates, stale endpoints, self-descriptions) pass through as claims with provenance, not as verified facts.
- The registry is a preview service, so its outages surface as failed ingest tasks, never as search errors.
