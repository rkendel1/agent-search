import type { IdentifierInput, RelationshipInput } from "@appport/search-core";
import type { AdapterObservation, AdapterOutput, DocumentAdapter, DocumentContext, Finding } from "./types.js";
import { boundJson, httpUrl, invalid, isObject, observation, parseJsonDocument, statements, str } from "./util.js";

/**
 * MCP tool lists.
 *
 * MCP has no static, crawlable document that lists a server's tools: the list is the result
 * of a `tools/list` call inside an MCP session, and Search does not connect to MCP servers.
 * So tools enter Search only when a publisher submits a `tools/list` result (the shape the
 * MCP specification defines: `{ tools: Tool[] }`, or the JSON-RPC response carrying it) for
 * a server, naming the server's MCP endpoint as the document URL.
 *
 * The server must already be known to Search (from server.json or a registry): the first
 * observation requires an existing resource, so a tool list never creates a server. Each tool
 * is its own capability resource, exposed by the server. Annotations are the publisher's hints
 * (MCP calls them untrusted) and are recorded as such.
 */

const MAX_TOOLS = 200;
const ANNOTATION_KEYS = ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** The adapter id recorded on a server observation made from one page of a paginated tools/list. */
export const MCP_TOOLS_PAGE_ADAPTER = "mcp-tools-page";

export function mcpToolRef(endpoint: string, tool: string): string {
  return `${endpoint}#mcp-tool=${encodeURIComponent(tool)}`;
}

function exactJson(value: unknown, maxChars = 60_000): unknown {
  if (value === undefined) return undefined;
  const text = JSON.stringify(value);
  return text !== undefined && text.length <= maxChars ? JSON.parse(text) : undefined;
}

export const mcpToolsAdapter: DocumentAdapter = {
  id: "mcp-tools",
  version: "0.2.0",
  accept: ["application/json"],
  retainOriginal: false,
  parse(body: Uint8Array, context: DocumentContext): AdapterOutput {
    const endpoint = httpUrl(context.url);
    if (!endpoint) return invalid({ severity: "error", code: "mcp-tools.endpoint", message: "the document URL must be the MCP server's endpoint (https URL)" });
    const parsed = parseJsonDocument(body);
    if (!parsed.ok) return invalid(parsed.finding);
    const doc = parsed.value;
    const result = isObject(doc) && isObject(doc["result"]) && doc["jsonrpc"] === "2.0" ? doc["result"] : doc;
    if (!isObject(result) || !Array.isArray(result["tools"])) return invalid({ severity: "error", code: "mcp-tools.shape", message: "expected a tools/list result: { tools: [...] }" });

    const findings: Finding[] = [];
    const relationships: RelationshipInput[] = [];
    // tools/list is paginated: a result with nextCursor is one page, not the server's whole list.
    // A page must not state the server's tool set, so its tools point to the server instead.
    const nextCursor = str(result["nextCursor"], 500);
    const serverRef: RelationshipInput = { kind: "available_through", target: { type: "mcp_server", identifiers: [{ scheme: "mcp-endpoint", value: endpoint }] } };
    const tools: AdapterObservation[] = [];
    const seen = new Set<string>();
    if (result["tools"].length > MAX_TOOLS) findings.push({ severity: "warning", code: "mcp-tools.truncated", message: `only the first ${MAX_TOOLS} tools are recorded` });
    result["tools"].slice(0, MAX_TOOLS).forEach((raw, i) => {
      const name = isObject(raw) ? str(raw["name"], 128) : undefined;
      if (!isObject(raw) || !name) {
        findings.push({ severity: "warning", code: "mcp-tools.tool-invalid", message: "a tool requires a name", path: `/tools/${i}` });
        return;
      }
      if (seen.has(name)) {
        findings.push({ severity: "warning", code: "mcp-tools.duplicate", message: `duplicate tool ${name}`, path: `/tools/${i}` });
        return;
      }
      seen.add(name);
      if (!isObject(raw["inputSchema"])) findings.push({ severity: "warning", code: "mcp-tools.input-schema-missing", message: `tool ${name} has no inputSchema (required by MCP)`, path: `/tools/${i}` });
      const ids: IdentifierInput[] = [{ scheme: "capability-ref", value: mcpToolRef(endpoint, name) }];
      if (!nextCursor) relationships.push({ kind: "exposes", target: { type: "capability", identifiers: ids } });
      const annotations = isObject(raw["annotations"]) ? Object.fromEntries(ANNOTATION_KEYS.filter((k) => raw["annotations"] && (raw["annotations"] as Record<string, unknown>)[k] !== undefined).map((k) => [k, (raw["annotations"] as Record<string, unknown>)[k]])) : undefined;
      tools.push({
        input: observation(
          context,
          mcpToolsAdapter,
          "capability",
          ids,
          statements({
            name: str(raw["title"], 200) ?? name,
            description: str(raw["description"]),
            "capability.kind": "mcp-tool",
            "mcp.tool": name,
            inputSchema: isObject(raw["inputSchema"]) ? exactJson(raw["inputSchema"]) : undefined,
            outputSchema: isObject(raw["outputSchema"]) ? exactJson(raw["outputSchema"]) : undefined,
            // MCP calls these hints untrusted unless the server is trusted; recorded as the publisher's words.
            "mcp.annotations": annotations && Object.keys(annotations).length ? boundJson(annotations) : undefined,
            // Native metadata kept as stated (MCP 2025-11-25: execution.taskSupport, icons).
            "mcp.execution": isObject(raw["execution"]) ? boundJson(raw["execution"]) : undefined,
            icons: Array.isArray(raw["icons"]) ? boundJson(raw["icons"]) : undefined,
            protocols: ["mcp"],
            interfaces: [{ protocol: "mcp", url: endpoint, tool: name }],
            native: { protocol: "mcp", kind: "tool", id: name, document: endpoint, source: "tools/list" },
          }),
          { protocol: { name: "mcp" }, ...(nextCursor ? { relationships: [serverRef] } : {}) },
        ),
      });
    });
    if (!tools.length) return invalid({ severity: "error", code: "mcp-tools.empty", message: "no valid tools in the document" });
    if (nextCursor) findings.push({ severity: "info", code: "mcp-tools.partial", message: "the result carries nextCursor: it is one page of the server's tools, so tools absent from it are not treated as removed and it does not replace the server's tool set" });
    const server = observation(context, mcpToolsAdapter, "mcp_server", [{ scheme: "mcp-endpoint", value: endpoint }], statements({ "mcp.toolCount": nextCursor ? undefined : tools.length, "mcp.toolListPartial": nextCursor ? true : undefined }), { relationships, protocol: { name: "mcp" } });
    // Each list replaces the other's statement about completeness, so neither lingers.
    server.retracts = [nextCursor ? "mcp.toolCount" : "mcp.toolListPartial"];
    // Attributed to the page, so it never becomes the latest statement of the server's tool set
    // (the ledger reads current edges per source and adapter).
    if (nextCursor) server.source = { ...server.source, adapter: MCP_TOOLS_PAGE_ADAPTER };
    return {
      status: "parsed",
      protocol: { name: "mcp" },
      // First: the server, which must already exist. A tool list never creates a server.
      observations: [{ input: server, requireExisting: true }, ...tools],
      primary: { resourceType: "mcp_server", identifiers: [{ scheme: "mcp-endpoint", value: endpoint }] },
      complete: !nextCursor && !findings.some((f) => f.code === "mcp-tools.truncated"),
      followUps: [],
      findings,
    };
  },
};
