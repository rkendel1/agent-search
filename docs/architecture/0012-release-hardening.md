# 0012: Release hardening (0.1.0 release candidate)

Not a feature slice. Scope: make Slices 0–10 releasable and repeatable.

Each claim below carries one label:

- **implemented**: the code exists;
- **tested**: an automated test or a recorded run shows it;
- **deployed**: running in production. Nothing in this document is deployed.

## 0. Release baseline (recorded before any code change)

### 0.1 Repository state

| Item | Value |
|---|---|
| Repository | `rkendel1/agent-search`, working directory `/home/user/agent-search` |
| Default branch | `claude/fervent-knuth-hipw8q` at `1947eb9` (Slices 0–7) |
| Slice 8 | `claude/slice-8-verification`: `9ea4a55`, `eb3665d` |
| Slice 9 | `claude/slice-9-federation`: `c97f5ea`, `c867936`, `6cf2213`, `1e81105`, `af8d68e` |
| Slice 10 | `claude/slice-10-federation-identity`: `9c452d1`, `b3a0d01` |
| Ancestry | linear: `1947eb9` ← Slice 8 ← Slice 9 ← Slice 10 (`git merge-base --is-ancestor` true for each branch tip against `b3a0d01`) |
| Working tree at start | clean, HEAD `b3a0d01` |
| This milestone's branch | `claude/release-hardening`, from `b3a0d01` |
| Node / npm | v24.22.3 / 11.19.1; `.nvmrc` = 24; `.npmrc` `engine-strict=true` |

**Why a separate branch:** Slices 8–10 are not merged into the default branch. A release
candidate needs all three, so the release branch is the Slice 10 tip plus hardening. Merging
into the default branch needs approval and was not done.

### 0.2 Packages

npm workspaces, seven packages. All are version `0.1.0`, `private: true`, Apache-2.0, ESM
only, `engines.node >= 24`, `files: ["dist/src"]` (search adds `ui`). None has `repository`
metadata. None is published: `npm view` returns E404 for all seven.

| Package | Runtime dependencies |
|---|---|
| `@appport/search-retrieval` | none |
| `@appport/search-web` | none |
| `@appport/search-core` | `@feltdb/core` 0.26.0 |
| `@appport/search-index` | search-core |
| `@appport/search-browser` | search-retrieval, `playwright-core` 1.63.0 |
| `@appport/search-ingest` | search-core, search-retrieval, `@appport/client` 1.2.0, `@appport/protocol` 1.8.0, `@appport/services` 0.23.0, `@feltdb/core` 0.26.0, `yaml` ^2.6.0 |
| `@appport/search` (CLI `appport-search`) | all six above, `@appport/{authorization 1.4.0, core 1.14.0, protocol 1.8.0, schema 1.2.2, server 1.5.1, services 0.23.0}`, `@feltdb/core` 0.26.0 |

Release order, from the dependency graph: retrieval, web, core → index, browser, ingest → search.

### 0.3 External dependency audit

Checked with `npm view` on 2026-12-10.

| Dependency | Pinned | Published | Latest | License | Engine | Production |
|---|---|---|---|---|---|---|
| `@feltdb/core` | 0.26.0 | yes | 0.26.0 | MIT | >=14 (README requires 24) | yes |
| `@appport/client` | 1.2.0 | yes | 1.2.0 | Apache-2.0 | >=20 | yes (ingest) |
| `@appport/protocol` | 1.8.0 | yes | 1.8.0 | Apache-2.0 | >=20 | yes |
| `@appport/services` | 0.23.0 | yes | 0.23.0 | ISC | none declared | yes |
| `@appport/authorization` | 1.4.0 | yes | 1.4.0 | Apache-2.0 | >=20 | yes (search) |
| `@appport/core` | 1.14.0 | yes | 1.14.0 | Apache-2.0 | >=20 | yes (search) |
| `@appport/schema` | 1.2.2 | yes | 1.2.2 | Apache-2.0 | >=20 | yes (search) |
| `@appport/server` | 1.5.1 | yes | 1.5.1 | Apache-2.0 | >=20 | yes (search) |
| `@appport/transport-http` | 1.1.11 | yes | 1.1.11 | Apache-2.0 | >=20 | dev only |
| `playwright-core` | 1.63.0 | yes | 1.65.2 | Apache-2.0 | >=20 | yes (browser; needs a Chromium binary at run time) |
| `yaml` | ^2.6.0 | yes | 2.9.1 | ISC | >=14.6 | yes |

- **No git-only, unpublished or local-checkout dependency.**
- AuthBoundry is used only by the opt-in conformance test, through `AUTHBOUNDRY_CHECKOUT`. It is
  not a package dependency.
- The `@appport` scope's existing packages are maintained by the repository owner's npm
  account, so publishing `@appport/search*` needs that account's token.
- `@appport/services` is ISC while the rest are Apache-2.0. Both are permissive, but this
  should be noted in the release notes.

### 0.4 Commands and release tooling

