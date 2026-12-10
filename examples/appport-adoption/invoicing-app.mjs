// A small, real AppPort application used by the adoption walkthrough and Search's interop test.
//
// Everything here is AppPort's own code path: @appport/core defines the capabilities,
// @appport/authorization enforces permissions and delegated grants, @appport/server publishes
// the discovery document, public description and manifest and serves invocations over HTTP.
// Nothing in this file depends on AppPort Search.
//
// Run it on its own:   node examples/appport-adoption/invoicing-app.mjs [port]
//
// The bearer tokens below are example credentials for local development only.

import { createApplication, defineCapability } from "@appport/core";
import { createServer as createHttpServer } from "node:http";
import { createHttpBinding, createServer } from "@appport/server";
import { createNodeRequestListener } from "@appport/server/node";
import { MemoryDelegatedAuthority, combineAuthorizers, delegatedAuthorityAuthorizer, permissionAuthorizer } from "@appport/authorization";

export const APPLICATION_ID = "dev.example.invoicing";
/** Capabilities with a consequential effect: invoking them needs a delegated grant, not just a permission. */
const CONSEQUENTIAL = new Set(["invoice.create", "invoice.void"]);

/** Example credentials. A principal's permissions are what the application grants; Search has none of them. */
export const EXAMPLE_TOKENS = {
  "example-worker-token": { id: "billing-worker", permissions: ["invoices.write", "invoices.read"] },
  "example-reader-token": { id: "reporting-reader", permissions: ["invoices.read"] },
};

const money = {
  customerEmail: { type: "string", format: "email", description: "Email address the invoice is sent to" },
  amountCents: { type: "integer", minimum: 1, description: "Amount in the currency's minor unit" },
  currency: { type: "string", pattern: "^[A-Z]{3}$", description: "ISO 4217 currency code" },
};
const invoiceOut = { type: "object", required: ["id", "status"], properties: { id: { type: "string" }, status: { type: "string" } } };

/**
 * Two releases, so a manifest change can be observed:
 *   "1" — invoice.create and invoice.get
 *   "2" — invoice.create gains an optional dueDate and a new description, invoice.get is
 *         removed, invoice.void is added
 */
function capabilities(release, store, counter) {
  const create = defineCapability({
    name: "invoice.create",
    version: 1,
    description: release === "1" ? "Create an invoice for a customer and send it by email." : "Create an invoice for a customer, with an optional due date, and send it by email.",
    effect: "consequential",
    authorization: ["invoices.write"],
    authorizationContract: { required: true, scopes: ["invoices.write"] },
    idempotency: "supported",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["customerEmail", "amountCents", "currency"],
      properties: release === "1" ? money : { ...money, dueDate: { type: "string", format: "date", description: "Payment due date" } },
    },
    output: invoiceOut,
    handler: async (input) => {
      counter.calls.push("invoice.create");
      const id = `inv_${store.size + 1}`;
      store.set(id, { ...input, status: "sent" });
      return { id, status: "sent" };
    },
  });
  const get = defineCapability({
    name: "invoice.get",
    version: 1,
    description: "Read an invoice by id.",
    effect: "observation",
    authorization: ["invoices.read"],
    authorizationContract: { required: true, scopes: ["invoices.read"] },
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "Invoice id" } } },
    output: invoiceOut,
    handler: async ({ id }) => {
      counter.calls.push("invoice.get");
      return { id, status: store.get(id)?.status ?? "unknown" };
    },
  });
  const voidInvoice = defineCapability({
    name: "invoice.void",
    version: 1,
    description: "Void an invoice that has not been paid.",
    effect: "consequential",
    authorization: ["invoices.write"],
    authorizationContract: { required: true, scopes: ["invoices.write"] },
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: invoiceOut,
    handler: async ({ id }) => {
      counter.calls.push("invoice.void");
      const inv = store.get(id);
      if (inv) inv.status = "void";
      return { id, status: inv ? "void" : "unknown" };
    },
  });
  return release === "1" ? [create, get] : [create, voidInvoice];
}

