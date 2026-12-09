/** Local protocol fixtures. Shapes follow the published specifications; values are invented test data. */

export const A2A_1_CARD = {
  name: "Trip Planner",
  description: "Researches destinations and arranges travel itineraries.",
  version: "2.1.0",
  supportedInterfaces: [
    { url: "https://agents.example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    { url: "https://agents.example.com/a2a/rest", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
    { url: "https://shared.example.com/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "trip" },
  ],
  provider: { organization: "Example Travel", url: "https://example.com" },
  documentationUrl: "https://example.com/docs/trip-planner",
  capabilities: { streaming: true },
  securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
  securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain", "application/json"],
  skills: [
    { id: "research", name: "Destination research", description: "Researches destinations, weather and events.", tags: ["travel", "research"] },
    { id: "book", name: "Arrange travel", description: "Builds and books an itinerary.", tags: ["travel", "booking"], examples: ["Book a trip to Lisbon in May"] },
  ],
  signatures: [{ protected: "eyJhbGciOiJFUzI1NiJ9", signature: "c2ln" }],
};

export const A2A_03_CARD = {
  protocolVersion: "0.3.0",
  name: "Legacy Helper",
  description: "An agent card in the 0.3 shape.",
  url: "https://legacy.example.com/a2a",
  preferredTransport: "JSONRPC",
  additionalInterfaces: [{ url: "https://legacy.example.com/a2a/grpc", transport: "GRPC" }],
  version: "1.0.0",
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "help", name: "Help", description: "Answers questions.", tags: ["help"] }],
};

export const MCP_REGISTRY_PAGE = {
  servers: [
    {
      server: {
        $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
        name: "io.example/weather",
        description: "Weather forecasts for travel planning.",
        version: "1.2.0",
        repository: { url: "https://github.com/example/weather-mcp", source: "github" },
        remotes: [
          { type: "streamable-http", url: "https://mcp.example.com/weather", headers: [{ name: "Authorization", isRequired: true, isSecret: true }] },
          { type: "sse", url: "https://{tenant}.example.com/sse" },
        ],
      },
      _meta: { "io.modelcontextprotocol.registry/official": { status: "active", publishedAt: "2026-10-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", isLatest: true } },
    },
    {
      server: { name: "io.example/flights", description: "Flight search.", version: "0.4.0", packages: [{ registryType: "npm", identifier: "@example/flights-mcp", version: "0.4.0", transport: { type: "stdio" } }] },
      _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
    },
  ],
  metadata: { nextCursor: "io.example/flights:0.4.0", count: 2 },
};

export const OPENAPI_31 = {
  openapi: "3.1.0",
  info: { title: "Itinerary API", version: "1.0.0", description: "Create and read itineraries." },
  servers: [{ url: "https://api.example.com/v1" }],
  components: {
    securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Key" } },
    schemas: { Itinerary: { type: "object", properties: { id: { type: "string" }, legs: { type: "array", items: { $ref: "#/components/schemas/Leg" } } } }, Leg: { type: "object", properties: { from: { type: "string" } } } },
  },
  security: [{ key: [] }],
  paths: {
    "/itineraries": {
      post: {
        operationId: "createItinerary",
        summary: "Create an itinerary",
        requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Itinerary" } } } },
        responses: { "201": { description: "created", content: { "application/json": { schema: { $ref: "#/components/schemas/Itinerary" } } } } },
      },
    },
    "/itineraries/{id}": {
      get: { summary: "Read an itinerary", security: [], responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "https://schemas.example.org/itinerary.json" } } } } } },
    },
  },
};

export const OPENAPI_YAML = `openapi: 3.0.3
info:
  title: Hotel API
  version: "2"
paths:
  /hotels:
    get:
      operationId: searchHotels
      summary: Search hotels
      responses:
        "200":
          description: ok
`;

export const SWAGGER_2 = { swagger: "2.0", info: { title: "Old", version: "1" }, paths: {} };

export const LLMS_TXT = `# Example Travel

> Machine-facing documentation for the Example Travel platform.

## Docs

- [API reference](https://example.com/docs/api.md): the REST API
- [OpenAPI](https://example.com/openapi.json): machine-readable API description
- [Partner site](https://partner.example.org/): elsewhere
`;

export const HTML_PAGE = `<!doctype html><html><head>
<title>Example Travel</title>
<meta name="description" content="Plan trips with Example Travel.">
<link rel="service-desc" href="/openapi.json" type="application/json">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Example Travel","url":"https://example.com"}</script>
<script>fetch("/should-never-run")</script>
</head><body>Hello</body></html>`;

export const API_CATALOG = {
  linkset: [{ anchor: "https://example.com/apis/itinerary", "service-desc": [{ href: "https://example.com/openapi.json", type: "application/json" }], "service-doc": [{ href: "https://example.com/docs/api" }] }],
};
