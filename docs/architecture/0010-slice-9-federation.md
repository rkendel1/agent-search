# Slice 9 — Federated Search Network

Status: implemented and tested on branch `claude/slice-9-federation`, starting from Slice 8
(`9ea4a55` implementation, `eb3665d` verification record, on `claude/slice-8-verification`).
Not merged, published or deployed. Slice 8 is not merged either; this branch builds on it.

Section 0 was written from the inspection, before any code changed.

## 0. Inspection

### 0.1 Repository state at the start

- Branch `claude/slice-8-verification`, clean working tree, latest commit `eb3665d`. The
  default branch `claude/fervent-knuth-hipw8q` holds Slices 0–7.
- Slice 8 evidence: clean clone of `9ea4a55` passed 254 tests (252 pass, 2 skipped).
  AuthBoundry conformance passed 10/10 against `b41ffaa`.
- No federation code, peer model, network identity, remote-source kind or export feed
  exists. `SourceKind` is `publisher | crawler | search-provider | directory |
  protocol-probe | operator`.

### 0.2 Security prerequisite: how a retrieved document establishes identity

The exact path:

1. **Retrieval** (`packages/retrieval/src/web.ts`). The Retriever follows up to
   `maxRedirects` redirects. Same-origin enforcement (`sameOriginRedirects`) is **off by
   default** and no discovery run turns it on. Only https→http downgrades are refused. The
   redirect chain is returned in `redirects[]`, but the pipeline keeps only its length
   (`summarize`).
2. **Parsing** (`packages/ingest/src/pipeline.ts` `#executeDocument`). The adapter receives
   `context.url = r.url`: the **final** URL after redirects, not the requested one. The
   task, the run and the publication or verification that started it all refer to the
   requested URL.
3. **Identity declaration** (adapters). Identifiers are taken from the document's
   **content**:
   - A2A: `a2a-agent-card` = the final URL, plus one `api-endpoint` per interface URL the
     card declares, on any origin.
   - The card's `provider.url` becomes an `organization` observation, with a `name`
     statement, on whatever origin it names.
   - OpenAPI: `servers` and operation references.
   - MCP: `mcp-endpoint` remotes on any origin, and `mcp-registry-name`.
4. **Resolution** (`packages/core/src/ledger.ts` `#resolve` / `#observeOnce`). **Any**
   strong identifier that matches an existing identifier record attaches the observation to
   that resource. Every unclaimed identifier is then **claimed** for it. The ledger has no
   notion of which origin may speak for an identifier.

Consequences, independent of redirects:

- **Attachment through a declared foreign identifier.** A card at `https://evil.example`
  that declares the interface `https://bank.example/a2a` attaches to Bank's agent. It adds
  its statements to that resource (they appear as a second crawler source, or as a
  conflict), and claims `a2a-agent-card: https://evil.example/...` as an identifier *of
  Bank's agent*. From then on, anything served at evil's URL is Bank's agent.
- **Publisher impersonation.** The same card's `provider.url = https://bank.example` adds
  a `name` claim to Bank's organization resource, and a `published_by` edge from the
  attacker's agent to Bank's organization.
- **Registered resources are exposed too.** Slice 7 registration only guards *publisher*
  observations (`options.registrant`). A crawler observation can still attach to a
  registered resource through a declared identifier.

Redirects make this easy to trigger: a requested URL on origin A that redirects to B yields
B's content, parsed under B's URL but reported as the result of A's task. Slice 8 fixed only
the verification decision (`cross-origin-redirect`). The identity attachment underneath it
remained.

**Decision: bind identity to authority, at the ledger boundary.**

- An observation from untrusted content carries an `authority`: the origins it was actually
  retrieved from. That is the final origin of the retrieval, or for a submitted document
  the publication's proven origin and the publisher.
- **The rule.** A strong identifier may be used to *resolve* (attach to an existing
  resource) or be *claimed* only if its own authority is within the observation's
  authority:
  - URL-valued schemes: the identifier's origin.
  - `mcp-registry-name`: the registry host.
  - `publisher-ref`: the publisher id.
  - `federation-ref`: the network id.
- **Everything else is declared-only.** Other identifiers are kept on the observation as
  `declaredIdentifiers` (provenance, visible) and never establish identity.
- **No in-authority identifier at all.** An observation with none is refused
  (`INVALID_INPUT`). The pipeline records that as a finding.