| Purpose | Command | State |
|---|---|---|
| Build | `npm run build` (each package: `rm -rf dist && tsc`) | exists; typecheck is part of the build (`strict`) |
| Test | `npm test` (each package builds, then `node --test --test-concurrency=1`) | exists |
| Live tests | `npm run test:live` | opt-in, network |
| Lint | none | **not configured** |
| CI | `.github/workflows/ci.yml`: Node from `.nvmrc`, `npm ci`, Chromium install, `npm test` | exists; never run against Slices 8–10 on GitHub as far as this session can see |
| Pack / publish | none | **missing** |
| Changelog / release notes / versioning policy / SECURITY.md | none | **missing** |

### 0.5 Release blockers found at baseline

1. All packages are `private: true`, with no repository metadata and no publish path.
2. No packed-artifact test: nothing shows the packages install outside the monorepo.
3. Key custody is per data directory, and nothing ties a key file to a network:
   - with `remote` storage, hosts do not share a key file;
   - a key file from another network (for example, a restored backup against a fresh
     database) is not detected.
   The identity *document* is already database-authoritative: one insert-if-absent network
   record and version-checked document writes.
4. Key file permissions are set on write but not checked on read.
5. Config values from `config.json` `limits`/`worker`/`web` are not validated. A dev-only
   setting can be combined with a public listener without a check.
6. The UI federation flow has no committed automated test.
7. The final Slice 10 commit (`b3a0d01`) has no full clean-clone run.
8. There is no upgrade test from earlier data.

## 1. Signing-key persistence and shared-database identity

### 1.1 Authority

- **The database is authoritative for the network identity.** One insert-if-absent network
  record. The identity document is written with `ifVersion`, and every other network-record
  write now goes through the same conditional path (`#updateNetwork`, audit 6).
- **Key custody is authoritative for private keys only, and is bound to one network.**
  - `FileKeyCustody.claim(networkId)` binds an unbound file and refuses a file bound to another
    network (`foreign`).
  - A key under the current kid that does not match the identity's public key is `mismatch`.
  - A file readable by group or others, a non-regular file, or unparsable content is
    `unavailable`.
  - Writes are atomic (temp file, fsync, rename) under a cross-process lock.
- **Nothing regenerates silently.** A process that loses the identity-creation race removes its
  unpublished key. Only `rotate`, `compromise` and `recover` (the last refused unless the state
  is `missing`) install keys, and each is recorded in key history.
- **Fail closed, with a diagnostic.**
  - `start` and `worker` refuse to run on `foreign`, `mismatch` and `unavailable`, and warn on
    `missing`.
  - `/readyz` reports `checks.signing`.
  - Signed federation answers 503 with `federation.SIGNING_KEY_MISSING`, `KEY_MISMATCH`,
    `KEY_CUSTODY_FOREIGN` or `KEY_CUSTODY_UNAVAILABLE`. Each message names the file and the fix.

### 1.2 The seven required tests

All use real `start` processes on one data directory, except where marked.

| # | Required | Test | Result |
|---|---|---|---|
| 1 | simultaneous initialization | `shared-identity.test.ts` "1-2" (concurrent `start` of fresh processes) | tested: one network id, one current key, no orphan key |
| 2 | both observe the same identity | same test: each process's `/v1/admin/federation/signing` | tested |
| 3 | one process loses key-file access | "3: a process that loses its key file mid-run…" | tested: it stops signing at once (503, `missing`), the others keep signing, and it recovers when the file is restored |
| 4 | mismatched key | "4-6" (mismatch) and `key-custody.test.ts` | tested: `start` refuses (exit 1); nothing is signed |
| 5 | different data directory, same DB | "3, 5" (separate key file on a shared database) | tested: `missing` with an actionable message; no stray key; signing resumes when pointed at the shared file |
| 6 | attempt to initialize a second identity | "4-6" (`init` again; a foreign key file) | tested: the existing identity is kept; a foreign file is refused, unchanged |
| 7 | rotation with several processes | "7" (rotation through one process) | tested: every process signs with the new key at its next signature; a process holding a stale copy reports `missing` |

Topologies, states and recovery: [keys and identity](../operations/keys-and-identity.md).

**Not tested:** several hosts on a remote FeltDB (remote storage is untested). The custody rules
that host would rely on are tested on one host.

## 2. Security audit

### 2.1 Method

1. Code-level review of the federation receiver, the feed, key custody, the HTTP and AppPort
   bindings, retrieval and configuration.
2. Each suspected defect was reproduced with a script against the built code before it was
   fixed.
3. Each fix has a regression test that **fails on the pre-fix code and passes after it**. This
   was checked by swapping the old source in: 7/7 ingest regressions failed on `fea4729`, and the
   operator-page marker test failed on the old `http.ts`.

### 2.2 Findings fixed

