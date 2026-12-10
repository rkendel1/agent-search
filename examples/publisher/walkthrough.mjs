// Publishing to AppPort Search, end to end, on your machine.
//
//   npm ci && npm run build        (once, from the repository root)
//   node examples/publisher/walkthrough.mjs
//
// Two publishers: Dana (an individual) publishes an AppPort application; Acme (an
// organization) publishes an A2A agent (read from its URL), an OpenAPI API (a submitted
// document, visible to Acme's organization only) and an MCP server (server.json and tools).
// Every step is a REST call a publisher would make. Ownership is proven by serving a file on
// the origin. Nothing is invoked and nothing is authorized: publishing records claims.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp } from "@appport/search";
import { startInvoicingApp } from "../appport-adoption/invoicing-app.mjs";
import { agentCard, mcpServer, mcpTools, openapi, startAcmeSite } from "./acme-site.mjs";

const say = (who, what) => console.log(`[${who}] ${what}`);
const timings = [];
const timed = async (label, fn) => {
  const t = performance.now();
  const r = await fn();
  timings.push([label, performance.now() - t]);
  return r;
};

const dir = mkdtempSync(join(tmpdir(), "appport-publisher-"));
const dana = { app: await startInvoicingApp() };
const acme = { site: await startAcmeSite() };
initDataDir(dir);
// Local development only: lets Search read these loopback origins (and accept their plain-http ownership files).
const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: `${dana.app.port},${acme.site.port}` }, { dataDir: dir });
config.log = "silent";
const rt = await SearchRuntime.open(config, { log: () => {} });
const http = await startHttp(rt, { port: 0 });
const worker = new SearchWorker(rt, { pollMs: 100 });
worker.start();
const adminKey = (await rt.keys.create({ name: "operator", owner: "ops", permissions: ["search.read", "search.admin"] })).secret;
const readerKey = (await rt.keys.create({ name: "developer", owner: "dev", permissions: ["search.read"] })).secret;
const acmeStaffKey = (await rt.keys.create({ name: "acme staff", owner: "acme", permissions: ["search.read"], scopes: ["public", "org:acme"] })).secret;
say("search", `running at ${http.url} (data in ${dir})`);

