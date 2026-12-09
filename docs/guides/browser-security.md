# Browser runtime: security model

`search.browse` renders one public page in a real browser, for pages whose content exists only after JavaScript runs. It is **off by default** (`APPPORT_SEARCH_BROWSER=1` enables it) and needs the `search.browse` permission. It is a separate capability from search: searching never opens a browser.

## The browser has no network

Chromium is launched with `--host-resolver-rules=MAP * ~NOTFOUND`, so it cannot resolve any hostname itself. Background networking, component updates, DNS-over-HTTPS and non-proxied WebRTC UDP are disabled.

Every request the page makes is intercepted (`context.route("**/*")`) and **answered from Search's Retriever**. That is the same component that fetches for ingestion, with the same destination policy:

- public unicast addresses only;
- allowed ports only;
- DNS resolved, checked and pinned per hop;
- every redirect revalidated;
- size, decompression and time limits.

A request that interception does not answer fails name resolution and cannot leave the machine.

Redirects are not handed to Chromium. The Retriever follows and validates them, and the runtime then navigates directly to the validated final URL. Chromium does not route the hop after a fulfilled 3xx, so letting it follow redirects would fail closed in any case.

The conformance test (`packages/browser/test/engine-conformance.test.ts`) runs a page against a loopback server that must never be reached. The page uses:

- a document, image, script, `fetch` and XHR;
- a POST;
- an iframe, a stylesheet, CSS `@import` and a font;
- a dynamic `import()` and a worker.

The test passes only if every request was routed and nothing reached the server.

## What a page may do

| Allowed | Refused (logged with a reason) |
|---|---|
| GET and HEAD | Any other method (`method`) |
| Subresources of the page itself | Frames (`frame`) |
| | Media, WebSocket, EventSource, manifests, text tracks, pings (`resource-type`, `websocket`) |
| | Non-http(s) schemes (`scheme`) |
| | Any top-level navigation the runtime did not start (`page-navigation`) |
| | `form.submit()` and `requestSubmit()`, which throw `SecurityError` |
| | Submit events, `window.open` and `sendBeacon` |
| | Downloads |
| | Service workers |
| | Every permission prompt (no permissions are granted) |

- Each inspection uses a fresh, empty context, with no cookies, storage, profile, credentials or files.
- Nothing is typed into a page. There are no logins, purchases or other consequential actions. Form submission is disabled before the page's own scripts run, so no request is ever created. The acceptance test asserts that zero POSTs reached the fixture.
- Interactions are off unless `APPPORT_SEARCH_BROWSER_INTERACTION=1`, and even then they are bounded:
  - expand `<details>` and non-submit `aria-expanded` controls outside forms;
  - scroll up to 10 viewports;
  - follow up to 5 links (same-origin by default), each checked against robots.txt;
  - take a screenshot.
- Robots.txt is checked for the start page, for followed links, and for document and data requests. If robots.txt cannot be fetched because the destination is refused by policy, the result is `retrieval-failed` with the policy category, not a misleading `robots-disallowed`.

## Limits

These are the defaults for one inspection (`DEFAULT_BROWSER_LIMITS`):

| Limit | Default |
|---|---|
| Wall time | 30 s |
| Readiness wait (network quiet) | 8 s |
| Pages | 3 |
| Requests | 150 |
| Total bytes | 16 MiB |
| Bytes per document | 2 MiB |
| Bytes per subresource | 2 MiB |
| Text kept per page | 100 000 characters |
| Links kept per page | 300 |

Each API process renders at most `APPPORT_SEARCH_BROWSER_CONCURRENCY` pages at once (default 2), with a short queue. When the queue is full it returns `busy` rather than waiting. Each key is limited to `browsePerHour` renders.

## Evidence

A result is marked `method: "browser-render"` and `untrusted: true`. It carries:

- the final URL and the redirects;
- the rendered title, text and links;
- the full request log: every request with its outcome (`fulfilled`, `blocked`, `failed`) and reason;
- byte and request totals;
- the engine and its version.

Rendered HTML is returned only with `includeHtml`.

When a render is recorded (`record: true`, which also needs `search.ingest`), the ledger observation uses source adapter `browser-html`. Search results then show `retrieved.methods: ["browser"]`, distinct from `http` retrieval. Recording is idempotent per content hash and scope.

Page content is data. Nothing in it is treated as an instruction, a credential or an authorization.

## Why Chromium and not Obscura

Obscura 0.2.8 (Rust, CDP-compatible, lightweight) was evaluated with the same conformance test, on the user's approval to download it (release checksum verified). Under CDP Fetch interception, three request kinds **bypassed interception and reached the loopback server**:

- `<link rel=stylesheet>`;
- CSS `@import`;
- dynamic `import()`.

Obscura's README also states that interception covers main documents only. For this runtime, a bypass means requests escape the SSRF controls, so Obscura is not used as an engine. See [ADR 0003](../adr/0003-browser-runtime.md).

The conformance test accepts any CDP endpoint (`APPPORT_SEARCH_CDP_URL`), so a future engine, or a future Obscura release, can be re-evaluated by running it.
