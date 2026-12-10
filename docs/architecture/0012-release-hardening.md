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
