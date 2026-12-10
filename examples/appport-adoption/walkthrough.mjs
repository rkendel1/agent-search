// From a search to an authorized AppPort call, on your machine, with no hosted service.
//
//   npm ci && npm run build        (once, from the repository root)
//   node examples/appport-adoption/walkthrough.mjs
//
// Each step prints which package did the work. Search finds and describes; AppPort connects
// and invokes; the application's own authority decides. Search never calls the capability.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp } from "@appport/search";
import { SearchClient } from "@appport/search/client";
import { appportTarget, compareContract } from "@appport/search/appport";
import { AppPort } from "@appport/client";
import { createHttpTransport } from "@appport/transport-http";
import { startInvoicingApp } from "./invoicing-app.mjs";

const say = (who, what) => console.log(`[${who}] ${what}`);
const dir = mkdtempSync(join(tmpdir(), "appport-adoption-"));
const app = await startInvoicingApp();
say("app", `Example Invoicing is running at ${app.origin} (AppPort server, its own credentials and grants)`);

// --- A self-hosted Search. Loopback retrieval is off by default; the development setting
// --- allows exactly this application's port.
initDataDir(dir);
const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(app.port) }, { dataDir: dir });
config.log = "silent";
const rt = await SearchRuntime.open(config, { log: () => {} });
const http = await startHttp(rt, { port: 0 });
const worker = new SearchWorker(rt, { pollMs: 100 });
worker.start();
const operator = new SearchClient({ baseUrl: http.url, apiKey: (await rt.keys.create({ name: "operator", owner: "me", permissions: ["search.read", "search.ingest"] })).secret });
const search = new SearchClient({ baseUrl: http.url, apiKey: (await rt.keys.create({ name: "developer", owner: "me", permissions: ["search.read"] })).secret });
say("search", `Search is running at ${http.url}`);

try {
  // 0. Search learns about the application from its public AppPort documents.
  const { run } = await operator.ingest({ seeds: [{ kind: "origin", url: app.origin }] });
  for (let s = await operator.ingestion(run.id); s.run.status !== "completed"; s = await operator.ingestion(run.id)) await new Promise((r) => setTimeout(r, 100));
  const gets = app.requests.filter((r) => r.method === "GET").length;
  const withCredentials = app.requests.filter((r) => r.authorization === "present").length;
  say("search", `ingested ${app.origin}: ${app.requests.length} requests (${gets} GET), ${withCredentials} with credentials, ${app.calls.length} capability calls`);

  // 1. Discover: describe the task, not the API.
  let found;
  for (let i = 0; i < 50 && !found; i++) {
    found = (await search.discover({ intent: "Create and send an invoice" })).results[0];
    if (!found) await new Promise((r) => setTimeout(r, 100));
  }
  if (!found) throw new Error("Search did not find the capability");
  say("search", `discover("Create and send an invoice") -> ${found.title} (match: ${found.match.kind}, terms in name: ${found.match.fields.name.join(", ")}; checks: ${found.match.evidence.verified.join(", ") || "none"})`);

  // 2. Inspect: the contract as Search recorded it, with where each fact came from.
  const view = await search.capability(found.id);
  say("search", `inputs: ${view.contract.inputs.map((f) => f.name + (f.required ? "*" : "")).join(", ")}; permissions: ${view.requirements.permissions?.value.join(", ")}; effect: ${view.requirements.effect?.value}`);
  say("search", `not checked: ${view.evidence.notChecked.join("; ")}`);
  say("search", view.requirements.authority);

  // 3. Connect: AppPort's client discovers the application itself and reads its live manifest.
  const target = appportTarget(view);
  const client = await AppPort.discover({ origin: target.origin, transports: { http: createHttpTransport }, headers: { authorization: "Bearer example-worker-token" } });
  const manifest = await client.load();
  const cmp = compareContract(view, manifest);
  say("appport", `connected to ${manifest.application.id} ${manifest.application.version}; Search's record vs live contract: ${cmp.status}`);

  // 4. Authorize: the application decides. Without a grant from its authority, the call is refused.
  const input = { customerEmail: "customer@example.com", amountCents: 12_000, currency: "EUR" };
  try {
    await client.call(target.capability, input);
  } catch (e) {
    say("app", `refused without a grant: ${e.code} ${e.details?.reason ?? ""}`);
  }
  // The grant is issued by the application's authority (here AppPort's in-memory authority;
  // with AuthBoundry, a person's delegation), for this worker, this capability, on behalf of this user.
  const actor = { type: "user", id: "owner-1" };
  const grant = app.authority.issueGrant({ worker: "billing-worker", actor, capabilities: [target.capability] });
  say("app", `the application's authority issued grant ${grant.ref} for ${target.capability}`);

  // 5. Use: an explicit call from this code, through AppPort.
  const result = await client.call(target.capability, input, { invocation: { grantRef: grant.ref, actor } });
  say("appport", `invoice.create -> ${JSON.stringify(result)}`);
  say("app", `capability calls received: ${JSON.stringify(app.calls)} (all from this script; none from Search)`);
} finally {
  await http.close();
  await worker.stop();
  await rt.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
