# AppPort Search

Universal, evidence-backed discovery of information, agents, capabilities and services, for software and agents.

**Status: Slice 2 of 8.** What exists today:
- the resource ledger;
- a safe retriever;
- protocol adapters;
- a bounded discovery pipeline on AppPort Services Jobs;
- publisher registration.

There is **no search API, index or SDK yet** (Slice 3). Nothing has been deployed or published.

See [`docs/architecture/0001-slice-0-assessment.md`](docs/architecture/0001-slice-0-assessment.md) for the architecture, the reuse of existing
`@appport/*` packages and the decisions awaiting approval. See [`docs/architecture/0002-slice-2-discovery-pipeline.md`](docs/architecture/0002-slice-2-discovery-pipeline.md)
for exactly what Slice 2 implements, what each protocol level means, and its limitations.

## Packages

| Package | State |
|---|---|
| [`@appport/search-core`](packages/core) | Resource ledger on FeltDB: durable identity, typed identifiers, observations with provenance, attributed statements, relationships, verification records, publisher registrations, lifecycle, visibility scopes. |
| [`@appport/search-retrieval`](packages/retrieval) | Safe HTTP(S) retrieval behind a network-adapter boundary: SSRF and DNS-rebinding protection, redirect, size, decompression and content-type limits, conditional requests, structured error categories. |
| [`@appport/search-ingest`](packages/ingest) | Pure protocol adapters (A2A, MCP Registry, OpenAPI, AppPort, llms.txt, api-catalog, HTML/JSON-LD), the discovery pipeline (runs, budgets, robots.txt, idempotent jobs, dead letters) and the publishing service. |

All packages are private (unpublished).

## Principles the code enforces

- **Resource ids are minted, never derived from URLs.** A hostname is a weak identifier and never merges resources.
- **Identifier uniqueness is enforced by the database** (guarded atomic transactions), so concurrent ingests cannot fork identity.
- **Ambiguity is never auto-resolved.** An observation matching two resources is kept as a conflict; merges are explicit.
- **Claims, observations and verification are separate records.** Nothing overwrites history; every view can be read as of a past time.
- **Visibility is part of every record and every query.** Private resources cannot attach to, or be seen from, another scope.
- **Discovery is not authorization, and authorization is not execution.** Nothing in this repository invokes a discovered capability,
  connects to a discovered MCP server, or sends credentials to a discovered endpoint.
- **A document cannot schedule work.** Adapters only propose follow-ups; approved rules and budgets decide.
- **A failure never creates a resource, a retry never duplicates one, and publishing never verifies one.**

## Develop

Requires **Node 24 or later** (`@feltdb/core` requires it; enforced by `engines`, `engine-strict`, `.nvmrc` and CI).

```bash
npm ci
```

```bash
npm test
```

The live suite calls real public endpoints and is never part of `npm test`:

```bash
npm run test:live
```
