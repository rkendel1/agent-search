// Acme's web origin, as an organization publisher would run it: an A2A Agent Card, an
// OpenAPI document and an MCP server.json, plus whatever ownership file Search asks for.
// Plain node:http, no framework. Everything here is the publisher's own content.
import { createServer } from "node:http";

export const agentCard = (origin, extraSkill = false) => ({
  protocolVersion: "1.0",
  name: "Acme Logistics Agent",
  description: "Plans deliveries and tracks shipments for Acme customers.",
  version: "1.0.0",
  supportedInterfaces: [{ url: `${origin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: false },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["application/json"],
  skills: [
    { id: "plan-delivery", name: "Plan a delivery", description: "Plan a delivery route and time window for a parcel", tags: ["logistics", "delivery"] },
    { id: "track-shipment", name: "Track a shipment", description: "Report where a shipment is and when it will arrive", tags: ["logistics", "tracking"] },
    ...(extraSkill ? [{ id: "customs-forms", name: "Prepare customs forms", description: "Prepare customs declarations for an international shipment", tags: ["customs"] }] : []),
  ],
});

export const openapi = (origin, operations = ["listInvoices", "getInvoice"]) => ({
  openapi: "3.1.0",
  info: { title: "Acme Billing API", version: String(operations.length) },
  servers: [{ url: `${origin}/billing` }],
  paths: Object.fromEntries(
    operations.map((op) => [
      `/${op}`,
      { get: { operationId: op, summary: { listInvoices: "List a customer's invoices", getInvoice: "Get one invoice by number", exportInvoices: "Export invoices as CSV for accounting" }[op] ?? op, responses: { "200": { description: "ok" } } } },
    ]),
  ),
});

export const mcpServer = (origin) => ({ name: "com.acme/warehouse", description: "Warehouse stock tools for Acme staff.", version: "1.0.0", remotes: [{ type: "streamable-http", url: `${origin}/mcp` }] });
export const mcpTools = {
  tools: [
    { name: "stock_level", description: "Current stock level of a product in a warehouse", inputSchema: { type: "object", properties: { sku: { type: "string" }, warehouse: { type: "string" } }, required: ["sku"] } },
    { name: "reserve_stock", description: "Reserve stock for an order", inputSchema: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "integer" } }, required: ["sku", "quantity"] } },
  ],
};

export async function startAcmeSite() {
  const files = new Map();
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization ? "present" : "absent" });
    const f = files.get(req.url);
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": f.type });
    res.end(f.body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  files.set("/.well-known/agent-card.json", { type: "application/json", body: JSON.stringify(agentCard(origin)) });
  return {
    origin,
    port,
    files,
    requests,
    /** Serve a line at the ownership path (what Search's challenge instructions say). */
    serveOwnershipLine: (line) => files.set("/.well-known/appport-search-verification.txt", { type: "text/plain", body: `${line}\n` }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
