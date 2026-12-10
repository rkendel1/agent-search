import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createAppPortServer, type AppPortServer } from "@appport/server";
import { serve, type RunningServer } from "@appport/server/node";
import { ERROR_STATUS, SessionPrincipals, VERSION, createSearchApplication, identify } from "./app.js";
import { baseUrl } from "./config.js";
import type { SearchRuntime } from "./runtime.js";

/**
 * The HTTP surface:
 *
 *   /v1/...                REST, one route per capability (same authorization as AppPort)
 *   /appport, /appport/manifest, /.well-known/appport   the AppPort HTTP binding
 *   /healthz, /readyz      liveness and readiness
 *   /ui, /ui/appport-search.js   the drop-in search UI and a demo page
 *
 * Keys are bearer tokens (Authorization: Bearer <key>, or X-API-Key). No cookies are
 * used, so CORS allows any origin at the protocol level; a request that carries an
 * Origin is refused unless its key was issued for that origin.
 */

const UI_DIR = new URL("../../ui/", import.meta.url);

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  capability: string;
  input: (match: RegExpExecArray, url: URL, body: unknown) => unknown;
  /** Used by this instance's federation page (/ui/federation): an operator key may be sent from this instance's own origin. */
  operatorPage?: true;
}

/** Set only by the server, from the matched route; any value a client sends is dropped. */
export const OPERATOR_PAGE_HEADER = "x-appport-search-operator-page";

const qp = (url: URL, name: string): string | undefined => url.searchParams.get(name) ?? undefined;
const qint = (url: URL, name: string): number | undefined => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined);

