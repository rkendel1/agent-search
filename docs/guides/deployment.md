# Deploying AppPort Search

Operations reference: [configuration inventory and validation](../operations/configuration.md),
[network identity and signing keys](../operations/keys-and-identity.md),
[backup and restore](../operations/backup-restore.md), [upgrade](../operations/upgrade.md),
[compatibility](../operations/compatibility.md).

## Shape

Search has one API process role and one worker role. Both run from the same binary and share one storage.

```
appport-search start --no-worker      # HTTP: REST, AppPort binding, UI, health
appport-search worker                 # discovery jobs, index projection, rebuilds
appport-search start                  # both in one process (the simplest deployment)
```

**API processes** authenticate, authorize, rate-limit, read the index and enqueue work. They never fetch the web, except for `search.browse`: when enabled, rendering runs in the API process, bounded by `APPPORT_SEARCH_BROWSER_CONCURRENCY` and a queue limit.

**Workers** do the rest:

- execute discovery tasks under per-host exclusivity;
- renew job leases while a task runs;
- complete settled runs;
- project ledger changes into the index;
- run requested rebuilds;
- write a heartbeat every tick.

## Configuration

Precedence is: environment, then `<dataDir>/config.json` (written by `init`), then defaults. Secrets never go in `config.json`. The verifier key lives in `<dataDir>/secrets.json` (mode 0600) or in `APPPORT_SEARCH_VERIFIER_KEY`.

| Variable | Default | Meaning |
|---|---|---|
| `APPPORT_SEARCH_DATA_DIR` | `./.appport-search` | Config, secrets and file storage |
| `APPPORT_SEARCH_HOST` / `_PORT` | `127.0.0.1` / `8787` | Listen address |
| `APPPORT_SEARCH_PUBLIC_URL` | `http://host:port` | Base URL printed in examples and used for the UI key's origin. Set it behind a proxy. |
| `APPPORT_SEARCH_STORAGE` | `file` | `file`, `memory` or `remote` (see below) |
| `APPPORT_SEARCH_FELTDB_URL` / `_TOKEN` | — | Remote FeltDB server, for `remote` storage |
| `APPPORT_SEARCH_VERIFIER_KEY` | from `secrets.json` | Key used to verify API-key hashes. It must be identical in every process. |
| `APPPORT_SEARCH_BROWSER` | off | `1` enables `search.browse` |
| `APPPORT_SEARCH_BROWSER_INTERACTION` | off | `1` allows bounded interactions (expand, scroll, follow links, screenshot) |
| `APPPORT_SEARCH_BROWSER_CONCURRENCY` | 2 | Concurrent renders per API process |
| `APPPORT_SEARCH_WORKER_CONCURRENCY` | 4 | Concurrent tasks per worker |
| `APPPORT_SEARCH_LOG` | `info` | `info`, `debug` or `silent`. Logs are JSON lines on stderr. |
| `APPPORT_SEARCH_API_KEY` | — | Read by clients and the printed examples, never by the server |
| `APPPORT_SEARCH_WEB_PROVIDER` | off | `brave` enables general web search (`sources: ["web"]`). See "General web search" below. |
| `APPPORT_SEARCH_WEB_TERMS_ACK` | — | Must equal `brave-search-api-tos-2026-09-01`, or web search stays off |
| `APPPORT_SEARCH_BRAVE_API_KEY` | — | The operator's own Brave subscription token. Environment only: `config.json` refuses it |
| `APPPORT_SEARCH_WEB_BASE_URL` | Brave's endpoint | Override for tests; must be https (http only to loopback) |
| `APPPORT_SEARCH_DEV_LOOPBACK_PORTS` | off | Local development only. Comma-separated ports: retrieval may reach `127.0.0.1`/`::1` on these ports and on 80/443, so a local Search can ingest local AppPort applications. Logged as `retrieval.dev-loopback` at startup. Never set it on a shared or production server. |

Abuse limits are set in `config.json` under `limits`:

| Limit | Default |
|---|---|
| `requestsPerMinute` (per key; a key's own `--rpm` overrides it) | 120 |
| `ingestRunsPerHour` (per key) | 20 |
| `ingestMaxRequests` (per run) | 50 |
| `browsePerHour` (per key) | 30 |
| `webQueriesPerHour` (per key, web searches) | 100 |
| `retrievePerHour` (per key, `search.retrieve`) | 60 |
| `maxBodyBytes` | 64 KiB |

Rate-limit counters are in memory, per process. With several API processes, a key's effective rate is up to N times the limit. Hourly budgets are counted from durable usage records, so they hold across processes.

## General web search

Web search is **off by default**. Read [ADR 0005](../adr/0005-web-search-provider.md) before you turn it on.

- **Hosted, multi-customer resale is blocked** until a provider grants written authorization. Do not issue `search.web` keys to third parties who will use the results in their own products.
- **Operator-licensed use** means your own application serving your own end users, through your own Brave subscription. Turn it on with all three variables:

```bash
export APPPORT_SEARCH_WEB_PROVIDER=brave
```

```bash
export APPPORT_SEARCH_WEB_TERMS_ACK=brave-search-api-tos-2026-09-01
```

```bash
export APPPORT_SEARCH_BRAVE_API_KEY=...   # from the Brave API dashboard; never in config.json
```

`appport-search status` reports whether web search is enabled and, if it is not, why.

Behaviour:

- **Keys.** Give a key the `search.web` permission (`appport-search keys create --permissions search.read,search.web`). The provider key stays on the server. It never reaches clients, responses, errors or logs.
- **Retention.** Brave's terms allow only transient storage, so results are never written to the ledger, the index, logs or usage records, and the in-memory cache is off. Usage records hold counts (requests, results, estimated cost) and never the query text.
- **Limits.** These are set in `config.json` under `web`:
  - `timeoutMs`: 8000;
  - `ratePerSecond`: 1. The cap is per process; Brave's plan limit is 50 QPS;
  - `concurrency`: 4;
  - `priceUsdPerRequest`: unset. Set 0.005 to record estimated cost; it is an estimate, not billing.

  Retries are bounded: two attempts, and only for retryable failures. After 5 consecutive upstream failures a circuit breaker pauses calls for 30 s.
- **Failures.** A web-only query fails with 503 `search.UNAVAILABLE` (or 429). A combined query returns the index results with `partial: true` and the web failure reported under `sources.web`.
- **Cost.** At Brave's published $5 per 1,000 requests, the default `webQueriesPerHour` of 100 caps one key at $0.50 an hour.

## Storage modes

| Mode | Durable | Multi-process | Status |
|---|---|---|---|
| `file` | yes: `<dataDir>/feltdb`, FeltDB shared access | yes, on one host (one filesystem) | **Tested**: separate `start --no-worker` and `worker` processes, restarts, concurrent writers |
| `memory` | **no**: everything is lost on exit, and the process logs a warning at startup | no | Tests and demos only |
| `remote` | as durable as the FeltDB server | yes, across hosts | **Implemented, not tested.** No FeltDB server was available. Verify before relying on it. |

The ledger is the authoritative state. The index is a projection of the ledger and can always be rebuilt from it. Back up the data directory, or the FeltDB server, with the processes stopped or using FeltDB's own backup facility. The index does not need to be backed up. See [backup and restore](../operations/backup-restore.md). The key file and `secrets.json` are secrets, and belong in the backup.

## Health

- `GET /healthz` returns 200 while the process serves HTTP.
- `GET /readyz` returns 200 only when storage is readable, an index generation is active and a worker heartbeat arrived within 30 s. Otherwise it returns 503 with the failing check, e.g. `"no worker heartbeat in the last 30 s"`. An API-only process with no worker anywhere is therefore not ready. That is intended: ingestion would never run.
- `appport-search status` and `GET /v1/status` (`search.admin`) report the index generation, rebuild state, live workers and running runs.

## Retries and recovery

- **Discovery tasks** are idempotent jobs with bounded attempts and backoff. When attempts are exhausted, a task becomes a dead letter, recorded and visible in run status. Leases are renewed every 10 s while a task runs. A worker that dies mid-task loses its lease, and another worker picks the task up.
- **Index projection** is incremental from the ledger's change journal, using a cursor. A crash between steps replays changes, and replay is idempotent.
- **Rebuilds** build a new generation beside the active one and switch atomically. A failed or abandoned rebuild drops its own generation, and the active generation keeps serving.
- **Shutdown**: on SIGTERM:
  - the API stops accepting requests;
  - in-flight tasks get up to 20 s to finish; any still running stay leased and are retried
    after a restart;
  - the process exits 0.

  A shutdown that cannot complete in 30 s exits 1. Tested with a retrieval in flight
  (`operations.test.ts`).

## Verification and scheduling

- The worker runs publication refresh and independent verification on each pass. Each uses
  a durable earliest-due watermark (collection `scheduler_watermarks`). When nothing is due,
  a pass reads one record. In-flight work is read through a hash index.
- Verification checks are ordinary discovery runs (AppPort Services jobs). Per pass: at
  most 10 checks, 1 per host, 2 per publisher. Each check makes at most 4 GET requests to
  1 host. The interval is 24 h, a pass is valid for 7 days, and failures back off up to
  7 days. These are `SearchRuntime` options (`verificationLimits`), not environment
  variables.
- Upgrading from Slice 7 needs no migration. In-flight publication records written before
  the upgrade are read once per process. Existing publications are enrolled for
  verification at their next refresh or publish. An operator can enrol any resource with
  `appport-search verify <id> request`.
- Verification sends no credentials and calls no capability. Allow outbound HTTPS to the
  published description URLs only (the same egress as discovery).

## Upgrades

Full procedure, tested paths and rollback: [upgrade](../operations/upgrade.md). Back up first.

1. Stop workers, then API processes. Or roll them, because both tolerate a missing peer.
2. Install the new version and start it.
3. If the index format changed, a worker detects the mismatch on start and rebuilds automatically. Meanwhile the old generation keeps serving, or `search.UNAVAILABLE` (503) is returned if it cannot be read.
4. To force a rebuild at any time, run `appport-search rebuild` or `POST /v1/admin/rebuild`. The rebuild is reported in `status`.

## Exposing it

- Bind to `127.0.0.1` and put a TLS-terminating reverse proxy in front. Search does not terminate TLS.
- Set `APPPORT_SEARCH_PUBLIC_URL` to the public origin before running `init`, so that the printed examples and the UI key's origin match it. If you change it later, create a new UI key with `key create --origin`.
- CORS answers any origin at the protocol level. No cookies are used, and a request carrying an `Origin` is refused unless its key was issued for that origin.

## What it does not do

- It does not bill. Usage records (`usage_events`) count requests, results, ingest runs and renders per key. They are operational data, not invoices, and are kept for `limits.historyRetentionDays` (default 7) days, as are federation sync records.
- It does not crawl without bounds. Every run has a request budget, a depth limit, per-host exclusivity and robots.txt checks.
