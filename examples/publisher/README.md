# Example publishers

A runnable, local example of publishing to AppPort Search. Two publishers:

- **Dana Developer**, an individual, publishes an AppPort application (the example invoicing
  app from `../appport-adoption`) from its origin.
- **Acme Corp**, an organization (`org:acme`), publishes several resources from one origin
  (`acme-site.mjs`): an A2A agent read from its Agent Card URL (public), an OpenAPI API
  submitted as a document (visible to Acme only) and an MCP server (`server.json` plus a
  `tools/list` result, visible to Acme only).

Each proves ownership by serving the token Search gives it at
`/.well-known/appport-search-verification.txt`, then publishes, updates, refreshes and
withdraws through the REST API, exactly as a publisher's own tooling would.

```bash
npm ci && npm run build
```

```bash
node examples/publisher/walkthrough.mjs
```

The script starts a Search instance in a temporary directory, with the development setting
that lets it read these two loopback origins. On a real deployment the origins are public
HTTPS sites, the ownership file is served over HTTPS (or a DNS TXT record is used), and the
publisher uses the CLI:

```bash
export APPPORT_SEARCH_API_KEY=<publisher key from the operator>
```

```bash
appport-search publish https://agents.acme.example/.well-known/agent-card.json --url https://search.example.net
```

What the output shows:

- publishing is refused until ownership of the origin is proven;
- the capability page names the registered publisher and the ownership check separately, and
  states that neither verifies the capability or grants authority;
- the organization-only API is found with an Acme key and not with a public key;
- a document update retires the operation it no longer lists and adds the new one; a URL
  refresh picks up a new A2A skill;
- withdrawal retires the MCP server by its publisher and keeps its history;
- no credential was sent to either origin and no capability was called.

See `docs/guides/publishing.md`.