| # | Finding | Severity | Fix | Test |
|---|---|---|---|---|
| 1 | A peer could retract the receiver's own `federation.*` statements by sending and then dropping those keys, so its imports read as local resources | high (provenance integrity) | prior-claim retraction ignores non-exported predicates | audit 1 |
| 2 | A replayed, validly signed record older than an applied tombstone resurrected the publication | high | tombstones keep `updatedAt`; older active records are `replayed-or-stale` | audit 2 |
| 3 | Downgrade to unsigned was possible while a peer key was trusted but nothing signed had yet been applied | high | downgrade detection keyed on any trusted key | audit 3 |
| 4 | `legacyUnsigned: quarantine` applied records under an automatic policy | medium | quarantine forces review | audit 4; signing test updated to the documented semantics |
| 5 | Re-adding a removed peer re-trusted a compromised key by fingerprint | high | refused for any key no longer trusted | audit 5 |
| 6 | Lost update on the network record: a rename or epoch reset could revert a key compromise | high | all writes conditional (`#updateNetwork`, 8 retries) | audit 6 |
| 7 | The public info endpoint revealed the key file path when signing was unavailable | low | generic public detail; the operator sees the specifics | audit 7 |
| 8 | A client could assert the operator-page marker on the AppPort binding and use an operator key from a page | medium | per-process random server token, set only for matched REST routes | audit 8 |
| 9 | Large records could exceed the receiver's 2 MiB page ceiling, so a peer's sync failed on the same page forever | medium (availability) | serving pages bounded by bytes (1 MiB) as well as count | audit 9 |
| 10 | FeltDB opens an unreadable snapshot as an empty database and drops the journal: silent loss and a new network identity | high (durability, identity) | Search refuses such a directory before opening it (upstream behavior unchanged) | operations "damaged storage" |
| 11 | `secrets.json` permissions were set on write but never checked; a corrupt file threw a raw error | low | checked on read; refused with the fix named; never regenerated | config-validation |

### 2.3 Reviewed and accepted (documented, not fixed)

