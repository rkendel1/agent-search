# Release checklist

A release candidate is not an authorized publication. Every step below that publishes, tags or
merges needs the maintainer's explicit approval.

## Candidate

1. Branch is up to date. History is linear, and the working tree is clean.
2. The version is bumped in the root and all seven `package.json` files. The internal pins match.
   `CHANGELOG.md` has the entry, with "Breaking" and migration notes.
3. Run the full gate locally, with AuthBoundry:

   ```bash
   AUTHBOUNDRY_CHECKOUT=/path/to/authboundry npm run release:check -- --report release-check.json
   ```

   It runs these gates:
   - Node version;
   - clean tree;
   - `npm ci`;
   - build;
   - the full test suite (browser tests in Chromium, the contract snapshot, federation e2e,
     operations, config validation, shared-identity processes);
   - AuthBoundry conformance;
   - pack smoke in a clean consumer;
   - upgrade proofs from the two previous builds, with rollback;
   - publish dry run;
   - `npm audit` (runtime dependencies, high and above);
   - no generated files and no leftover worktrees.

   Any failure, or any skipped gate, means **not a candidate**.
4. Run it from a fresh clone of the pushed commit, so nothing local is relied upon.
5. Record the commit, the report and the environment in the release notes.

## Publish (approval required)

1. Approval to publish this exact commit and version.
2. Tag: `git tag -s v<version> <commit>`, pushed only with approval.
3. Publish, either:
   - locally: `NPM_TOKEN` in the environment or in `.env.local` (gitignored, never committed),
     then `npm run publish:packages`; or
   - in GitHub Actions: run the `publish` workflow (manual, `dry_run` true by default) with the
     `NPM_TOKEN` repository secret. Protect the `npm-publish` environment with required
     reviewers. That workflow runner has no AuthBoundry checkout, so it accepts that one gate as
     skipped and says so. Step 3 of the candidate (the full local gate on the same commit) is
     therefore mandatory first.

   The script checks:
   - versions and pins;
   - each tarball's file list against an allowlist;
   - `npm whoami`;
   - versions already on npm are skipped, so a re-run after a partial failure is safe;
   - each published version is checked with `npm view`.

   It publishes in dependency order: retrieval, web, core, index, browser, ingest, search.
4. After publishing, install into an empty project and run the smoke steps against the
   registry: `npx @appport/search@<version> version`, then `init` and `start`.
5. A GitHub release with the release notes (approval required).

## If something goes wrong

- npm does not allow re-publishing a version. Fix forward with a patch release.
- `npm deprecate @appport/search@<version> "<reason>"` marks a bad version. `npm unpublish` is
  possible only within 72 hours, and only if nothing depends on the version. Avoid it.
- A leaked token: revoke it on npmjs.com, rotate the GitHub secret, and audit the published
  versions.