const call = async (key, method, path, body) => {
  const res = await fetch(`${http.url}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${json.error?.message}`);
  return json;
};
const settle = async (key, id) => {
  for (;;) {
    const v = await call(key, "GET", `/v1/publications/${id}`);
    if (!v.refresh.inProgress) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
};
const indexed = async (key, intent, nativeId) => {
  for (let i = 0; i < 100; i++) {
    const r = (await call(key, "POST", "/v1/discover", { intent, types: ["capability"] })).results.find((x) => x.native?.id === nativeId);
    if (r) return r;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${nativeId} not found`);
};
/** Request a challenge, place it where it says, verify. */
const prove = async (key, id, place) => {
  const c = await call(key, "POST", `/v1/publications/${id}/challenges`, { method: "http" });
  place(c.instructions.content);
  const r = await call(key, "POST", `/v1/publications/${id}/challenges/${c.id}/verify`);
  if (r.outcome !== "verified") throw new Error(r.reason);
  return r;
};

try {
  // --- The operator creates two publisher identities. Each gets a key that acts only for it.
  const danaPub = await call(adminKey, "POST", "/v1/admin/publishers", { name: "Dana Developer", kind: "individual" });
  const acmePub = await call(adminKey, "POST", "/v1/admin/publishers", { name: "Acme Corp", kind: "organization", organizationId: "acme" });
  say("operator", `publishers: ${danaPub.publisher.id} (individual; scopes ${danaPub.scopes}), ${acmePub.publisher.id} (organization; scopes ${acmePub.scopes})`);

  // --- Dana: an AppPort application, published from its origin.
  const d = await timed("appport: create draft", () => call(danaPub.secret, "POST", "/v1/publications", { protocol: "appport", url: dana.app.origin }));
  const preview = await timed("appport: preview", () => call(danaPub.secret, "GET", `/v1/publications/${d.publication.id}/preview`));
  say("dana", `draft ${d.publication.id}; preview: ${preview.capabilities.map((c) => c.name).join(", ")}`);
  try {
    await call(danaPub.secret, "POST", `/v1/publications/${d.publication.id}/publish`);
  } catch (e) {
    say("dana", `publish before proving ownership: ${e.message}`);
  }
  await timed("appport: challenge + verify (HTTP)", () => prove(danaPub.secret, d.publication.id, (line) => dana.app.files.set("/.well-known/appport-search-verification.txt", line)));
  await call(danaPub.secret, "POST", `/v1/publications/${d.publication.id}/publish`);
  const dv = await timed("appport: publish (discovery run settled)", () => settle(danaPub.secret, d.publication.id));
  say("dana", `state ${dv.state}; resource ${dv.resource.id}; capabilities ${dv.capabilities.length}; ownership ${dv.ownership.status} until ${dv.ownership.expiresAt}`);
  const inv = await timed("appport: searchable", () => indexed(readerKey, "create an invoice", "invoice.create"));
  const detail = await call(readerKey, "GET", `/v1/capabilities/${encodeURIComponent(inv.id)}`);
  const p = detail.providers.find((x) => x.publisher).publisher;
  say("developer", `invoice.create: registered by ${p.identity.name}; ownership ${p.ownership.state} (${p.ownership.method}); capability checks: ${detail.evidence.checks.map((c) => c.dimension).join(", ") || "none"}`);
  say("developer", p.note);

  // --- Acme: several resources, one organization.
  const site = acme.site;
  const a2a = await call(acmePub.secret, "POST", "/v1/publications", { protocol: "a2a", url: `${site.origin}/.well-known/agent-card.json` });
  await timed("a2a: challenge + verify (HTTP)", () => prove(acmePub.secret, a2a.publication.id, site.serveOwnershipLine));
  await call(acmePub.secret, "POST", `/v1/publications/${a2a.publication.id}/publish`);
  const av = await timed("a2a: publish (discovery run settled)", () => settle(acmePub.secret, a2a.publication.id));
  say("acme", `A2A agent: ${av.state}, skills ${av.capabilities.map((c) => c.name).join(", ")}`);

  const oas = await call(acmePub.secret, "POST", "/v1/publications", { protocol: "openapi", url: `${site.origin}/billing/openapi.json`, document: JSON.stringify(openapi(site.origin)), scope: "org:acme" });
  await prove(acmePub.secret, oas.publication.id, site.serveOwnershipLine);
  const ov = await timed("openapi: publish (submitted document)", () => call(acmePub.secret, "POST", `/v1/publications/${oas.publication.id}/publish`));
  say("acme", `OpenAPI (org:acme only): ${ov.state}, operations ${ov.capabilities.map((c) => c.name).join("; ")}`);

  const mcp = await call(acmePub.secret, "POST", "/v1/publications", { protocol: "mcp", url: `${site.origin}/mcp`, document: JSON.stringify(mcpServer(site.origin)), tools: JSON.stringify(mcpTools), scope: "org:acme" });
  await prove(acmePub.secret, mcp.publication.id, site.serveOwnershipLine);
  const mv = await call(acmePub.secret, "POST", `/v1/publications/${mcp.publication.id}/publish`);
  say("acme", `MCP server (org:acme only): ${mv.state}, tools ${mv.capabilities.map((c) => c.name).join(", ")}`);

  await indexed(acmeStaffKey, "list a customer's invoices", "listInvoices");
  const publicView = (await call(readerKey, "POST", "/v1/discover", { intent: "list a customer's invoices", types: ["capability"] })).results.filter((r) => r.native?.id === "listInvoices");
  say("isolation", `org-only API: found by Acme staff; found by a public key: ${publicView.length}`);

  // --- Changes: Acme adds an operation (a new document) and a skill (the card at its URL).
  const updated = await timed("openapi: update document", () => call(acmePub.secret, "POST", `/v1/publications/${oas.publication.id}/document`, { document: JSON.stringify(openapi(site.origin, ["listInvoices", "exportInvoices"])) }));
  say("acme", `OpenAPI updated: ${updated.publication.capabilities.map((c) => `${c.name} [${c.status}]`).join("; ")}`);
  site.files.set("/.well-known/agent-card.json", { type: "application/json", body: JSON.stringify(agentCard(site.origin, true)) });
  await call(acmePub.secret, "POST", `/v1/publications/${a2a.publication.id}/refresh`);
  const ar = await timed("a2a: refresh (change detected)", async () => {
    for (;;) {
      const v = await call(acmePub.secret, "GET", `/v1/publications/${a2a.publication.id}`);
      if (v.refresh.lastOutcome === "changed" && !v.refresh.inProgress && v.capabilities.length === 3) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
  });
  say("acme", `A2A refreshed: ${ar.capabilities.map((c) => c.name).join(", ")}`);

  // --- Withdrawal: the MCP server is retired by its publisher; its history stays readable.
  const retired = await call(acmePub.secret, "POST", `/v1/publications/${mcp.publication.id}/retire`, { reason: "replaced by the billing API" });
  const history = await call(acmePub.secret, "GET", `/v1/publications/${mcp.publication.id}/history`);
  say("acme", `MCP withdrawn: ${retired.state}; history: ${history.audit.length} audit events, ${history.ledger.events.length} lifecycle events, ${history.ledger.observations.length} observations`);

  // --- What Search never did.
  const sent = [...dana.app.requests, ...site.requests].filter((r) => r.authorization === "present").length;
  say("search", `credentials sent to publishers' origins: ${sent}; AppPort capability calls: ${dana.app.calls.length}`);
  console.log("\nTimings (this machine, in-process Search, loopback origins):");
  for (const [label, ms] of timings) console.log(`  ${label.padEnd(42)} ${ms.toFixed(0).padStart(6)} ms`);
} finally {
  await http.close();
  await worker.stop();
  await rt.close();
  await dana.app.close();
  await acme.site.close();
  rmSync(dir, { recursive: true, force: true });
}
