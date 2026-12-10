# Configuration inventory

Every setting AppPort Search reads, how it is classified and how it is validated. Meanings and
defaults of the operational settings are also in the [deployment guide](../guides/deployment.md).

**Precedence:** environment, then `<dataDir>/config.json`, then defaults.

**Validation:** at startup, before anything is opened. An invalid or contradictory setting stops
the process with exit status 1. The message names the setting and the fix. Nothing falls back to
a default silently. Tested in `packages/search/test/config-validation.test.ts`, through the real CLI.

Classes:

- **required**: the service does not start without it.
- **core**: normal operation.
- **secret**: environment or a 0600 file only, never `config.json`, never logged.
- **dev-only**: refused where it would be unsafe.
- **advanced**: tuning.

## Environment variables

| Variable | Class | Validation |
|---|---|---|
| `APPPORT_SEARCH_DATA_DIR` | core | path; default `./.appport-search` |
| `APPPORT_SEARCH_HOST` | core | string |
| `APPPORT_SEARCH_PORT` | core | integer 0–65535 |
| `APPPORT_SEARCH_PUBLIC_URL` | core | absolute http(s) URL; no embedded credentials |
| `APPPORT_SEARCH_STORAGE` | core | `file`, `memory` or `remote` |
| `APPPORT_SEARCH_FELTDB_URL` | required with `remote` | refused if `remote` is set without it |
| `APPPORT_SEARCH_FELTDB_TOKEN` | secret | environment only |
| `APPPORT_SEARCH_VERIFIER_KEY` | secret (required unless `secrets.json`) | otherwise `secrets.json` must be a regular file, mode 0600, valid JSON, with a `verifierKey` of at least 32 characters. A missing, unreadable or corrupt file is **refused, never regenerated**: a new verifier key would invalidate every issued API key. |
| `APPPORT_SEARCH_FEDERATION_KEY_FILE` | core | path, relative to the data directory. Refused with `memory` storage, where it has no effect. See [keys and identity](keys-and-identity.md). |
| `APPPORT_SEARCH_NETWORK_NAME` | core | display name only, truncated to 100 characters. The network **id** is generated once and stored; no setting changes it. |
| `APPPORT_SEARCH_BROWSER` | core | on/off (`on true 1 yes` / `off false 0 no`) |
| `APPPORT_SEARCH_BROWSER_INTERACTION` | core | on/off; **refused** with the browser off |
| `APPPORT_SEARCH_BROWSER_CONCURRENCY` | advanced | integer 1–16 |
| `APPPORT_SEARCH_WORKER_CONCURRENCY` | advanced | integer 1–64 |
| `APPPORT_SEARCH_LOG` | core | `debug`, `info` or `silent` |
| `APPPORT_SEARCH_DEV_LOOPBACK_PORTS` | dev-only | comma-separated ports 1–65535. **Refused unless the host is loopback** (`127.0.0.1`, `::1`, `localhost`): it lets retrieval reach services on this machine. |
| `APPPORT_SEARCH_DNS_SERVERS` | advanced | comma-separated IP addresses, each optionally `:port` (IPv6 as `[addr]:port`) |
| `APPPORT_SEARCH_WEB_PROVIDER` | core | `brave` only |
| `APPPORT_SEARCH_WEB_TERMS_ACK` | core | must equal the reviewed terms version, or web search stays off and says why |
| `APPPORT_SEARCH_BRAVE_API_KEY` | secret | environment only; `config.json` refuses it |
| `APPPORT_SEARCH_WEB_BASE_URL` | advanced | absolute http(s) URL. With a provider set, **must be https** unless it is a loopback test endpoint, because the provider credential is sent to it. |
| `APPPORT_SEARCH_API_KEY` | client only | read by the CLI's client commands and the examples, never by the server |

## `config.json` keys

Unknown keys are refused, at the top level and in every section. A typo such as `limit` for
`limits`, or `concurency`, would otherwise be ignored. Any key that names a credential (`apiKey`,
`token`, `password`, `secret`, `verifierKey`) is refused anywhere in the file.

| Key | Type and range |
|---|---|
| `host`, `namespace`, `tenant`, `federationKeyFile`, `networkName` | non-empty string |
| `port` | integer 0–65535 |
| `publicUrl` | absolute http(s) URL |
| `storage` | `file`, `memory`, `remote` |
| `feltdb.url` | absolute http(s) URL (the token is environment only) |
| `log` | `debug`, `info`, `silent` |
| `browser.enabled`, `browser.interaction` | boolean |
| `browser.concurrency` | integer 1–16 |
| `worker.concurrency` | integer 1–64 |
| `worker.pollMs` | integer 50–60000 |
| `limits.requestsPerMinute` | integer 1–100000 |
| `limits.ingestRunsPerHour`, `browsePerHour`, `webQueriesPerHour`, `retrievePerHour` | integer 0–100000 |
| `limits.ingestMaxRequests` | integer 1–1000 (the discovery hard cap) |
| `limits.maxBodyBytes` | integer 1024–16 MiB |
| `limits.historyRetentionDays` | integer 1–3650 (default 7): days of usage events and federation sync records kept; evidence is never pruned |
| `web.provider` | `brave` |
| `web.termsAcknowledged` | string |
| `web.baseUrl` | absolute http(s) URL |
| `web.timeoutMs` | integer 100–120000 |
| `web.ratePerSecond` | number 0.01–100 |
| `web.concurrency` | integer 1–64 |
| `web.priceUsdPerRequest` | number 0–100 |

`appport-search init` validates its own settings (`--port`, `--host`) before writing anything.

## Contradictions refused at startup

| Combination | Why it is refused |
|---|---|
| dev loopback ports with a non-loopback host | the server would be reachable from other machines while retrieval can reach local services (SSRF) |
| browser interaction with the browser off | the setting would silently do nothing |
| a federation key file with `memory` storage | keys are kept in memory; the file would be ignored |
| a plain-http provider endpoint that is not loopback | the provider credential would travel in cleartext |
| `appport-search worker` with `memory` storage | a separate process cannot see this process's memory |
| `remote` storage without a URL | nothing to connect to |

## Storage integrity at startup

With `file` storage, Search checks `<dataDir>/feltdb` before opening it. It refuses to start
when the snapshot `state.json` and its backup are both unreadable, or when journal files exist
without a snapshot. In those cases FeltDB 0.26.0 would open an **empty** database and remove the
old journal. For Search that would mean every key, publication and import lost, and a newly
generated network identity.

The check only reads; it changes nothing. Recovery is described in
[backup and restore](backup-restore.md).

FeltDB itself handles the remaining cases:

- a torn final journal append (a crash mid-write) is recovered, and committed data is kept;
- a corrupt journal record is refused, and nothing is modified.

Each case is exercised in `packages/search/test/operations.test.ts`.

The upstream behavior should be raised with FeltDB. Until it changes, this check is what stands
between a damaged snapshot and silent data loss.
