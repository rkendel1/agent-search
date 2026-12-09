# AppPort Search

Universal, evidence-backed discovery of information, agents, capabilities and services, for software and agents.

**Status: Slice 1 of 8.** What exists today is the resource ledger, the durable foundation the index will be built on.
There is no search API, crawler, protocol adapter or SDK yet. See
[`docs/architecture/0001-slice-0-assessment.md`](docs/architecture/0001-slice-0-assessment.md) for the architecture, the reuse of
existing `@appport/*` packages, the decisions awaiting approval, and exactly what is implemented vs designed.

## Packages

| Package | State |
|---|---|
| [`@appport/search-core`](packages/core) | Resource ledger on FeltDB: durable identity, typed identifiers, observations with provenance, attributed statements, relationships, verification records, lifecycle, visibility scopes. Private (unpublished). |

## Principles the code enforces

- **Resource ids are minted, never derived from URLs.** A hostname is a weak identifier and never merges resources.
- **Identifier uniqueness is enforced by the database** (guarded atomic transactions), so concurrent ingests cannot fork identity.
- **Ambiguity is never auto-resolved.** An observation matching two resources is kept as a conflict; merges are explicit.
- **Claims, observations and verification are separate records.** Nothing overwrites history; every view can be read as of a past time.
- **Visibility is part of every record and every query.** Private resources cannot attach to, or be seen from, another scope.
- **Discovery is not authorization, and authorization is not execution.** Nothing in this repository invokes a discovered capability.

## Develop

```bash
npm install
npm test
```

Node 22+ (24 recommended, per `@feltdb/core`).
