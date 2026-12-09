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
export { APPPORT_ADAPTER, appportFromDiscovery, discoverAppPort, retrieverFetch, type AppPortDiscovery, type AppPortVerification } from "./appport.js";

/** Document adapters by id. */
export const DOCUMENT_ADAPTERS: Readonly<Record<string, DocumentAdapter>> = Object.freeze({
  [a2aAdapter.id]: a2aAdapter,
  [mcpRegistryAdapter.id]: mcpRegistryAdapter,
  [mcpServerJsonAdapter.id]: mcpServerJsonAdapter,
  [openApiAdapter.id]: openApiAdapter,
  [llmsTxtAdapter.id]: llmsTxtAdapter,
  [apiCatalogAdapter.id]: apiCatalogAdapter,
  [htmlAdapter.id]: htmlAdapter,
});