- **Relationship targets.** Edges may still point at existing resources. However:
  - an identifier outside the authority is never claimed for a new target;
  - authority-asserting kinds (`published_by`, `belongs_to`) never resolve to a resource
    outside the authority. They are recorded as unresolved, with the reason.
- **Publication and verification runs refuse cross-origin redirects**
  (`sameOriginRedirects`). A redirect can therefore never move the authority behind a
  publication: the run fails as `redirect-blocked`.
- **Crawler runs** may still follow a cross-origin redirect. The content is then bound only
  to the final origin, and the redirect chain is recorded in the task outcome and the
  retrieval statement.

### 0.3 What exists that federation can use

| Area | Exists (verified in code) | Where |
|---|---|---|
| Ledger | Observations, statements, relationships, lifecycle events (retire/reactivate with reason and actor), registrations, verifications, associations, change journal | `packages/core/src/ledger.ts` |
| Durable records outside the ledger's resource model | FeltDB collections in the same store (publications, schedules, watermarks) | `publications.ts`, `verification.ts`, `due.ts` |
| Scheduling | Worker pass → `tick()` per service; earliest-due watermark; hash-indexed `inFlight` | `due.ts`, `runtime.ts` `SearchWorker` |
| Safe retrieval | GET-only Retriever: destination policy (no private ranges unless configured loopback dev ports), size, time and redirect limits. **No credentials** are ever sent. | `packages/retrieval` |
| Verification | `VerificationService` enrol/request/tick/evaluateRun; subjects resolved from identifiers; protocol support table | `verification.ts` |
| Publication views | `PublicationService.get` (state, resource, capabilities, ownership, refresh); public/org scopes; lifecycle | `publications.ts` |
| Authorization | Permissions checked by `services.authorize` per capability; keys with scopes; publisher keys | `authority.ts`, `app.ts` |
| Index | Projection of resources to documents; capability facet; labels; evidence ranking; capability detail with providers and assurance | `packages/index` |
| Surfaces | AppPort capabilities, REST mapping table, operator CLI, publisher CLI, UI (`/ui`, `/ui/publisher`) | `packages/search` |
| Export / import | **None.** Rebuild is ledger → index only. There is no feed and no cursor contract. | — |

### 0.4 Reuse / build / gap

| Need | Decision |
|---|---|
| Identity boundary | **Build** the authority rule in `ledger.observe` (above). **Reuse** the retriever's `sameOriginRedirects`, enabled for publication, verification and federation runs. |
| Network identity | **Build** a durable network record (`net_…` id, name) created at first start in the existing store. Peers pin it at registration. A URL alone never identifies a peer. |
| Export feed | **Build** a small read-only feed on the serving side: one feed record per eligible publication, re-sequenced when its exported view changes. Pages are ordered by sequence. The cursor carries a feed epoch. Eligible: public-scope publications in published, retired or suspended state. The detail view is computed from the existing publication view and verification status. No second ledger. |
| Peer credential | **Reuse** API keys: a peer gets a key with a new permission `search.federate` (feed reads only). The consuming side stores the *name of an environment variable* holding it, never the secret. |
| Peer retrieval | **Extend** the Retriever with an explicit `authorization` header. It is allowed only with same-origin redirects, so credentials never follow a redirect elsewhere. Destination policy, size and time limits are unchanged. |
| Peers, cursor, policy, history | **Build** `federation_peers`, `federation_imports` and `federation_syncs` collections, plus a `federation` watermark, in the existing store. The sync pass is a worker `tick()`, like publications and verification. No second scheduler and no in-memory queue. |
| Imported resources | **Reuse** `ledger.observe` with a new source kind `federation` and a new strong scheme `federation-ref` (`<network>/<remote resource id>`), bound by the authority rule to that network. An import is a distinct resource; it never attaches to a local one. Retirement: **reuse** lifecycle retire/reactivate. |
| Remote evidence | Statements from source `federation:<network>` (`federation.provenance`, `federation.publisher`, `federation.remoteVerification`). **Never** ledger verification records. |
| Local verification of imports | **Reuse** `VerificationService`. The subject is the import's canonical URL. The run binds the retrieved description to its own origin's resource. The import receives Search's own result plus a `federation:declared-consistency` comparison with what the peer described. `same-contract` association: **reuse**. |
| Search experience | **Extend** the projection with a `federation` block, and the reader with peer-policy filters (hidden peers; local verification required). Ranking is unchanged: federation is not a signal. |
| Operations | **Extend** AppPort capabilities, REST, the operator CLI, and a `/ui/federation` page in the style of the publisher dashboard. |
| Gaps (not built) | Push, gossip, automatic peer discovery, re-export of imported publications (transitive federation), cross-network grants. |