export const ROUTES: Route[] = [
  { method: "POST", pattern: /^\/v1\/search$/, capability: "search.query", input: (_m, _u, b) => b ?? {} },
  {
    method: "GET",
    pattern: /^\/v1\/search$/,
    capability: "search.query",
    input: (_m, u) => ({
      ...(qp(u, "q") !== undefined ? { q: qp(u, "q") } : {}),
      ...(u.searchParams.getAll("type").length ? { types: u.searchParams.getAll("type") } : {}),
      ...(qint(u, "limit") !== undefined ? { limit: qint(u, "limit") } : {}),
      ...(qp(u, "cursor") ? { cursor: qp(u, "cursor") } : {}),
      ...(u.searchParams.getAll("source").length ? { sources: u.searchParams.getAll("source") } : {}),
    }),
  },
  { method: "POST", pattern: /^\/v1\/retrieve$/, capability: "search.retrieve", input: (_m, _u, b) => b ?? {} },
  { method: "POST", pattern: /^\/v1\/discover$/, capability: "search.discover", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/resources\/([^/]+)$/, capability: "search.get", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "GET", pattern: /^\/v1\/capabilities\/([^/]+)$/, capability: "search.capability", input: (m, u) => ({ id: decodeURIComponent(m[1]!), ...(qp(u, "asOf") ? { asOf: qp(u, "asOf") } : {}) }) },
  {
    method: "GET",
    pattern: /^\/v1\/resources\/([^/]+)\/related$/,
    capability: "search.related",
    input: (m, u) => ({
      id: decodeURIComponent(m[1]!),
      ...(qp(u, "relationship") ? { relationship: qp(u, "relationship") } : {}),
      ...(qp(u, "direction") ? { direction: qp(u, "direction") } : {}),
      ...(qint(u, "limit") !== undefined ? { limit: qint(u, "limit") } : {}),
      ...(qp(u, "cursor") ? { cursor: qp(u, "cursor") } : {}),
    }),
  },
  { method: "POST", pattern: /^\/v1\/ingest$/, capability: "search.ingest", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/ingest\/([^/]+)$/, capability: "search.ingestion.status", input: (m) => ({ runId: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/browse$/, capability: "search.browse", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/status$/, capability: "search.status", input: () => ({}) },
  { method: "GET", pattern: /^\/v1\/verification\/ranking$/, capability: "search.verification.ranking", input: () => ({}) },
  { method: "GET", pattern: /^\/v1\/resources\/([^/]+)\/verification$/, capability: "search.verification.get", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  {
    method: "GET",
    pattern: /^\/v1\/resources\/([^/]+)\/verification\/history$/,
    capability: "search.verification.history",
    input: (m, u) => ({ id: decodeURIComponent(m[1]!), ...(qp(u, "limit") ? { limit: Number(qp(u, "limit")) } : {}), ...(qp(u, "dimension") ? { dimension: qp(u, "dimension") } : {}) }),
  },
  { method: "GET", pattern: /^\/v1\/resources\/([^/]+)\/verification\/changes$/, capability: "search.verification.changes", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "GET", pattern: /^\/v1\/resources\/([^/]+)\/verification\/availability$/, capability: "search.verification.availability", input: (m, u) => ({ id: decodeURIComponent(m[1]!), ...(qp(u, "limit") ? { limit: Number(qp(u, "limit")) } : {}) }) },
  { method: "GET", pattern: /^\/v1\/resources\/([^/]+)\/relationships$/, capability: "search.verification.relationships", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/resources\/([^/]+)\/verification$/, capability: "search.verification.request", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/admin\/resources\/([^/]+)\/verification$/, capability: "search.admin.verification.request", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/admin\/rebuild$/, capability: "search.rebuild", input: () => ({}) },
  // Publishing: a publisher key manages its own publisher's publications.
  { method: "GET", pattern: /^\/v1\/publisher$/, capability: "search.publisher.get", input: () => ({}) },
  { method: "POST", pattern: /^\/v1\/publisher\/keys$/, capability: "search.publisher.keys.create", input: (_m, _u, b) => b ?? {} },
  { method: "POST", pattern: /^\/v1\/publisher\/keys\/([^/]+)\/rotate$/, capability: "search.publisher.keys.rotate", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/publisher\/keys\/([^/]+)\/revoke$/, capability: "search.publisher.keys.revoke", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/publications$/, capability: "search.publication.create", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/publications$/, capability: "search.publication.list", input: () => ({}) },
  { method: "GET", pattern: /^\/v1\/publications\/([^/]+)$/, capability: "search.publication.get", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "GET", pattern: /^\/v1\/publications\/([^/]+)\/preview$/, capability: "search.publication.preview", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "GET", pattern: /^\/v1\/publications\/([^/]+)\/history$/, capability: "search.publication.history", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/publications\/([^/]+)\/document$/, capability: "search.publication.document", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/publications\/([^/]+)\/challenges$/, capability: "search.publication.challenge", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) },
  { method: "POST", pattern: /^\/v1\/publications\/([^/]+)\/challenges\/([^/]+)\/verify$/, capability: "search.publication.verify", input: (m) => ({ id: decodeURIComponent(m[1]!), challengeId: decodeURIComponent(m[2]!) }) },
  ...(["publish", "refresh", "retire", "reactivate", "visibility", "transfer", "accept"] as const).map(
    (action): Route => ({ method: "POST", pattern: new RegExp(`^/v1/publications/([^/]+)/${action}$`), capability: `search.publication.${action}`, input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) }),
  ),
  // Federation export (a peer's federation key).
  { method: "GET", pattern: /^\/v1\/federation$/, capability: "search.federation.info", input: () => ({}) },
  { method: "GET", pattern: /^\/v1\/federation\/changes$/, capability: "search.federation.changes", input: (_m, u) => ({ ...(qp(u, "cursor") ? { cursor: qp(u, "cursor") } : {}), ...(qint(u, "limit") !== undefined ? { limit: qint(u, "limit") } : {}) }) },
  { method: "GET", pattern: /^\/v1\/federation\/identity$/, capability: "search.federation.identity", input: () => ({}) },
  { method: "GET", pattern: /^\/v1\/federation\/publications\/([^/]+)$/, capability: "search.federation.publication", input: (m) => ({ id: decodeURIComponent(m[1]!) }) },
  // Federation operator.
  { method: "GET", pattern: /^\/v1\/admin\/federation$/, capability: "search.admin.federation.network", input: () => ({}), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/federation\/keys$/, capability: "search.admin.federation.keys.create", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/admin\/federation\/signing$/, capability: "search.admin.federation.signing.status", input: () => ({}), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/federation\/signing\/rotate$/, capability: "search.admin.federation.signing.rotate", input: (_m, _u, b) => b ?? {}, operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/federation\/signing\/retire$/, capability: "search.admin.federation.signing.retire", input: (_m, _u, b) => b ?? {}, operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/federation\/signing\/compromise$/, capability: "search.admin.federation.signing.compromise", input: (_m, _u, b) => b ?? {}, operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/federation\/signing\/recover$/, capability: "search.admin.federation.signing.recover", input: (_m, _u, b) => b ?? {}, operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/peers\/([^/]+)\/trust$/, capability: "search.admin.peers.trust", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }), operatorPage: true },
  { method: "GET", pattern: /^\/v1\/admin\/peers$/, capability: "search.admin.peers.list", input: () => ({}), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/peers$/, capability: "search.admin.peers.add", input: (_m, _u, b) => b ?? {}, operatorPage: true },
  { method: "GET", pattern: /^\/v1\/admin\/peers\/([^/]+)$/, capability: "search.admin.peers.get", input: (m) => ({ id: decodeURIComponent(m[1]!) }), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/peers\/([^/]+)$/, capability: "search.admin.peers.update", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/peers\/([^/]+)\/sync$/, capability: "search.admin.peers.sync", input: (m) => ({ id: decodeURIComponent(m[1]!) }), operatorPage: true },
  { method: "GET", pattern: /^\/v1\/admin\/peers\/([^/]+)\/syncs$/, capability: "search.admin.peers.syncs", input: (m, u) => ({ id: decodeURIComponent(m[1]!), ...(qint(u, "limit") !== undefined ? { limit: qint(u, "limit") } : {}) }), operatorPage: true },
  { method: "GET", pattern: /^\/v1\/admin\/peers\/([^/]+)\/imports$/, capability: "search.admin.peers.imports", input: (m, u) => ({ id: decodeURIComponent(m[1]!), ...(qp(u, "status") ? { status: qp(u, "status") } : {}) }), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/peers\/([^/]+)\/remove$/, capability: "search.admin.peers.remove", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }), operatorPage: true },
  { method: "GET", pattern: /^\/v1\/admin\/imports$/, capability: "search.admin.peers.imports", input: (_m, u) => ({ ...(qp(u, "status") ? { status: qp(u, "status") } : {}) }), operatorPage: true },
  { method: "POST", pattern: /^\/v1\/admin\/imports\/([^/]+)\/review$/, capability: "search.admin.imports.review", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }), operatorPage: true },
  // Operator.
  { method: "POST", pattern: /^\/v1\/admin\/publishers$/, capability: "search.admin.publishers.create", input: (_m, _u, b) => b ?? {} },
  { method: "GET", pattern: /^\/v1\/admin\/publications$/, capability: "search.admin.publishers.list", input: () => ({}) },
  { method: "POST", pattern: /^\/v1\/admin\/publications\/([^/]+)$/, capability: "search.admin.publication", input: (m, _u, b) => ({ ...(b as object), id: decodeURIComponent(m[1]!) }) },
];