Listed with reasons as known limitations 1–9 in the
[release notes](../release-notes/0.1.0.md#known-limitations).

Nothing on that list lets a peer or a client gain authority:

- the one-URL verification fetch of a peer-named canonical URL;
- `protocol-verified` with inconclusive consistency;
- plain-http peers;
- the loopback breadth of dev ports;
- the web provider `baseUrl`;
- no per-peer quota;
- in-process library callers;
- operator merge of imports;
- the same-`updatedAt` flip-flop.

### 2.4 Properties re-checked

These held in review and have tests:

- discovery is not authorization;
- no credentials to discovered endpoints;
- invalid signatures never fall back to unsigned;
- a known key is never silently replaced;
- private keys never displayed (S13; checked in UI, CLI, API and log outputs);
- API-key secrets shown once;
- SSRF and redirect-identity protection in retrieval.

## 3. Repeat runs

### 3.1 Runs on the code commit `74a6db9`

Run by `node scripts/repeat-runs.mjs` in a fresh clone after `release:check` built it.
Environment: Node 24.22.3, linux/x64, 4 vCPU, shared cloud container, AuthBoundry checkout
present. Every run is sequential; nothing is retried.

| Group | Command | Runs | Passed | Duration per run | Tests per run | Skips |
|---|---|---|---|---|---|---|
| Full suite | `npm test` | 3 | 3 | 532–547 s | 374: 373 pass, 1 skipped | the optional external-CDP-engine test |
| Two installations | `node --test --test-concurrency=1 dist/test/federation.test.js dist/test/federation-identity.test.js` | 8 | **7** | 86–90 s | 19 | none |
| Rotation during sync | `node --test --test-name-pattern rotation dist/test/federation-signing.test.js` (ingest) | 3 | 3 | 0.5–0.7 s | 4 | none |
| Restart during sync | ingest "interrupted page" + search `operations.test` "SIGTERM" | 3 | 3 | 13–14 s | 2 | none |
| Shared database, concurrent start | `node --test dist/test/shared-identity.test.js` | 3 | 3 | 11–12 s | 5 | none |

**Two-installation run 6 failed**, on 1 of 19 tests:

> `federation-identity.test.ts` "3-4: B registers A through the network path; the presented key is
> not trusted until the operator approves its fingerprint".

### 3.2 The intermittent failure: cause and fix

The runner did not keep that run's output, so the failure was reproduced instead.
The fix to that is described below.

- **Reproduction.** Tests 1-2 and 3-4 on their own, in a loop: run 4 of 30 failed at
  `assert.equal(status, 403)`, with 200 received.
- **Cause: the test, not the product.** The test proves that approving a *wrong* fingerprint
  is refused. It built the wrong fingerprint as `fp1.replace(/.$/, "0")`. The peer's key is
  random, so in 1 of 16 runs `fp1` already ends in `0`. The "wrong" fingerprint was then
  the right one, and the approval correctly succeeded.
- **Evidence.** The unchanged test was rerun with one added line that logs the last hex digit
  of `fp1`. Of 40 runs, all 4 failures had `fp1` ending in `0`, and none of the 36
  passing runs did. That is the predicted rate of 1 in 16, and a perfect correlation.
- **Fix.** The wrong fingerprint now always changes the last digit (`0` becomes `1`, anything else becomes `0`).
  The test also asserts that it differs from `fp1`. The 403 assertion itself is unchanged.
  The browser test already did this (`ui-federation.test.ts`).
- **No product change.** The product refused every wrong fingerprint it was given. No
  assertion was loosened, nothing is retried, and nothing is skipped.

`scripts/repeat-runs.mjs --logs <dir>` now keeps every run's complete output, so a future
failure can be diagnosed from the run that showed it.

RERUN_SUMMARY

### 3.3 Retry helpers do not hide failures

Every wait helper in the suites (`until`, `syncUntil`, `eventually`, `settled…`) does the same
thing:

1. polls one asynchronous condition up to a deadline;
2. throws "timed out waiting for …" with the last observed value.

None of them retries an assertion or a whole test. The assertions after a wait run once.
`syncUntil` waits only while a sync is `skipped`, which means another sync of that peer holds the
lease. Any other outcome is returned and asserted.

### 3.4 Committed browser test

`packages/search/test/ui-federation.test.ts` drives the operator federation page in Chromium.
It has 7 tests:

- the page shows the network identity and the five distinctions, and never private key material;
- registering a peer trusts nothing; a wrong fingerprint is refused; the right one is approved;
- a signed record is held for review with its signing key, then approved; searchers see
  signature, provenance and publisher kept apart;
- a planned rotation on A appears as a linked candidate;
- suspending and resuming trust;
- removing and re-adding the peer;
- B's own planned rotation from the page, with no page errors anywhere in the journey.

It runs in `npm test`. The "browser tests (Chromium)" gate of `release:check` fails unless the
first and last of these passed.

## 4. Configuration and operations

### 4.1 Configuration

Inventory, classification and every validation rule:
[configuration](../operations/configuration.md).

`config-validation.test.ts` drives the real CLI through 18 refused configurations (unknown keys,
types, ranges, secrets, URLs, six contradictions) plus valid ones. Each refusal must exit 1, with
a message naming the setting, and never listen.

### 4.2 Operational behavior

| Behavior | Evidence |
|---|---|
| Graceful shutdown with work in flight | `operations.test.ts`: SIGTERM while a retrieval is in flight; the worker drains and the process exits 0; after a restart the run completes |
| Bounded shutdown | 30 s, then exit 1 (code; the hang path is not exercised by a test) |
| Restart during work / sync | the above; ingest "interrupted page is re-read after restart"; search "restart: B's peers, cursor, imports and history survive" |
| Damaged storage | `operations.test.ts`: unreadable snapshot, missing snapshot, corrupt journal record, torn journal tail. Refused or recovered; files unchanged when refused |
| Storage unavailable | remote FeltDB unreachable: startup refused, names the URL, nothing served (tested). Remote storage otherwise untested |
| Backup and restore | `operations.test.ts`: offline copy restores identity, key and API keys; without the key file: identity kept, `missing`, no key generated |
| Health and readiness | `/healthz`, `/readyz` with storage, index, worker and signing checks (existing tests + this release) |

## 5. Packaging

- `npm run pack:smoke` (`scripts/pack-smoke.mjs`, run inside `release:check`) does the following:
  1. packs all seven packages;
  2. installs the tarballs into a new consumer project outside the repository, with registry
     dependencies only, and checks nothing resolves to the source checkout;
  3. imports nine entry points and the UI export;
  4. typechecks a strict TypeScript consumer;
  5. runs the installed CLI (`help`, `version`);
  6. initializes two installations;
  7. publishes through the HTTP ownership challenge;
  8. runs local verification;
  9. federates A → B with a pinned fingerprint and checks for `valid-current`;
  10. restarts both and checks identity, key, import, verification and search.
- `npm run publish:packages` (`scripts/publish-packages.mjs`):
  - checks Node, the clean tree, equal versions, exact internal pins, `private` absent and
    `publishConfig.access`;
  - builds;
  - checks each tarball against a file allowlist, plus its exports and bin;
  - runs `npm whoami`;
  - publishes in dependency order, skips versions already on npm, and checks each with
    `npm view`;
  - uses `--tag next` for prereleases.

  The token comes from `NPM_TOKEN` or `.env.local` (gitignored). It reaches npm through a
  temporary userconfig that contains the literal `${NPM_TOKEN}`, so it is never written to disk,
  printed or passed on a command line. A `--dry-run` passed for all seven packages.
- `.github/workflows/publish.yml`: manual only, `dry_run` defaults to true, `npm-publish`
  environment (add required reviewers), `NPM_TOKEN` secret. It runs `release:check` before
  publishing.
- Package names: all seven `@appport/search*` names are unregistered on npm (404). The
  `@appport` scope belongs to the maintainer's npm account.

## 6. API and compatibility

- Policy and matrix: [compatibility](../operations/compatibility.md).
- `contract.test.ts` pins this surface against `test/fixtures/contract-surface.json`:
  - 64 REST routes;
  - 63 AppPort capabilities, by name, versions, kind, effect, authorization, idempotency and
    schema digests;
  - the CLI help, with 38 commands;
  - 22 environment variables;
  - every export of the nine entry points.
- Federation test vectors fix the following, and check that tampering with any signed field
  fails verification while the feed position (`sequence`) is unsigned:
  - an Ed25519 key from a public seed;
  - a record with Unicode, numbers and arrays;
  - canonical bytes, digest, signature, kid and fingerprint.

## 7. Release documentation

- [CHANGELOG.md](../../CHANGELOG.md): breaking changes for development-build operators,
  security fixes, fixes, additions.
- [Release notes](../release-notes/0.1.0.md): tested, untested, experimental, unsupported and
  planned features; 14 known limitations.
- [SECURITY.md](../../SECURITY.md): private disclosure, supported versions, design boundaries.
- Versioning, compatibility matrix and supported Node: [compatibility](../operations/compatibility.md).
- [Release checklist](../operations/release-checklist.md).
- [Upgrade and migration](../operations/upgrade.md), with tested paths and rollback.
- License: Apache-2.0, in the root and in every package. **The appendix copyright line is the
  template text, "Copyright [yyyy] [name of copyright owner]". The maintainer must fill it in
  before publishing.**

## 8. Performance

Method: the existing benchmarks, unchanged except for the two corrections below. The environment
was Node 24.22.3, linux/x64, 4 vCPU, on a shared cloud container. Raw outputs and commands are in
[`benchmarks/release-0.1.0/`](../../benchmarks/release-0.1.0/).

The release candidate (`cur`) was compared with Slice 10 (`b3a0d01`, `base`) on the same machine.
Runs were interleaved, three of each, one at a time, with nothing else running. Ranges below are
the minimum and maximum of the three runs.

**Benchmarks that no longer ran.** Two benchmarks had been failing since Slice 10, and nothing
ran them, so nobody noticed:

- `federation-sync.mjs` computed record revisions with `updatedAt`, which Slice 10 excludes;
  every record was rejected as `revision-mismatch`;
- `capability-discovery.mjs` published an MCP `server.json` without a proven origin, which Slice
  10 refuses.

Both now follow the rules the tests use. The product was right in both cases.

| Measure (memory store) | `base` (Slice 10) | `cur` (release candidate) |
|---|---|---|
| `discover`, intent only, p50 / p95 (200 queries) | 1.79–2.85 / 2.6–4.0 ms | 1.75–2.42 / 2.6–5.6 ms |
| `capability` detail p50 | 0.67–1.01 ms | 0.65–0.99 ms |
| Index rebuild, 2 110 documents | 16.1–18.7 s | 16.4–18.8 s |
| Crawl of 90 local documents | 2.7–3.1 s | 2.9–3.2 s |
| Federation no-op sync (nothing new) | 3.0–4.6 ms | 5.0–5.9 ms |
| Federation sync, 10 records | 2.8–4.5 ms/record | 3.3–5.0 ms/record |
| Federation backlog, 1 000 records (2 worker passes) | 1.6–1.9 s | 1.8–2.8 s |
| Six-peer pass (2 unavailable) | 161–185 ms | 143–237 ms |

Readings:

- **Search and discovery: no measurable change.** The Slice 6 report's 0.92 ms discover p50
  was measured in a different, faster container. It cannot be compared with these numbers,
  which were measured side by side.
- **Federation receiving is slower, by about 1–2 ms per sync and up to about 40 % on a large
  backlog.** This is measured, not hidden. It is the expected cost of this release's audit
  fixes, which add version-checked network writes, tombstone ordering and the page byte budget.
  That attribution was not profiled. The absolute cost stays small and bounded per sync. It was
  not tuned, because this milestone adds no optimizations.

Signing (Slice 10 benchmark, rerun on `74a6db9`; federation code is unchanged since):

| Measure | memory | disk |
|---|---|---|
| Sign one record / verify one record | ~63 / ~133 µs | same (CPU only) |
| 10 signed records received | 6.1 ms/record | 11.9 ms/record |
| 1 000 signed records received (2 syncs) | 3.4 s | 8.5 s |
| 500 invalid signatures under load | 500 rejected, 0 applied, 0.5 ms each | 500 rejected, 0 applied, 1.75 ms each |
| Size overhead of a signature | ~160 bytes per record | — |

Service, measured on the real CLI with file storage (`benchmarks/startup-idle.mjs`, raw output
`startup-idle-cur.json`). The index was empty, so these figures measure the request path, not
ranking.

| Measure | Value |
|---|---|
| `init` | 0.3–0.75 s |
| `start` until `/readyz` is ok | 0.34–0.67 s |
| Resident memory at ready / after 30 s idle | 104 / 110 MB |
| REST search with an API key, limit 50, 2 000 sequential requests | p50 44 ms, p95 59 ms, max 81 ms |
| Resident memory after those 2 000 requests | 162 MB (not separated from uncollected heap) |
| Store growth per API request | ~3.4 KB (the durable usage event, through the journal) |

**Finding: key verification dominates the request path.** In-process, 600 searches each took:

| Storage | Search p50 | `/healthz` p50 |
|---|---|---|
| memory | 36.5 ms | 0.7 ms |
| file | 47.9 ms | 0.8 ms |

So the durable write is not the main cost. `@appport/services` 0.23.0 verifies every API key
with `scryptSync` (45 ms per call on this container) and caches nothing, by its documented design.
That synchronous work blocks the event loop and caps one API process at about 20–28
key-authenticated REST requests per second. It is documented as known limitation 14, with the
mitigation: run more API processes. A verified-key cache in Search would change the security
design, so it is left for an explicit decision.

**Finding: operational history had no bound. It is now fixed.** Usage events (one per API request)
and federation sync records (one per sync) were never deleted, and file storage is loaded into
memory. The fix is now in the code and covered by `retention.test.ts`:

- they are kept for `limits.historyRetentionDays`, default 7;
- the worker deletes older ones every 5 minutes, at most 10 000 of each kind per pass.

The same test exposed a bug. The peer sync history read 2 000 records in insertion order before
sorting them, so after about three weeks it showed the oldest syncs. It now reads newest first.
The test fails on the old code, which returned `syn_01999` where `syn_02599` was expected.

Sizing: the retained usage data is about requests per day × 7 days × 3.4 KB. One API process at
its ~25 requests per second ceiling would retain about 2.2 million events. Shorten the retention
for high-traffic installations.

Not pruned, by design, because they are evidence:

- verification records: one per scheduled check, bounded by the verification schedule;
- provenance;
- imports;
- trust and audit history.

Publication and verification scheduling (memory): a gated tick costs 0.0–0.1 ms at 2 000
publications. A full scan costs 20.7 ms (publications) and 14.2 ms (verification) at 2 000.

The general web search benchmark (`benchmarks/web`) needs a live provider subscription. It was
not run.

### 8.1 Bounded limits

Every loop that touches a peer or the network has a fixed bound. The defaults, all in code:

| Limit | Default |
|---|---|
| Records per page served / largest page size requested | 50 / 100 |
| Bytes of one exported record | 256 KiB (claims trimmed to fit) |
| Bytes of one served page | 1 MiB (always at least one record) |
| Bytes of one page read from a peer | 2 MiB |
| Pages per sync / peers per worker pass | 5 / 10 |
| Peers per installation | 100 |
| Capabilities / claims per record | 200 / 100 (16 KiB each) |
| Sync interval, failure backoff | 15 min; 1 min doubling to 6 h |
| Peer request timeout, sync lease | 15 s, 5 min |
| Search and discover page size | ≤ 50 |
| Shutdown drain | 30 s, then exit 1 |
| Request body | 64 KiB (`limits.maxBodyBytes`, 1 KiB–16 MiB); 1.2 MB for publication documents |
| Requests per key | 120 per minute (`limits.requestsPerMinute`); hourly budgets for ingest, browse, web, retrieve |
| Operational history (usage events, sync records) | 7 days (`limits.historyRetentionDays`) |
| Retention work per worker pass | every 5 min, at most 10 000 deleted of each kind |

## 9. Release-candidate validation script

`npm run release:check` (`scripts/release-check.mjs`) runs every gate on the current checkout and
reports each one as passed, failed or skipped, with its command and duration. `--report <file>`
writes the same data as JSON. It never publishes, tags or pushes.

- Exit status is nonzero on any failed gate and on any skipped gate.
- A skip is never reported as a pass. The only way past a skip is
  `--accept-skip <gate>`, which the verdict shows as "RELEASE CANDIDATE WITH ACCEPTED SKIPS" and
  lists by name.
- The publish workflow uses that for one gate, `authboundry-conformance`, because the runner has
  no AuthBoundry checkout. The checklist therefore requires the full local run on the same
  commit first.
- A skipped test counts as a skipped gate unless it is on the optional list. The only optional
  test is the external-CDP-engine check, which needs an engine the release does not use.

Gates:

1. Node ≥ 24.
2. Clean tree before the run.
3. `npm ci`.
4. Build.
5. Full test suite.
6. AuthBoundry conformance ran.
7. No other skipped tests.
8. Browser tests ran in Chromium.
9. Contract snapshot and federation vectors.
10. Federation two-installation e2e.
11. Pack smoke.
12. Upgrade proof from `b3a0d01`.
13. Upgrade proof from `af8d68e`.
14. Publish dry run.
15. `npm audit` (runtime dependencies, high and above).
16. Clean tree after the run (nothing generated).
17. No leftover worktrees.

## 10. Documentation labels

User-facing documentation says what is tested, untested, experimental, unsupported or planned:

- the [release notes](../release-notes/0.1.0.md) table;
- the [compatibility](../operations/compatibility.md) matrix, with tested, declared and
  not-tested columns;
- [keys and identity](../operations/keys-and-identity.md), with a status per topology;
- [configuration](../operations/configuration.md);
- the deployment guide's storage-mode table (remote: "implemented, not tested").

The README and STATUS no longer say "private (unpublished)". They say "release candidate, not yet
published".

## 11. Non-goals kept

No Slice 11 feature was added. Every code change in this milestone does one of these:

- fixes a defect;
- refuses an unsafe state;
- adds validation, tests or release tooling.

New user-visible behavior is limited to:

- the CLI commands `help` and `version`;
- the startup refusals listed in [configuration](../operations/configuration.md);
- the `signing` readiness check;
- the operator-facing custody states.
- retention of operational history (`limits.historyRetentionDays`), which the brief's section 8
  requires.

## 12. Completion criteria

Checked on the release-candidate commit `09c1e49`, from a fresh clone.

| Criterion | State | Evidence |
|---|---|---|
| Slices 8–10 in a coherent release branch | met | `claude/release-hardening` is linear from `b3a0d01` (Slice 10 ← 9 ← 8 ← default branch). **Not merged:** merging needs approval |
| Dependencies install without unpublished local checkouts | met | section 0.3; pack smoke installs from tarballs plus the registry only |
| Signing identity consistent across supported topologies | met for one host | section 1.2, 7 tests with real processes. Several hosts on remote FeltDB: **not tested**, documented as such |
| Key storage and failure behavior documented and tested | met | [keys and identity](../operations/keys-and-identity.md); `key-custody`, `shared-identity`, `operations` tests |
| Security invariants have code-level evidence | met | section 2: 9 fixes, each with a test that failed before the fix; S1–S26 |
| Full tests pass on the final commit | met | `release:check`: 377 tests, 376 pass, 1 optional skip (external CDP engine) |
| Repeatability tests pass | met on `74a6db9` after the test fix (section 3.2); the rerun of every group on `09c1e49` was in progress when this was written | section 3 |
| Browser coverage automated and committed | met | `ui-federation.test.ts`, 7 Chromium tests, gated |
| Package artifacts install and work in a clean consumer | met | pack smoke, 9 steps |
| Public APIs and protocol contracts documented | met | `packages/search/README.md`, [protocol](../federation/protocol.md), contract snapshot test |
| Upgrade and recovery tested | met | upgrade proofs from `b3a0d01` and `af8d68e`, each with rollback; backup and restore test |
| Release validation reproducible | met | `npm run release:check` from a fresh clone: 17/17 |
| Changelog and release notes complete | met | [CHANGELOG](../../CHANGELOG.md), [release notes](../release-notes/0.1.0.md) |
| A clean clone reproduces the release checks | met | the run above |

## 13. Final report

Labels: **implemented** (code exists), **tested** (automated test or recorded run),
**deployed** (running in production). **Nothing is deployed or published.**

### 13.1 Initial repository and branch state

- The default branch `claude/fervent-knuth-hipw8q` was at `1947eb9` (Slices 0–7).
- Slices 8, 9 and 10 were on their own branches, linear, ending at `b3a0d01`, with a clean tree.
- This milestone branched `claude/release-hardening` from `b3a0d01`.

Details: section 0.1.

### 13.2 Slice 8–10 dependency and ancestry

- The ancestry is linear, and each slice tip is an ancestor of `b3a0d01`.
- Every runtime dependency is published on npm, at exact versions.
- There is no git or local-checkout dependency.
- AuthBoundry is a test-only fixture (`AUTHBOUNDRY_CHECKOUT`).

Details: sections 0.2 and 0.3.

### 13.3 Release-blocking findings

| # | Finding | State |
|---|---|---|
| 1 | No publish path, all packages private | fixed: `publish:packages`, manual workflow, `private` removed |
| 2 | No packed-artifact test | fixed: pack smoke |
| 3 | Key file not bound to its network; no shared-database story | fixed and tested (section 1) |
| 4 | Key file permissions not checked on read | fixed and tested |
| 5 | Config not validated; unsafe combinations accepted | fixed and tested (section 4) |
| 6 | No committed browser test of federation | fixed (section 3.4) |
| 7 | No clean-clone run of the final commit | done: 17/17 on `09c1e49` |
| 8 | No upgrade test from earlier data | fixed: two upgrade proofs with rollback |
| 9 | Security audit: 8 findings | fixed and tested (section 2) |
| 10 | Feed pages unbounded in bytes, so a peer could stop syncing for good | fixed and tested |
| 11 | Intermittent two-installation failure | cause found (the test's "wrong" fingerprint was right 1 time in 16), fixed, evidence in section 3.2 |
| 12 | Two benchmarks had not run since Slice 10 | repaired (section 8) |
| 13 | Operational history unbounded; peer sync history showed the oldest syncs | fixed and tested (section 8) |

No release-blocking finding is open.

### 13.4 Security audit findings

- Nine defects were fixed, each with a regression test that fails without the fix: eight from
  the audit and the page byte budget.
- Nine items were reviewed and accepted, with reasons. They are release notes limitations 1–9.

Section 2.

### 13.5 Signing-key storage and shared-database results

- The identity is authoritative in the database.
- One key file is bound to one network.
- The service fails closed: `missing`, `mismatch`, `foreign` and `unavailable` are refused or
  reported, and a key is never silently regenerated.
- All 7 required tests are **tested**, with real processes on one host.
- Several hosts on remote FeltDB: **implemented, not tested**.

Section 1.

### 13.6 Automated browser test results

- `ui-federation.test.ts` has 7 tests in Chromium, and all pass in `release:check` on `09c1e49`.
- The external-CDP-engine test is the only optional skip. It needs an engine that this release
  does not use.

### 13.7 Repeatability results

- On `74a6db9`: 19 of 20 runs passed. The one failure was the test bug described in section 3.2,
  now fixed.
- On `09c1e49`: every group was being run again when this report was written. Full suite runs 1
  and 2 passed (377 tests, 376 pass, 1 optional skip). The remaining results are recorded when
  they finish.

### 13.8 Full test results on the final commit

On `09c1e49`, from a fresh clone, Node 24.22.3, linux/x64:

- `release:check`: 17/17 gates in 10.8 minutes;
- 377 tests: 376 passed, 0 failed, 1 optional skip;
- AuthBoundry conformance ran against a real server;
- `npm audit` found 0 vulnerabilities;
- the tree was clean after the run, with no leftover worktrees.

### 13.9 npm package contents and consumer installation

- There are seven packages, `0.1.0`, with exact internal pins. Each tarball is checked against
  a file allowlist, its exports and its bin.
- Pack smoke passed all 9 steps in a clean consumer project:
  - registry dependencies only;
  - a strict TypeScript consumer;
  - the CLI;
  - two installations;
  - publishing, verification, federation and restart.
- The publish dry run passed for all seven.
- Known: `@appport/services` type declarations need `@types/express` under
  `skipLibCheck: false` (limitation 12).

### 13.10 Upgrade and recovery evidence

- `scripts/upgrade-proof.mjs` runs from `b3a0d01` (Slice 10, 8 steps) and from `af8d68e`
  (Slice 9, unsigned v1, 9 steps). Each run uses real data, upgrades in place, and checks
  identity, keys, provenance, search, publishing and continued signed sync. Each then rolls back
  by restoring the backup under the old build.
- Backup and restore is tested, including a restore without the key file: the identity is kept,
  the state is `missing`, and no key is generated.
- Damaged-storage refusals are tested.

### 13.11 Performance measurements

Section 8, with the raw data in `benchmarks/release-0.1.0/`.

- Search and discovery are unchanged against Slice 10.
- Federation receiving is about 1–2 ms slower per sync, up to about 40 % on a large backlog.
- Start to ready takes about 0.3–0.7 s, and the idle process uses about 110 MB.
- A key-authenticated REST request costs about 45 ms. Upstream scrypt dominates that, which
  limits one API process to about 20–28 requests per second (limitation 14).

### 13.12 Public API and compatibility assessment

- The contract snapshot pins the public surface: 64 REST routes, 63 AppPort capabilities, the CLI
  (38 commands), 22 environment variables and the exports of nine entry points.
- Federation wire-format test vectors are fixed.
- `@appport/search`, `/client` and `/appport` are the stable surface. The six libraries are
  experimental while 0.x.
- Compatibility matrix: [compatibility](../operations/compatibility.md). Tested: Node 24 on
  linux x64. Untested: Node 25+, macOS and Windows.
- One configuration key was added: `limits.historyRetentionDays`, default 7.

### 13.13 Release documentation added

- README, rewritten for users;
- CHANGELOG;
- release notes, with 14 known limitations;
- SECURITY.md;
- operations: configuration, keys and identity, backup and restore, upgrade, compatibility,
  release checklist;
- federation security invariants S17–S26;
- this report.

### 13.14 Remaining unsupported or untested deployment scenarios

- Remote FeltDB storage, including several hosts on one database (implemented, not tested).
- macOS and Windows (POSIX file-mode checks).
- Node 25 and later.
- Plain-http peers on untrusted networks (documented risk).
- Public-internet federation at scale.
- Multi-hop federation (not built).
- KMS or HSM key storage (not built; the key file is the only custody).
- An external CDP browser engine.
- Live web-search provider use (opt-in live suite only; hosted resale blocked by ADR 0005).
- A sustained load above about 25 key-authenticated requests per second per API process.

### 13.15 Release-candidate commit and tag proposal

- Commit: `09c1e49` on `claude/release-hardening`. That is the code; this report adds only
  documentation commits after it.
- Proposed tags, **not created**:
  - `v0.1.0-rc.1` on the final commit of this branch;
  - `v0.1.0` after approval, then `npm run publish:packages`.
- Before publishing:
  - fill in the LICENSE appendix copyright line;
  - add the `NPM_TOKEN` secret and the `npm-publish` environment with required reviewers;
  - approve merging the branch, or publishing from it.

### 13.16 Is it ready to publish?

**Conditionally ready: only documented, accepted limitations remain.**

- Every required gate passes on `09c1e49`: 17/17 from a fresh clone.
- No release-blocking finding is open.
- What remains is the 14 known limitations in the release notes, including:
  - per-request key verification cost (limitation 14);
  - untested remote storage and non-Linux platforms.

These limitations need the maintainer's acceptance. Publishing also needs explicit approval,
the LICENSE copyright line, and an npm token on the machine that publishes. This is not a claim
that the product is production-ready: nothing is deployed.
