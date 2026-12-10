# Publishing to AppPort Search

Publishing puts your AppPort application, A2A agent, MCP server, OpenAPI API or web resource
into a Search instance's catalog, under your name, after you prove you control its origin.

What publishing is, and is not:

- **It records claims.** What your descriptor says is stored as *your* claims, next to what
  Search observes on its own and any independent checks. Nothing you submit can overwrite
  Search's observations or verification records.
- **It proves control of an origin, not quality.** An ownership check records that you served
  a token on the origin (or in its DNS) when Search looked. It does not verify your
  capabilities, their behaviour or their contracts.
- **It changes no ranking.** Registered and unregistered resources rank by the same rules.
  Resources nobody registered stay discoverable.
- **It grants nothing.** No one gets authority to call your capabilities because you
  published them, and Search never calls them.

Reference: [CLI and REST](publishing-reference.md) · [Ownership, security and trust](publishing-trust.md) ·
runnable example: `node examples/publisher/walkthrough.mjs`.

## 1. Get a publisher identity

The operator of the Search instance creates it and gives you its key:

```bash
appport-search publisher create --name "Dana Developer"
```

```bash
appport-search publisher create --name "Acme Corp" --kind organization --org acme
```

An **individual** publisher publishes into `public`. An **organization** publisher may also
publish into its organization's scope (`org:acme`), visible only to keys that hold that scope.

The key holds `search.read` and `search.publish` and acts for that one publisher only. It is
an ordinary Search API key (same storage, rotation and revocation, same policy decision
point); it cannot ingest, browse or administer. Possessing it proves nothing about any
domain: every publication still proves ownership of its own origin.

Set it in your environment:

```bash
export APPPORT_SEARCH_API_KEY=<the secret>
```

## 2. Publish

One command walks through every step and is safe to run again:

```bash
appport-search publish https://agents.example.com/.well-known/agent-card.json --url https://search.example.net
```

1. **Draft.** A publication for this URL (and scope) is created, or the existing one is
   reused. Nothing is in the catalog yet.
2. **Preview.** What publishing would record: the resource, its capabilities and any
   findings, read from your document or the URL. Writes nothing.
3. **Ownership challenge.** Search gives you a token and where to put it:
   - `http` (default): the line `appport-search-verification=<token>` in
     `https://<your origin>/.well-known/appport-search-verification.txt`;
   - `dns` (`--method dns`): a TXT record `_appport-search.<host>` with that value.
4. **Verify.** Search checks. If the token is not there yet the command stops with the
   instructions; place the token and run the same command again.
5. **Publish.** A submitted document is recorded at once. A URL is read by a bounded discovery
   run, which the worker completes in seconds; the command waits (`--wait`, default 30 s).

The same steps are REST calls; see the [reference](publishing-reference.md). A small
dashboard is at `/ui/publisher` on the Search instance (paste your key; it stays in the tab's
memory).

## 3. What to publish, per protocol

| Protocol | `--protocol` | Canonical URL | Source | What Search records |
|---|---|---|---|---|
| AppPort | `appport` | the application's origin | the URL: Search runs AppPort discovery (`/.well-known/appport`, manifest) | the application and its capabilities, as Search observed them |
| A2A | `a2a` | the Agent Card URL | the URL, or the card as a document (`--document`) | the agent and its skills |
| OpenAPI | `openapi` | the document's URL | the URL, or the document (JSON or YAML) | the API and its operations |
| MCP | `mcp` | the remote endpoint your `server.json` lists | `server.json` (`--document`, required) and optionally a `tools/list` result (`--tools`) | the server and its tools. Search does not connect to MCP servers. |
| Web | `web` | the page URL | the URL | the page and its structured metadata |

**URL or document.** When Search reads the URL, the result is *Search's observation*, and
Search re-reads it on a schedule (daily by default, at least hourly; you can ask for a refresh
at most every 10 minutes). When you submit a document, it is recorded as *your claims*; send a
new document to change it (`appport-search publish update <id> --document <file>`).

The protocol is inferred from common URL shapes (`agent-card.json`, `openapi.json`, `/mcp`,
a bare origin for AppPort); pass `--protocol` otherwise. Documents are limited to 1 MiB.

## 4. Lifecycle

| State | Meaning | Leaves by |
|---|---|---|
| `draft` | Created; not in the catalog. | proving ownership and publishing |
| `pending-verification` | A challenge is open. | verifying it (or a new challenge) |
| `published` | In the catalog, ownership current. | withdrawal, suspension, ownership lapsing |
| `verification-expired` | Still in the catalog, but ownership was last proven more than 30 days ago (or revalidation failed). The ownership label lapses; document updates wait. | proving ownership again |
| `suspended` | The operator suspended it (with a reason). You cannot change it. | the operator |
| `retired` | You withdrew it. The resource and its capabilities are retired *by you*; history stays readable. | `reactivate` (same identities; needs current ownership) |

- **Updates** become new observations; earlier contracts stay in each capability's history
  (`GET /v1/capabilities/<id>?asOf=<time>`).
- **Added, changed and removed capabilities** are detected from complete documents. A
  capability your document no longer lists is retired with your name on it. A partial
  document (an MCP `tools/list` page with `nextCursor`, an OpenAPI document cut at the
  operation limit) never retires anything.
- **Unavailability is not withdrawal.** If Search cannot read your URL, the failure is
  recorded on the publication (and backs off), and the resource's availability evidence
  changes; nothing is retired.
- **Visibility.** Before publication the scope is a setting. After, it is part of the
  resource's identity: moving it withdraws the resource from the old scope (history stays
  there) and creates a draft in the new one, which you publish again. Ownership carries over.
- **Transfer** to another publisher: the current publisher offers it, the recipient accepts
  and proves ownership of the origin; the registration moves, the history keeps both.
- **Ownership** lasts 30 days and is revalidated automatically in the last 7 (with the token
  you already serve, at most once a day). Keep the file or record in place.

## 5. Keys

```bash
appport-search publish keys
```

```bash
appport-search publish keys rotate <key-id>
```

```bash
appport-search publish keys revoke <key-id>
```

Rotation returns a new secret; the old one stops working at once. You can manage only your
own publisher's keys. Every key operation is in your audit log (`GET /v1/publisher`).