const STATUS: Record<string, number> = {
  INVALID_REQUEST: 400,
  INVALID_INPUT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  UNKNOWN_CAPABILITY: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  ...ERROR_STATUS,
};

function corsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  return origin
    ? { "access-control-allow-origin": origin, vary: "Origin", "access-control-allow-headers": "authorization, content-type, x-api-key", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-max-age": "600" }
    : {};
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...corsHeaders(req), ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerRecord(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(req.headers)) out[k] = Array.isArray(v) ? v.join(", ") : v;
  delete out[OPERATOR_PAGE_HEADER];
  return out;
}

export interface HttpServer {
  url: string;
  port: number;
  appport: AppPortServer;
  close(): Promise<void>;
}

export async function startHttp(rt: SearchRuntime, options: { port?: number; host?: string } = {}): Promise<HttpServer> {
  const principals = new SessionPrincipals();
  const { app, capabilityNames } = createSearchApplication({
    config: rt.config,
    api: rt.api,
    discovery: rt.discovery,
    ledger: rt.ledger,
    publications: rt.publications,
    verification: rt.verification,
    feed: rt.feed,
    federation: rt.federation,
    keys: rt.keys,
    services: rt.services,
    browser: rt.browser,
    usage: rt.usage,
    limiter: rt.limiter,
    providers: rt.providers,
    web: rt.web,
    webStatus: rt.webStatus,
    retriever: rt.retriever,
    principals,
    requestRebuild: () => rt.requestRebuild(),
    workerStatus: () => rt.workerStatus(),
    log: rt.log,
  });
  const operatorPageToken = randomUUID();
  const appport = createAppPortServer({
    application: app as never,
    // The operator-page marker is honoured only when REST set it, proven by this process's random
    // token: a client sending the header itself (on REST or on the AppPort binding) gets nothing.
    authenticate: (request: { headers?: Readonly<Record<string, string | undefined>>; origin?: string }) => {
      const headers = { ...(request.headers ?? {}) };
      const marked = headers[OPERATOR_PAGE_HEADER] === operatorPageToken;
      delete headers[OPERATOR_PAGE_HEADER];
      return identify(rt.keys, principals, { ...request, headers: marked ? { ...headers, [OPERATOR_PAGE_HEADER]: "1" } : headers });
    },
    publication: {
      public: true,
      applicationDescription: true,
      capabilities: capabilityNames.map((name) => ({ name, version: 1, purpose: true })),
    },
  } as never);

  const uiFile = (name: string) => readFileSync(new URL(name, UI_DIR));

  const rest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const started = Date.now();
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/healthz") return sendJson(req, res, 200, { status: "ok", version: VERSION });
      if (req.method === "GET" && url.pathname === "/readyz") {
        const r = await rt.readiness();
        return sendJson(req, res, r.ready ? 200 : 503, r);
      }
      if (req.method === "GET" && url.pathname === "/") {
        return sendJson(req, res, 200, {
          name: "AppPort Search",
          version: VERSION,
          api: "/v1",
          appport: "/.well-known/appport",
          ui: "/ui",
          note: "Search covers what this instance has recorded. Authenticate with Authorization: Bearer <APPPORT_SEARCH_API_KEY>.",
        });
      }
      if (req.method === "GET" && url.pathname === "/ui/appport-search.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" });
        res.end(uiFile("appport-search.js"));
        return;
      }
      if (req.method === "GET" && (url.pathname === "/ui" || url.pathname === "/ui/")) {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
          "referrer-policy": "no-referrer",
        });
        res.end(uiFile("index.html"));
        return;
      }
      if (req.method === "GET" && (url.pathname === "/ui/publisher" || url.pathname === "/ui/publisher.js" || url.pathname === "/ui/federation" || url.pathname === "/ui/federation.js")) {
        const name = url.pathname.startsWith("/ui/publisher") ? "publisher" : "federation";
        const page = !url.pathname.endsWith(".js");
        res.writeHead(200, {
          "content-type": page ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          ...(page ? { "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; form-action 'none'", "referrer-policy": "no-referrer" } : {}),
        });
        res.end(uiFile(page ? `${name}.html` : `${name}.js`));
        return;
      }
      if (req.method === "GET" && url.pathname === "/ui/demo.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        res.end(uiFile("demo.js"));
        return;
      }

      let route: Route | undefined;
      let match: RegExpExecArray | null = null;
      for (const r of ROUTES) {
        if (r.method !== req.method) continue;
        match = r.pattern.exec(url.pathname);
        if (match) {
          route = r;
          break;
        }
      }
      if (!route || !match) {
        const known = ROUTES.some((r) => r.pattern.test(url.pathname));
        return sendJson(req, res, known ? 405 : 404, { error: { code: known ? "METHOD_NOT_ALLOWED" : "NOT_FOUND", message: known ? "method not allowed" : "no such endpoint; see /v1 routes in the API reference" } });
      }
      let body: unknown;
      if (req.method === "POST") {
        // Submitted native documents may be up to 1 MiB (plus JSON encoding); everything else keeps the general limit.
        const limit = /^search\.publication\.(create|document)$/.test(route.capability) ? Math.max(rt.config.limits.maxBodyBytes, 1_200_000) : rt.config.limits.maxBodyBytes;
        const raw = await readBody(req, limit);
        if (raw.trim()) {
          try {
            body = JSON.parse(raw);
          } catch {
            return sendJson(req, res, 400, { error: { code: "INVALID_REQUEST", message: "body must be JSON" } });
          }
        }
      }
      const identity = await appport.identify({ transport: "http", headers: { ...headerRecord(req), ...(route.operatorPage ? { [OPERATOR_PAGE_HEADER]: operatorPageToken } : {}) }, ...(req.headers.origin ? { origin: req.headers.origin } : {}) });
      const response = (await appport.handleUnary(
        { protocol: "appport/1", type: "request", requestId: `rest_${randomUUID()}`, capability: { name: route.capability, version: 1 }, input: route.input(match, url, body) },
        { identity, transport: "http" },
      )) as { ok: boolean; output?: unknown; error?: { code: string; message: string; details?: unknown; retryable?: boolean } };
      if (response.ok) return sendJson(req, res, 200, response.output);
      const err = response.error ?? { code: "INTERNAL_ERROR", message: "internal error" };
      const status = STATUS[err.code] ?? 500;
      const retryAfter = (err.details as { retryAfterMs?: number } | undefined)?.retryAfterMs;
      rt.log("http.error", { method: req.method, path: route.capability, status, code: err.code, ms: Date.now() - started });
      return sendJson(req, res, status, { error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}), ...(err.retryable ? { retryable: true } : {}) } }, retryAfter ? { "retry-after": String(Math.ceil(retryAfter / 1000)) } : {});
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      if (status === 500) rt.log("http.internal-error", { message: (e as Error).message?.slice(0, 300) });
      if (!res.headersSent) sendJson(req, res, status, { error: { code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR", message: status === 413 ? "request body too large" : "internal error" } });
    }
  };

  const running: RunningServer = await serve({
    server: appport,
    port: options.port ?? rt.config.port,
    host: options.host ?? rt.config.host,
    websocket: false,
    cors: { origins: "*", headers: ["authorization", "content-type", "x-api-key"] },
    maxBodyBytes: rt.config.limits.maxBodyBytes,
    errorStatus: ERROR_STATUS,
    fallback: (req: IncomingMessage, res: ServerResponse) => void rest(req, res),
  } as never);
  rt.log("http.listening", { url: baseUrl(rt.config, running.port), appport: "/.well-known/appport" });
  return {
    url: baseUrl(rt.config, running.port),
    port: running.port,
    appport,
    close: () => running.close(),
  };
}
