# AppPort adoption example

- `invoicing-app.mjs`: a real AppPort application with `invoice.create`, `invoice.get` and, in release 2, `invoice.void`. It is built only with `@appport/core`, `@appport/server` and `@appport/authorization`, and does not depend on Search. The bearer tokens in it are example credentials for local use.
- `walkthrough.mjs`: runs Search in-process against that application, then takes one capability from discovery to an authorized AppPort call. Each line it prints says which system did the step.

Run it from the repository root on Node 24 or later:

```bash
npm ci && npm run build
```

```bash
node examples/appport-adoption/walkthrough.mjs
```

The application can also be run on its own (`node examples/appport-adoption/invoicing-app.mjs 4100`) and ingested by a local Search started with `APPPORT_SEARCH_DEV_LOOPBACK_PORTS=4100`.

The guide is [docs/guides/appport-adoption.md](../../docs/guides/appport-adoption.md). `packages/search/test/adoption.test.ts` runs both files as part of the test suite.

The grant in the walkthrough comes from AppPort's `MemoryDelegatedAuthority`. A production application would use AuthBoundry through the same `DelegatedAuthorityVerifier` hook; that path is not tested here.