---

# Slice 9 report

Sections 1–13 follow the brief's completion list. Section 0 above is the inspection, written
before any code changed.

## 1. Initial state

See 0.1. In summary:
- Slice 8 was complete on `claude/slice-8-verification` (`eb3665d`), not merged.
- There was no federation code of any kind.
- A security weakness was found during inspection (0.2): content could attach to existing
  resources through identifiers it merely declared, made easy by cross-origin redirects.
- **Branch.** This work is on a dedicated branch, `claude/slice-9-federation`, created from
  `eb3665d`, following the per-slice branch convention. It is not on the session's default
  development branch: pushing there would have carried the unmerged Slice 8 commits with it,
  which amounts to merging Slice 8 without approval.

## 2. Reuse / build / gap

See 0.4. Every row was implemented as decided. One change from the plan: the brief's
"reuse the scheduling/watermark model" turned out to need a further rule, found by the
benchmark: a peer with a backlog is due again at once (section 9).

## 3. Decisions and ADR

[ADR 0008: Federation shares discovery, not authority](../adr/0008-federation-trust-and-provenance.md).
- **Identity bound to retrieval authority.** Enforced in the ledger, so every writer gets it.
- **Network identity pinned.** Peers are configured, never discovered.
- **Pull-only and read-only**, with a dedicated `search.federate` key, held by the receiver
  as an environment variable name.
- **Imports are their own resources** under the peer's network authority.
- **Remote evidence is labelled claims.** The receiver verifies independently with the
  existing VerificationService.
- **Removal withholds and keeps.** Removing a peer withholds its imports and keeps all
  provenance.
- **Not a ranking signal.** Federation does not affect ranking.
- **One browser exception.** An operator key may be used from this instance's own
  `/ui/federation` page, on peer and import routes only. The server sets the route marker
  and drops any marker a client sends.

## 4. Protocol and version

`appport-search-federation` version 1:
[protocol](../federation/protocol.md). Operations:
- `GET /v1/federation`: info and compatibility;
- `GET /v1/federation/changes`: an epoch-bound, opaque cursor, at most 100 records per page,
  with a settle horizon;
- `GET /v1/federation/publications/{id}`.

Records carry a content `revision`. Tombstones carry `lifecycle: withdrawn`.

## 5. Files changed

`git diff --stat eb3665d..1e81105`: 44 files changed, +4,776 / −49.

| Area | Files |
|---|---|
| Identity authority (prerequisite) | `core/src/{model,identifiers,ledger,index}.ts`, `ingest/src/{pipeline,publishing,publications,verification}.ts`, `retrieval/src/{types,web}.ts` |
| Federation (serving and receiving) | `ingest/src/federation.ts` (new), `ingest/src/index.ts`, `ingest/src/publications.ts` (feed touch), `ingest/src/verification.ts` (federated subjects, declared consistency) |
| Index and API | `index/src/{projection,reader,api,index}.ts` |
| Product | `search/src/{app,authority,cli,config,http,runtime}.ts`, `search/ui/federation.{html,js}` (new) |
| Tests | `ingest/test/{identity-authority,federation}.test.ts` (new), `search/test/{federation,federation-cli}.test.ts` (new), updates to `ingest/test/{publishing,verification}.test.ts` and `search/test/{product,universal}.test.ts` |
| Benchmarks | `benchmarks/federation-sync.mjs`, `benchmarks/federation/2026-12-10-{memory,disk}.json` |
| Docs | this report; ADR 0008; `docs/federation/{protocol,security}.md`; `docs/guides/federation.md`; `docs/EVIDENCE.md`; `STATUS.md`; `README.md` |

## 6. Security issues found and fixed

