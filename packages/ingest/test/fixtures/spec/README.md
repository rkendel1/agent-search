# Specification fixtures

Documents taken from the published specifications, so adapter tests run against the
shapes the specifications themselves show, not only against shapes written for this
repository. They are parsed in tests and never executed. Retrieved 2026-12-10.

| File | Source | License |
|---|---|---|
| `a2a-1.0-sample-agent-card.json` | A2A specification, section 8.5 "Sample Agent Card", `a2aproject/A2A` `main`, `docs/specification.md` | Apache-2.0 |
| `a2a-0.3-sample-agent-card.json` | A2A specification v0.3.0, section 5.7 "Sample Agent Card", `a2aproject/A2A` tag `v0.3.0`, `docs/specification.md` | Apache-2.0 |
| `mcp-2025-11-25-tools-list-page.json` | MCP specification 2025-11-25, Server › Tools, the `tools/list` response example (verbatim, including its `nextCursor`), `modelcontextprotocol/modelcontextprotocol` `docs/specification/2025-11-25/server/tools.mdx` | Apache-2.0 (specification) |
| `mcp-2025-11-25-tools-list-complete.json` | **Assembled** from the same page: the `get_weather` tool of the `tools/list` example and the `get_weather_data` "tool with output schema" example, as one `tools/list` result with no `nextCursor`. Each tool object is verbatim; the list around them is ours. | Apache-2.0 (specification) |
| `openapi-3.0-petstore-expanded.yaml` | OpenAPI Specification repository, `OAI/OpenAPI-Specification` `main`, `_archive_/schemas/v3.0/pass/petstore-expanded.yaml` | Apache-2.0 |
| `openapi-3.1-tictactoe.yaml` | OpenAPI Initiative "Learn OpenAPI" examples, `OAI/learn.openapis.org` `main`, `examples/v3.1/tictactoe.yaml`. © OpenAPI Initiative, used under CC BY 4.0. Unmodified. | CC-BY-4.0 |

The A2A sample cards both describe the same example agent, in the 1.0 and the 0.3 card
shapes (the 0.3 sample states `protocolVersion` "0.2.9"). The MCP page example is a
partial list: it carries a `nextCursor`.
