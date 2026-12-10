# Release 0.1.0 benchmark results

These are the raw outputs behind section 8 of
[0012-release-hardening](../../docs/architecture/0012-release-hardening.md#8-performance).
They were taken on a shared cloud container: Node 24.22.3, linux/x64, 4 vCPU.

| File | Benchmark and version |
|---|---|
| `capability-discovery-{base,cur}-{1,2,3}.json` | `node benchmarks/capability-discovery.mjs --store memory`. `base` = `b3a0d01` (Slice 10), `cur` = the release candidate. Runs were interleaved, one at a time, with nothing else running. |
| `federation-sync-{base,cur}-{1,2,3}.json` | `node benchmarks/federation-sync.mjs --store memory`. Same pairing and conditions. |
| `federation-signing-cur-{memory,disk}.json` | `node benchmarks/federation-signing.mjs --store memory\|disk`, on `74a6db9` (same federation code as the candidate). |
| `startup-idle-cur.json` | `node benchmarks/startup-idle.mjs` (defaults: 30 s idle, 2 000 searches), real CLI, file storage, on the release candidate. |
| `publication-tick-cur-memory.txt` | `node benchmarks/publication-tick.mjs --store memory`, on `74a6db9`. |

Both `base` runs use the benchmark scripts as corrected in this release. Before the correction,
those scripts no longer ran against Slice 10 code:

- `federation-sync` digested `updatedAt` into the revision;
- `capability-discovery` published an MCP `server.json` without a proven origin.

The corrected scripts follow the rules the tests already use. No product code changed for them.
