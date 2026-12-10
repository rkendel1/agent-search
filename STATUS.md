# Status

Nothing is merged to a release, published to npm or deployed. Every slice is on a
development branch of this repository.

| Slice | What | Branch / commit | State |
|---|---|---|---|
| 0–1 | Assessment; resource ledger | `ea98362` | implemented, tested |
| 2 | Discovery pipeline, safe retrieval, protocol adapters | `536c22b` | implemented, tested |
| 3 | Standalone product: REST/AppPort API, keys, worker, browser, CLI, UI | `b655dbb`, `a5d1494` | implemented, tested |
| 4 | Provider-neutral web search (Brave adapter, operator-licensed) | `770232a`, `c57ff3e` | implemented, tested; live provider runs need an operator key |
| 5 / 5.5 | Capability discovery, AppPort adoption; AuthBoundry correction | `2d34f55`, `f4a7af2`, `5b0b72a` | implemented, tested; AuthBoundry conformance opt-in |
| 6 | Universal capability discovery (AppPort, A2A, MCP, OpenAPI) | `6572b16` | implemented, tested |
| 7 | Publisher onboarding, ownership, registration | `3e80d45`, `1947eb9` | implemented, tested |
| 8 | Independent verification and ecosystem intelligence | branch `claude/slice-8-verification` | implemented, tested; see [report](docs/architecture/0009-slice-8-verification.md) |

## Slice 8 at a glance

| Area | State |
|---|---|
| Verification records in the existing ledger (5 outcomes, derived expiry, contract, failure, references) | implemented, tested |
| A2A card / OpenAPI document / AppPort description checks | implemented, tested against loopback fixtures from the specs' samples |
| MCP tool lists, card signatures, extended cards, remote `$ref` | **not checked**; reported as such (MCP requests are recorded `unverifiable`) |
| Scheduling, backoff, budgets, manual requests | implemented, tested |
| Scheduler cost (watermark + `inFlight` index) | implemented, measured |
| Contract change detection and history | implemented, tested |
| Associations (same-contract, shares-endpoint) with status and history | implemented, tested |
| Evidence ranking factor with explanations | implemented, tested |
| REST, AppPort, CLI, search UI | implemented, tested (browser test included) |
| Publisher dashboard verification view | not built |
| Live public-internet verification | not run (not authorized) |

Evidence model: [docs/EVIDENCE.md](docs/EVIDENCE.md). Verification guide:
[docs/guides/verification.md](docs/guides/verification.md).
