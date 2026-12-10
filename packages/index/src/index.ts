export { INDEX_FORMAT, capabilityFacet, projectResource, schemaFields, viewerForScope, type CapabilityFacet, type IndexDoc, type SchemaField } from "./projection.js";
export { IndexProjector, readState, DOCS, STATE, type IndexState, type RebuildStatus, type StoredDoc, type ProjectorOptions } from "./store.js";
export { IndexReader, SearchError, MAX_LIMIT, MAX_QUERY_CHARS, effectiveLabels, type QueryFilters, type QueryRequest, type Hit } from "./reader.js";
export { SearchApi, explain, viewerOf, COVERAGE_NOTE, type MatchExplanation, type SearchApiOptions, type SearchResult, type Evidence, type Coverage, type QueryResponse, type DiscoverResponse } from "./api.js";
export { tokenize } from "./text.js";
