import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as core from "@appport/core";
import * as server from "@appport/server";
import * as serverNode from "@appport/server/node";
import * as client from "@appport/client";
import * as transportHttp from "@appport/transport-http";
import { SearchClient, SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";

/**
 * Search consumes AuthBoundry's AppPort integration; it carries no authorization of its own.
 *
 * Opt-in, because it needs an AuthBoundry checkout with a built server:
 *   AUTHBOUNDRY_CHECKOUT=/path/to/authboundry   (cargo build --release -p appport-auth-mesh-cli --bin authboundry)
 *   AUTHBOUNDRY_CLI_PATH=...                    (optional; default <checkout>/target/release/authboundry)
 *
 * 1. AuthBoundry's own conformance suite (conformance/appport-delegation) runs against the AppPort
 *    packages *Search* installed: the real local AuthBoundry server, a real AppPort application,
 *    AppPort's client and HTTP transport. Nothing is mocked.
 * 2. Search discovers that AuthBoundry-protected application: it finds the capabilities from the
 *    public manifest, executes nothing, and its own API key is not a credential there.
 */
const checkout = process.env.AUTHBOUNDRY_CHECKOUT;
const executable = process.env.AUTHBOUNDRY_CLI_PATH ?? (checkout ? join(checkout, "target", "release", "authboundry") : "");
const skip = !checkout
  ? "AUTHBOUNDRY_CHECKOUT is not set: the AuthBoundry conformance tests need an AuthBoundry checkout with a built server"
  : !existsSync(join(checkout, "conformance", "appport-delegation", "suite.mjs"))
    ? `${checkout} has no conformance/appport-delegation suite (an AuthBoundry without the delegation correction)`
    : !existsSync(executable)
      ? `no AuthBoundry server at ${executable}: build it or set AUTHBOUNDRY_CLI_PATH`
      : false;

type Suite = {
  appportDelegationConformance(o: { test: typeof test; modules: Record<string, unknown>; executable?: string; label?: string }): void;
  startAppPortDelegationFixture(o: { modules: Record<string, unknown>; executable?: string }): Promise<Fixture>;
};
type Fixture = {
  origin: string;
  executions: unknown[];
  authority: { ensurePrincipal(id: string): Promise<void>; grant(g: { delegator: string; capabilities: string[] }): Promise<{ id: string }> };
  connect(token?: string): Promise<{ call(name: string, input: unknown, o?: unknown): Promise<unknown> }>;
  close(): Promise<void>;
};

const load = async (): Promise<{ suite: Suite; modules: Record<string, unknown> }> => {
  const at = (path: string) => import(pathToFileURL(join(checkout!, path)).href);
  process.env.AUTHBOUNDRY_CLI_PATH = executable;
  const [suite, local, authboundryServer, authboundryAppPort] = await Promise.all([
    at("conformance/appport-delegation/suite.mjs"),
    at("packages/local/index.js"),
    at("dist/server.js"),
    at("dist/appport.js"),
  ]);
  return { suite: suite as Suite, modules: { core, server, serverNode, client, transportHttp, local, authboundryServer, authboundryAppPort } };
};

if (skip) {
  test("AuthBoundry conformance (skipped)", { skip }, () => {});
} else {
  const { suite, modules } = await load();

  // 1. AuthBoundry's acceptance table, on Search's AppPort versions.
  suite.appportDelegationConformance({ test, modules, executable, label: "Search's AppPort packages" });

  // 2. Search's own side: discovery only.
  let fixture: Fixture;
  let dir = "";
  let rt: SearchRuntime;
  let http: HttpServer;
  let worker: SearchWorker;
  let admin: SearchClient;
  let adminSecret = "";

  before(async () => {
    fixture = await suite.startAppPortDelegationFixture({ modules, executable });
    const port = Number(new URL(fixture.origin).port);
    dir = mkdtempSync(join(tmpdir(), "appport-search-authboundry-"));
    initDataDir(dir);
    const config = loadConfig({ APPPORT_SEARCH_DEV_LOOPBACK_PORTS: String(port) }, { dataDir: dir });
    config.log = "silent";
    rt = await SearchRuntime.open(config, { log: () => {} });
    http = await startHttp(rt, { port: 0 });
    worker = new SearchWorker(rt, { pollMs: 100 });
    worker.start();
    await rt.projector.rebuild();
    adminSecret = (await rt.keys.create({ name: "admin", owner: "ops", permissions: ["search.read", "search.ingest", "search.browse", "search.admin"] })).secret;
    admin = new SearchClient({ baseUrl: http.url, apiKey: adminSecret });
  });

  after(async () => {
    await http?.close().catch(() => {});
    await worker?.stop().catch(() => {});
    await rt?.close().catch(() => {});
    await fixture?.close().catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("Search discovers an AuthBoundry-protected AppPort application without invoking or authorizing anything", async () => {
    // People have granted the application's agent authority; none of it is Search's.
    await fixture.authority.ensurePrincipal("user:ada");
    await fixture.authority.grant({ delegator: "user:ada", capabilities: ["invoice.create"] });

    const { run } = await admin.ingest({ seeds: [{ kind: "origin", url: fixture.origin }] });
    const deadline = Date.now() + 30_000;
    let status = run.status;
    while (status !== "completed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      status = (await admin.ingestion(run.id)).run.status;
    }
    assert.equal(status, "completed");

    const out = await admin.discover({ intent: "create an invoice and send it", types: ["capability"], limit: 10 });
    const names = out.results.map((r) => r.capability?.name ?? r.title);
    assert.ok(names.includes("invoice.create"), JSON.stringify(names));
    // Discovery is not invocation: no handler ran.
    assert.deepEqual(fixture.executions, []);

    // A Search API key is not a credential at the application, even with someone's grant on file.
    const withSearchKey = await fixture.connect(adminSecret);
    await assert.rejects(
      withSearchKey.call("invoice.create", { amountCents: 100 }, { invocation: { actor: { type: "user", id: "user:ada" } } }),
      (e: { code?: string }) => e?.code === "UNAUTHORIZED" || e?.code === "FORBIDDEN",
    );
    assert.deepEqual(fixture.executions, []);
  });
}