| Issue | Found | Fix | Proof |
|---|---|---|---|
| Content could attach to, and claim identifiers for, an existing resource by declaring its URL. Registered resources were included. | Inspection (0.2) | Authority rule in `ledger.observe`; final-origin binding in the pipeline | `identity-authority.test.ts`: 5/5 pass here; the same tests fail 5/5 on `eb3665d` |
| A cross-origin redirect moved content to another origin's identity | Inspection | Strict runs refuse it (`sameOriginRedirects`); crawler runs bind to the final origin and record the chain | same |
| A publisher-submitted document could name identifiers outside the proven origin | Inspection | Submissions are checked against the publication's authority (`publish.outside-authority`) | `publishing.test.ts` "a submitted document cannot speak for another origin…" |
| A credential could follow a redirect | Design review (new code) | The Retriever's `authorization` forces same-origin redirects | `federation.test.ts` "credentials never follow a redirect…" |
| A large backlog drained one bounded sync per *interval* (10,000 records ≈ 5 h) | Benchmark | A peer stopped at its page bound is due again at once | `federation.test.ts` "backlog…"; benchmark large set |
| A federated capability showed "Published by unknown": the publisher statement was recorded on the provider import only | Real-browser check | Capability imports carry the same `federation.publisher` statement (as the originating network's claim) | e2e "4" |
| The capability detail labelled a peer's text "Publisher's description" | Real-browser check | Labelled "as the originating network lists it" for federated capabilities | manual browser run |
| The admin page could not work without a browser exception for admin keys | UI test | A narrow, server-marked exception (I17) instead of allowing admin keys from browsers generally | `search/test/federation.test.ts` "browser: …" |

## 7. Tests and results

| Suite | Result |
|---|---|
| Full `npm test`, clean clone of `1e81105` (section 10) | **283 tests: 281 pass, 0 fail, 2 skipped**. ingest 80 (identity 5, federation security 10, publishing 12); search 97 (two-installation 10, CLI 2). |
| Repeats | Ingest federation, identity and publishing tests: 3 × 27/27. Two-installation tests: 8 consecutive runs of 10/10 after the race fix below. CLI tests: 3 × 2/2. |
| AuthBoundry conformance (`AUTHBOUNDRY_CHECKOUT=/home/user/authboundry`) | 10/10 |
| Real-browser check of `/ui/federation` against two CLI-started installations | add peer, enable, sync, review shown and approved, sync history, remove. No page errors. CSP set. |

**Intermittent failure found and fixed (test race, not product).** In the first repeats the
two-installation test failed 8 of 12 in 3 of 11 runs.
- **Cause.** Enabling the peer makes it due at once. B's own worker sometimes synced it
  before the test's operator syncs did, and held both records. The test counted only the
  syncs it triggered, so it waited for "held" counts that had already been recorded by the
  worker's sync.
- **The diagnostic was misleading.** The timeout message was built once, at call time, and
  showed `syncs: []`. It is now evaluated lazily.
- **Fix.** The test now checks every sync of the peer since the step began, scheduled ones
  included.
- **Result.** 8 consecutive passes afterwards.
- **Note.** One earlier failing run also overlapped with a rebuild of `dist/` and a browser
  check that I ran at the same time. That run is not counted as evidence either way.

Security coverage by invariant: [docs/federation/security.md](../federation/security.md).

## 8. Two-installation evidence

**Setup** (`packages/search/test/federation.test.ts`):
- **A** is a separate operating-system process, `node dist/src/cli.js start`, with its own
  data directory, port, keys and network id. It was initialised and administered through
  its CLI and REST API.
- **B** is a full Search runtime with its own HTTP server, worker and store.
- B reaches A only over HTTP, with a federation key A issued.
- Fixture origins D (Alice's) and E (Carol's) serve real A2A and OpenAPI documents taken from
  the specs' samples. Ownership on A was proven with real HTTP challenges.

**No mocked peer client is used.** B's `FederationService` uses the production Retriever
against A's real API.

| Brief step | Evidence (test) |
|---|---|
| 1 A publishes; 2 B registers A pinned by network id with a key A issued; 3 B syncs | "1-3": the federation key reads the feed only (403 on search, admin key 403 on the feed). The peer is added disabled with the least permissive policy. The key is never stored. A disabled peer is skipped. Default review holds 2 records out of B's ledger; approve applies one. A second sync is idempotent. Peer state `ok`, network name learned, cursor saved. |
| 4 Provenance and ownership kept apart | "4": the identifier is `federation-ref` `<netA>/<A's resource id>`. B's id differs from A's. `publishedBy` is stated by A ("did not verify"). The first network is A; the introducing peer is B's peer. B holds no registration and no ownership check. Every claim is attributed to the peer as declared; `peerAsserted`. |
| 5 B verifies independently; 6 Local and remote evidence reported separately | "5-6": B's descriptor check passed, from B's own discovery run that fetched D itself. Local `verified`, `matchesRemoteReport: true`. Remote labelled "not as verification here", asserted by A. Every verification record on B is B's own; none of A's. `same-contract` with B's own observation, not merged. Visible in search as `federated`. No ranking signal mentions federation. |
| 7 A changes it; 8 B receives incrementally; 9 Contract change recorded | "7-9": one record received, the cursor advanced, the history holds both revisions. B's change detection shows the new `ferry-timetable` capability, found in search. |
| 10 A retires it; 11 B retires the import and keeps history | "10-11": status `retired`. Actor `federation:<peer>` with reason "originating network". History and checks are kept. Gone from default results. |
| 12 A goes down; 13 B keeps working | "12-13": A's process is stopped. The sync fails as `unavailable` with backoff, and the last success is kept. The active import is still active and searchable, with `remoteAvailable.peerState: unavailable`. B's own publication (Carol on E, published on B while A is down) is served as `local`. |
| 14 B cannot invoke | "14": the AppPort manifest has no invocation capability. Neither installation contacted the agent's endpoint or sent credentials to the origin. |
| 15 A cannot modify B | "15": A's federation key gets 401 on B's admin and feed routes. B's peer history contains only B's operator. Carol's resource has no federation claim and is still registered to Carol. B's feed exports Carol only (no transitive re-export) and never mentions A. |
| Restart | "restart": after B restarts, its peers, cursor, imports and history are unchanged, and a sync continues from the saved cursor. |
| Browser boundary | "browser": the `/ui/federation` page and script are served with CSP. Same origin succeeds on peer routes. A cross origin, or a client-set marker header, gets 403. Key issuing and publisher creation get 403 from the page. A reader key gets 403. |

**CLI** (`federation-cli.test.ts`): both installations are driven by the real binary:
- `federation info`, `key create`;
- `peer add` (rejects a URL as network id; default policy);
- `sync` while disabled is skipped;
- `enable`, `policy` (partial update keeps the rest), `sync`, `show`, `syncs`, `imports`;
- the key is not present anywhere in B's data directory;
- a sync without the variable fails with `no-credential`;
- `federation reset-feed` on A makes B reset its cursor;
- `remove`; a removed peer cannot be re-enabled.

**Browser**: a manual real-browser run (Playwright Chromium) against two CLI-started
installations with a real publication on A.
- `/ui/federation`: add, enable, sync, review shown and approved, sync history, remove.
- `/ui` with an origin-bound reader key: the federated results show the "federated" chip and
  "Listed by another Search installation: Installation A, via peer Installation A".
- The capability detail's Discover step shows:
  - the publisher as stated by A, "not verified here";
  - first recorded by A, introduced by the peer;
  - "Checked here: verified …; matches what the peer described";
  - the peer's state and last sync.
- There were no page errors. The script is not committed; it was a
one-off check, and the browser boundary is covered by the committed HTTP test above.

## 9. Benchmarks

`node benchmarks/federation-sync.mjs [--store memory|disk]`. Peers are real HTTP servers on
loopback. Records follow the receiver's full path: fetch, bounds, `checkRecord`, ledger
observation, import record, cursor save. The receiver's later independent verification of
each import is not included: it runs on its own schedule, and Slice 8 measured it.

Node v24.22.3, 4 CPUs. Results in `benchmarks/federation/2026-12-10-{memory,disk}.json`.

| Scenario | memory | disk (FeltDB on local disk) |
|---|---|---|
| Idle worker pass (watermark not due: no peer read) | 0.016 ms median | 0.028 ms median |
| One peer, no changes (info + one empty page; forced sync) | 3.9 ms | 8.0 ms |
| Small change set: 10 new records | 37 ms (3.7 ms/record) | 79 ms (7.9 ms/record) |
| Large set: 1,000 records, pages of 100, 5 pages per sync | 2 worker passes, 775 + 684 ms; 1.46 ms/record | 2 passes, 2,711 + 2,743 ms; 5.46 ms/record |
| Forced full re-read after a 410, nothing changed (1,000 records) | 3 syncs, 56 ms total | 3 syncs, 95 ms total |
| 6 peers in one pass: 4 × 20 records, 1 answering 503, 1 refusing connections | 130 ms; failing peers backed off 1 min | 562 ms; same |
| Pass right after (failed peers backing off, others not due) | 0 ms, not scanned | 0.1 ms, not scanned |

**Finding and fix.** The first run drained the 1,000-record set in 2 *syncs* separated by a
full interval (15 min), because a bounded sync scheduled the next one by interval. It now
schedules a peer that stopped at its page bound as due at once. The large set drains in
consecutive worker passes, each still bounded to 5 pages.

Export-side cost (A building pages) was not benchmarked separately. In the two-installation
test, A serves each page in under 50 ms with a handful of publications. A feed of many
thousands of publications was not measured.

## 10. Clean clone

Fresh `git clone --branch claude/slice-9-federation` of the pushed branch at `1e81105`, then
`npm ci` (Node v24.22.3; 0 vulnerabilities) and `npm test`:

| Package | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| core | 40 | 40 | 0 | 0 |
| retrieval | 13 | 13 | 0 | 0 |
| ingest | 80 | 80 | 0 | 0 |
| index | 20 | 20 | 0 | 0 |
| browser | 13 | 12 | 0 | 1 |
| web | 20 | 20 | 0 | 0 |
| search | 97 | 96 | 0 | 1 |
| **Total** | **283** | **281** | **0** | **2** |

Exit code 0. The skips are the opt-in AuthBoundry conformance test (run separately: 10/10)
and the browser-package test skipped since Slice 8.

## 11. Implemented vs designed-only

| Implemented and tested | Designed or documented only |
|---|---|
| Identity bound to retrieval authority (ledger, pipeline, publishing) | — |
| Network identity, feed with epochs, settle horizon and tombstones; `federation reset-feed` | — |
| Peers: pinned id, env-var credential, policy, enable/disable, remove, history, backoff, lease, backlog draining | Re-adding a removed peer (a conflict today) |
| Imports with provenance; remote lifecycle; review, approve and reject; ignore | Signed records; transitive federation |
| Independent verification of imports; declared consistency; associations | — |
| Results and capability detail with origin, publisher, first network, introducing peer, local and remote verification, availability; shown in `/ui` (a "federated" chip and provenance line on results; the Discover step of capability detail) | — |
| REST, AppPort, CLI, `/ui/federation` | — |
| Two real installations end to end | Installations on the public internet (not authorized; never run) |

## 12. Limitations

- **One hop.** Imports are never re-exported, so C cannot learn A's publications through B.
- **Ordering assumption.** The feed assumes a write commits within the settle window (2 s)
  of the time its sequence was taken. A later commit behind a reader's cursor is picked up
  only when that publication changes again, or after `reset-feed`.
- **Duplicates by design.** B's own check of an import's canonical URL also creates (or
  updates) B's local crawler resource for that URL. It is linked to the import by
  `same-contract`, never merged.
- **Remote verification is a snapshot.** It is taken at the time A served the record, and
  shown with its `checkedAt`.
- **Updates under review.** Under `updates: review`, the previously approved revision stays
  in the ledger until the operator approves the new one. Lifecycle changes bypass review.
- **Suspension maps to local suspension.** A remote `suspended` suspends the import.
- **Removed peers cannot be re-added.** The network id stays pinned to the removed peer's
  history.
- **Reused label.** `declared-mismatch` is shared by publisher and federation consistency
  checks. The target (`federation:declared-consistency`) distinguishes them.
- **Library bypass.** `ledger.register()`, the library API Slice 7 uses for publisher
  registration, is not authority-bound. Every network-facing path is. A library caller can
  still register any identifier.
- **Untested scale.** The export side was not benchmarked at scale, nor were more than 6
  peers in one pass.
- **No public-internet test.** Federation between installations on the public internet was
  not run.

## 13. Commits and branch

Branch `claude/slice-9-federation`, from `eb3665d` (Slice 8 report, branch
`claude/slice-8-verification`). Not merged, published or deployed.

| Commit | What |
|---|---|
| `c97f5ea` | Bind recorded identity to the origin content was retrieved from (security prerequisite) |
| `c867936` | Federated discovery between independently operated installations |
| `6cf2213` | Federation operations (UI, `reset-feed`), backlog draining, benchmarks and docs |
| `1e81105` | Provenance in the search page, capability publisher statement, test race fix, report |
| (this commit) | Report: clean clone and commit list |

Nothing was merged, published to npm, deployed, or pushed to any other branch or repository.
