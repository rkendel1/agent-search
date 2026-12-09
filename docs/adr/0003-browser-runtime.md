# ADR 0003: Browser runtime engine

Status: accepted (Slice 3). Date: 2026-12-09.

## Context

Some pages have content only after JavaScript runs. The brief requires a real browser as a separate capability:

- SSRF controls on every navigation and subresource;
- no forms, purchases or downloads;
- robots.txt respected;
- evidence that distinguishes rendered content from HTTP retrieval.

The user asked whether Obscura (Rust, headless, CDP-compatible) could be the native browser.

## Decision

**Chromium, through `playwright-core` 1.63.0.**

- It is launched with host resolution disabled.
- Every request is intercepted and fulfilled from Search's Retriever.
- Full model: [browser security guide](../guides/browser-security.md).

**Obscura is not used.**

- With the user's approval, Obscura 0.2.8 was downloaded (x86_64 Linux; SHA-256 matched the release `SHA256SUMS`).
- It was tested with the engine conformance test (`packages/browser/test/engine-conformance.test.ts`), which checks that every request kind is intercepted and that nothing reaches a loopback server.
- Chromium had 0 escapes.
- Obscura had **3 escapes**: `<link rel=stylesheet>`, CSS `@import` and dynamic `import()` reached the server directly. This matches its README, which says Fetch interception covers main documents.
- It also ships a stealth/anti-detection mode, which this product must not use. And it renders with a non-Chromium engine, so pages may render differently from real browsers.

## Alternatives considered

- **Obscura behind an egress proxy** (`--proxy` pointing at a Retriever-backed proxy). This could close the escapes without trusting interception. It is not built: it adds a proxy component, and it needs its own conformance evidence.
- **Full Playwright** (bundled browsers). Rejected because `playwright-core` with a provisioned Chromium avoids a postinstall download, and CI installs Chromium explicitly.

## Consequences

- Chromium is heavier than Obscura (process memory). Concurrency is capped per process and the browser is off by default.
- An engine is acceptable only if it passes the conformance test. Setting `APPPORT_SEARCH_CDP_URL` runs that test against any CDP endpoint, so engines can be re-evaluated with evidence rather than opinion.