/**
 * Start the application. `authority` is the application's own grant store: a consequential
 * capability (invoice.create, invoice.void) needs a delegated grant from it in addition to the
 * caller's permission. This example uses AppPort's in-memory authority behind AppPort's
 * `delegatedAuthorityAuthorizer` hook. AuthBoundry is not that hook: an application using it
 * replaces the authorizer with `createAuthBoundryAuthorizer` (see ADR 0006, Correction 1).
 *
 * `publish(release)` replaces the running release in place (same origin), the way a deployment
 * would, so a manifest change can be observed by anyone who looks again.
 */
export async function startInvoicingApp({ port = 0, host = "127.0.0.1", release = "1", authority = new MemoryDelegatedAuthority(), application: overrides = {}, files = new Map() } = {}) {
  const store = new Map();
  const counter = { calls: [], requests: [] };
  let current;
  const build = (r) => {
    const caps = capabilities(r, store, counter);
    const application = createApplication({
      application: { id: APPLICATION_ID, name: "Example Invoicing", version: r === "1" ? "1.0.0" : "1.1.0", description: "Creates, reads and voids invoices for a small business.", documentation: "https://example.com/invoicing/docs", ...overrides },
      mode: "production",
      authorizer: combineAuthorizers([
        permissionAuthorizer(),
        delegatedAuthorityAuthorizer({ grants: authority, require: (request) => CONSEQUENTIAL.has(request.capability.name) }),
      ]),
      capabilities: caps,
    });
    const server = createServer({
      application,
      authenticate: (request) => {
        const token = /^Bearer (.+)$/.exec(request.headers?.authorization ?? "")?.[1];
        const known = token ? EXAMPLE_TOKENS[token] : undefined;
        if (!known) return undefined;
        const principal = { id: known.id, type: "application" };
        return { principal, session: { id: `session-${known.id}`, applicationId: overrides.id ?? APPLICATION_ID, createdAt: new Date().toISOString(), principal, permissions: known.permissions } };
      },
      publication: { public: true, applicationDescription: true, capabilities: caps.map((c) => ({ name: c.name, version: c.version, purpose: true })) },
    });
    // What @appport/server/node's serve() does: bind HTTP and advertise the transport it serves.
    application.advertiseTransport({ kind: "http", endpoint: server.endpoints.request });
    return { release: r, server, listener: createNodeRequestListener(createHttpBinding({ server })) };
  };
  current = build(release);
  const httpServer = createHttpServer((req, res) => {
    // Every HTTP request this application receives, for the walkthrough's evidence.
    counter.requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization ? "present" : "absent" });
    // Plain files the operator of this origin serves next to the application, e.g. the
    // ownership file a Search instance asks a publisher to place (see examples/publisher).
    const file = req.method === "GET" ? files.get(req.url) : undefined;
    if (file !== undefined) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(file);
      return;
    }
    current.listener(req, res);
  });
  await new Promise((resolve) => httpServer.listen(port, host, resolve));
  const bound = httpServer.address().port;
  return {
    origin: `http://${host}:${bound}`,
    port: bound,
    get release() {
      return current.release;
    },
    authority,
    /** Static files served at exact paths (path -> text). */
    files,
    /** Capability handler executions, in order. */
    calls: counter.calls,
    /** HTTP requests received: method, path, whether an Authorization header was sent. */
    requests: counter.requests,
    publish: async (r) => {
      const previous = current;
      current = build(r);
      await previous.server.close();
    },
    close: async () => {
      await current.server.close();
      const closed = new Promise((resolve) => httpServer.close(() => resolve()));
      httpServer.closeAllConnections();
      await closed;
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startInvoicingApp({ port: Number(process.argv[2] ?? 4100), release: process.env.RELEASE ?? "1" });
  console.log(`Example Invoicing (release ${app.release}) at ${app.origin}`);
  console.log(`  discovery: ${app.origin}/.well-known/appport`);
  console.log("  Ctrl-C to stop.");
  process.on("SIGINT", () => app.close().then(() => process.exit(0)));
}
