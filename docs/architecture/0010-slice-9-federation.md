# Slice 9 — Federated Search Network

Status: implementation on branch `claude/slice-9-federation`, starting from Slice 8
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
