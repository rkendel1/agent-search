import { mcpToolsAdapter } from "./mcp-tools.js";
import { a2aAdapter } from "./a2a.js";
import { mcpRegistryAdapter, mcpServerJsonAdapter } from "./mcp.js";
import { openApiAdapter } from "./openapi.js";
import { apiCatalogAdapter, htmlAdapter, llmsTxtAdapter } from "./website.js";
import type { DocumentAdapter } from "./types.js";

export * from "./types.js";
export { a2aAdapter } from "./a2a.js";
export { mcpRegistryAdapter, mcpServerJsonAdapter } from "./mcp.js";
export { openApiAdapter } from "./openapi.js";
export { apiCatalogAdapter, htmlAdapter, llmsTxtAdapter } from "./website.js";
export { APPPORT_ADAPTER, APPPORT_VERIFICATION_TTL_MS, appportCapabilityRef, appportFromDiscovery, discoverAppPort, retrieverFetch, verifiedDefinition, type AppPortDiscovery, type AppPortNormalizeOptions, type AppPortVerification } from "./appport.js";

/** Document adapters by id. */
export const DOCUMENT_ADAPTERS: Readonly<Record<string, DocumentAdapter>> = Object.freeze({
  [a2aAdapter.id]: a2aAdapter,
  [mcpRegistryAdapter.id]: mcpRegistryAdapter,
  [mcpServerJsonAdapter.id]: mcpServerJsonAdapter,
  [mcpToolsAdapter.id]: mcpToolsAdapter,
  [openApiAdapter.id]: openApiAdapter,
  [llmsTxtAdapter.id]: llmsTxtAdapter,
  [apiCatalogAdapter.id]: apiCatalogAdapter,
  [htmlAdapter.id]: htmlAdapter,
});
export { MCP_TOOLS_PAGE_ADAPTER, mcpToolRef, mcpToolsAdapter } from "./mcp-tools.js";
