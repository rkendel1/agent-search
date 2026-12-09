export { INDEX_FORMAT, projectResource, viewerForScope, type IndexDoc } from "./projection.js";
export { IndexProjector, readState, DOCS, STATE, type IndexState, type RebuildStatus, type StoredDoc, type ProjectorOptions } from "./store.js";
export { IndexReader, SearchError, MAX_LIMIT, MAX_QUERY_CHARS, type QueryFilters, type QueryRequest, type Hit } from "./reader.js";
export { SearchApi, viewerOf, COVERAGE_NOTE, type SearchApiOptions, type SearchResult, type Evidence, type Coverage, type QueryResponse, type DiscoverResponse } from "./api.js";
export { tokenize } from "./text.js";
