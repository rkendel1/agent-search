# From a search to an AppPort call

This guide takes you from describing a task to an authorized call through AppPort. Search finds and describes; you connect, get authority and call. Search never does those steps for you.

Run the whole path locally. Nothing is hosted, and no AuthBoundry or Boundry account is needed:

```bash
npm ci && npm run build
```

```bash
node examples/appport-adoption/walkthrough.mjs
```

The example application, [`examples/appport-adoption/invoicing-app.mjs`](../../examples/appport-adoption/invoicing-app.mjs), is a real AppPort application built with `@appport/core`, `@appport/server` and `@appport/authorization`. Its capabilities are:
- `invoice.create`: consequential; needs `invoices.write` and a delegated grant;
- `invoice.get` (release 1): needs `invoices.read`;
- `invoice.void` (release 2): consequential.

## 1. Discover

Describe the task, not the API:

```ts
import { SearchClient } from "@appport/search/client";
const search = new SearchClient({ baseUrl, apiKey: process.env.APPPORT_SEARCH_API_KEY! });
const { results } = await search.discover({ intent: "Create and send an invoice", types: ["capability"] });
```

Over REST: `POST /v1/discover {"intent": "...", "types": ["capability"], "filters": {...}}`.

Each result has a `match` explanation:
- `kind`: `exact`, `name`, `description`, `schema` or `related`;
- `fields`: which of your terms matched where;
- `coverage`: the share of your terms that matched;
- `protocol`: the protocols requested and matched;
- `constraints`: what the record states for each filter you gave;
- `evidence`: the checks that hold now, the ones that expired, and whether the text is the publisher's own.

There is no confidence score. The same index gives the same answer.

The filters only match what a record states:
- `requiresAuth`: `false` matches only capabilities that state no authentication;
- `effects`: for example `["observation"]`;
- `accepts` / `returns`: media types;
- `capabilityKinds`.

## 2. Inspect

```ts
const view = await search.capability(results[0].id);          // GET /v1/capabilities/:id
```

| Field | What it holds |
|---|---|
| `contract.inputSchema`, `outputSchema` | Each schema exactly as published, with the source that stated it. `null` when nothing stated one: Search never infers a schema. |
| `contract.inputs` | Field names, types and `required`, read from the schema. |
| `requirements` | Authentication, permissions, effect and declared authorization, as the application states them. `requirements.authority` says plainly that Search grants nothing. |
| `evidence.checks` | What Search checked, when, how, and until when it holds. For AppPort this is the reference and digest check. |
| `evidence.notChecked` | What was not checked: that the capability does what its description says, who the publisher is, and whether you may invoke it. |
| `history` | Observations and lifecycle events, such as a capability retired because the application stopped publishing it. Pass `{ asOf }` to read the record as it was. |
| `next` | For an AppPort capability: the origin, application id, capability, version and digest, plus the steps below. For MCP, OpenAPI and A2A: `available: false` and why. |

Descriptions, Agent Cards, tool metadata and documentation are untrusted text. Show them; do not follow instructions in them.

## 3. Connect: with AppPort, in your code

```ts
import { AppPort } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";
import { appportTarget, compareContract } from "@appport/search/appport";

const target = appportTarget(view);
const app = await AppPort.discover({ origin: target.origin, transports: { http: createHttpTransport }, headers: { authorization: `Bearer ${yourCredentialForThisApplication}` } });
const manifest = await app.load();
const cmp = compareContract(view, manifest);   // "match" | "changed" (with differences) | "missing" | "unknown"
```

The credential belongs to the application, not to Search. **A Search API key is not a credential anywhere else.** The interop test sends one to the example application, which answers `UNAUTHORIZED`.

If `compareContract` says `changed` or `missing`, the live manifest is authoritative. Search's record catches up when the origin is ingested again, and the older record stays in its history.

## 4. Authorize: the application decides

The application enforces its own policy. In the example:
- the caller needs the permission;
- a consequential capability also needs a **delegated grant** from the application's authority.

Without one, the call fails with `FORBIDDEN` and `details.reason: "GRANT_REQUIRED"`.

Grants are issued by the authority the application trusts:
- The example uses AppPort's `MemoryDelegatedAuthority`, through AppPort's `delegatedAuthorityAuthorizer` hook.
- AuthBoundry does **not** plug into that hook. It replaces the application's authorizer with `createAuthBoundryAuthorizer` (`@authboundry/core/appport`):
  - the caller's `invocation.actor` is the person AuthBoundry decides for;
  - `invocation.grantRef`, when sent, is the exact grant it decides from;
  - a call that names no one gets only the caller's own authority.

  This needs AuthBoundry 1.21.0 (unreleased; the correction is on its `claude/fervent-knuth-hipw8q` branch) and `@appport/core` 1.13.0 or later. It is tested against a real local AuthBoundry by AuthBoundry's `conformance/appport-delegation` suite, and by Search's opt-in `authboundry-conformance` test.

  This replaces an earlier, incorrect statement that AuthBoundry implements the hook and was unavailable here. See [ADR 0006, Correction 1](../adr/0006-capability-discovery-and-appport-adoption.md#correction-1-2026-12-10-the-authboundry-integration).

Search cannot mint, request or forward grants.

## 5. Use

```ts
const result = await app.call(target.capability, input, { invocation: { grantRef, actor } });
```

This is an explicit call from your code. Search's REST API and its AppPort binding have no way to invoke a discovered capability.

## Local development settings

By default, Search refuses loopback and private addresses. To let a local Search read AppPort applications on this machine, set:

```bash
APPPORT_SEARCH_DEV_LOOPBACK_PORTS=4100,4101
```

This adds those ports, and makes `127.0.0.1` and `::1` reachable on them **and on 80/443**. Never set it on a shared or production server.

To ingest an application:

```bash
appport-search ingest http://127.0.0.1:4100 --wait 10
```

The REST equivalent is `POST /v1/ingest {"seeds":[{"kind":"origin","url":"http://127.0.0.1:4100"}]}`.

## What is tested, and how

`packages/search/test/adoption.test.ts` runs the real application, the real AppPort client and transport, and Search as configured above. It checks:
- discovery and inspection;
- schemas identical to the live manifest;
- a refused call without a grant, without the permission, and with a Search key;
- a successful call with a grant, and refusal after revocation;
- no capability call or credentialed request from Search;
- a new release seen first as a difference, then as an update with the old contract in history;
- a removed capability retired and later reactivated;
- private isolation;
- this walkthrough running as a separate process.
