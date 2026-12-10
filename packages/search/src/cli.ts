#!/usr/bin/env node
import { parseArgs } from "node:util";
import { AuthorityError, OPERATOR_ID, PERMISSIONS, type Permission } from "./authority.js";
import { ConfigError, ENV, baseUrl, configPath, initDataDir, loadConfig, type SearchConfig } from "./config.js";
import { startHttp } from "./http.js";
import { createPublisher } from "./app.js";
import { printVerification, publishCommand } from "./publish-cli.js";
import { SearchRuntime, SearchWorker } from "./runtime.js";
import { mcpRegistryProvider } from "./providers.js";
import { summarizeRun, type Seed } from "@appport/search-ingest";
import { visibilityOfScope } from "@appport/search-core";
import { readState } from "@appport/search-index";

const HELP = `appport-search: run and manage a standalone AppPort Search service

Usage: appport-search <command> [options]

Setup
  init                      Create the data directory, config and verifier key; build the empty index;
                            create a server key and a browser key for the built-in UI.
      --port <n>            Port to record in config.json (default 8787)
      --host <addr>         Interface to listen on (default 127.0.0.1)
      --browser             Enable the browser runtime (search.browse)
      --no-key              Do not create keys

Keys (the secret is printed once and never stored)
  key create --name <name> [--owner <who>] [--permissions <p,...>] [--scope <s>]... [--origin <o>]... [--rpm <n>] [--json]
                            permissions: ${PERMISSIONS.join(", ")} (default search.read)
                            --origin makes a browser key (search.read, and search.web if granted)
  key list [--json]
  key revoke <id>
  key rotate <id> [--json]

Publishers (operator, on this data directory)
  publisher create --name <name> [--kind individual|organization] [--org <id>] [--scope public|org:<id>] [--contact <c>] [--json]
                            a publisher identity and its key (search.read + search.publish), secret shown once
  publisher list [--json]   publishers and their publications
  publication suspend|unsuspend|revoke-ownership <publication-id> --reason <text>

Publish (as a publisher, against a running service: ${ENV.apiKey} = a publisher key)
  publish <url> [--protocol appport|a2a|mcp|openapi|web] [--document <file>] [--tools <file>]
                [--scope <s>] [--method http|dns] [--wait <seconds>] [--url <base>]
                            draft -> preview -> ownership challenge -> verify -> publish. Idempotent:
                            run it again after placing the challenge file or DNS record.
  publish status [<publication-id>] [--json]
  publish update <publication-id> --document <file> | --tools <file>
  publish refresh|retire|reactivate|history <publication-id> [--reason <text>]
  publish keys | publish keys rotate|revoke <key-id>
  publish verify <publication-id|resource-id> [--reason <text>]    ask Search to check it now
  publish verification <id> [history|changes|availability|relationships] [--json]

Run
  start [--no-worker] [--port <n>] [--host <addr>]   HTTP API (+ worker unless --no-worker)
  worker                    Worker only: discovery jobs, index projection, rebuilds

Operate (as the operator; no key needed)
  ingest <origin-url>... [--registry <name>] [--scope <s>] [--wait <seconds>]
  rebuild                   Rebuild the index from the ledger
  verify <resource-id> [status|history|changes|availability|relationships|request] [--json]
                            Independent verification: read results, or queue a check now (request)
  status [--json]
  snippet                   Print the UI embed snippet

Capabilities and AppPort (with a key; Search finds and describes, it never invokes or authorizes)
  Find:     POST /v1/discover {"intent":"Create and send an invoice","types":["capability"]}
            each result says why it matched (name, description, schema, related) and what was checked
  Inspect:  GET  /v1/capabilities/<id>   contract, stated requirements, evidence, history, next steps
  Use:      in your code, with AppPort: @appport/client discovers the application, the application's
            authority grants, your code calls. A Search key is not a credential for any application.
  Develop:  ${ENV.devLoopbackPorts}=<port,...> lets Search read AppPort apps on this machine: it adds
            those ports and makes loopback (127.0.0.1, ::1) reachable on them and on 80/443.
            Local development only; never set it on a shared or production server.
  Guide:    docs/guides/appport-adoption.md; runnable: node examples/appport-adoption/walkthrough.mjs

Global
  --data-dir <dir>          Data directory (default ./.appport-search, or ${ENV.dataDir})
  -h, --help

Environment: ${Object.values(ENV).join(", ")}`;

const out = (s = "") => process.stdout.write(s + "\n");
const err = (s: string) => process.stderr.write(s + "\n");

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      "data-dir": { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      browser: { type: "boolean" },
      "no-key": { type: "boolean" },
      "no-worker": { type: "boolean" },
      name: { type: "string" },
      owner: { type: "string" },
      permissions: { type: "string" },
      scope: { type: "string", multiple: true },
      origin: { type: "string", multiple: true },
      rpm: { type: "string" },
      registry: { type: "string" },
      wait: { type: "string" },
      kind: { type: "string" },
      org: { type: "string" },
      contact: { type: "string" },
      reason: { type: "string" },
      protocol: { type: "string" },
      document: { type: "string" },
      tools: { type: "string" },
      method: { type: "string" },
      url: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}

function curlExample(base: string): string {
  return `curl -s -X POST ${base}/v1/search -H "Authorization: Bearer $${ENV.apiKey}" -H "content-type: application/json" -d '{"q":"weather"}'`;
}

function uiSnippet(base: string, key = "<a browser key for this page's origin>"): string {
  return [`<div id="search"></div>`, `<script src="${base}/ui/appport-search.js"></script>`, `<script>AppPortSearch.mount("#search", { baseUrl: "${base}", apiKey: "${key}" });</script>`].join("\n");
}

function printServerKey(config: SearchConfig, secret: string, grant: { id: string; name: string; keyPrefix: string; owner: string; permissions: string[]; scopes: string[]; origins: string[] }): void {
  const base = baseUrl(config);
  out(`Created key "${grant.name}" for ${grant.owner}`);
  out(`  id ${grant.id}  prefix ${grant.keyPrefix}`);
  out(`  permissions ${grant.permissions.join(", ")}  scopes ${grant.scopes.join(", ")}  origins ${grant.origins.length ? grant.origins.join(", ") : "none (server-side use only)"}`);
  out();
  out("The secret is shown once; Search stores only its hash. Add this line to your .env file:");
  out();
  out(`${ENV.apiKey}=${secret}`);
  out();
  out("Keep .env out of version control (add it to .gitignore). Load it into your shell with:  set -a; . ./.env; set +a");
  out();
  out(`Base URL: ${base}`);
  out("Try it once the service is running (appport-search start):");
  out(`  ${curlExample(base)}`);
}

async function withRuntime<T>(config: SearchConfig, fn: (rt: SearchRuntime) => Promise<T>): Promise<T> {
  const rt = await SearchRuntime.open(config, { log: () => {} });
  try {
    return await fn(rt);
  } finally {
    await rt.close();
  }
}

function keyInput(values: ReturnType<typeof parse>["values"]) {
  const permissions = (values.permissions ?? "search.read").split(",").map((p) => p.trim()).filter(Boolean) as Permission[];
  return {
    name: values.name ?? "",
    owner: values.owner ?? process.env["USER"] ?? "operator",
    permissions,
    ...(values.scope ? { scopes: values.scope } : {}),
    ...(values.origin ? { origins: values.origin } : {}),
    ...(values.rpm ? { requestsPerMinute: Number(values.rpm) } : {}),
  };
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv);
  const [command, sub, arg] = positionals;
  if (values.help || !command) {
    out(HELP);
    return command || values.help ? 0 : 1;
  }
  const dataDir = values["data-dir"];

  if (command === "init") {
    const dir = loadConfig(process.env, dataDir ? { dataDir } : {}).dataDir;
    const { created } = initDataDir(dir, {
      ...(values.port ? { port: Number(values.port) } : {}),
      ...(values.host ? { host: values.host } : {}),
      ...(values.browser ? { browser: { enabled: true } } : {}),
    });
    const config = loadConfig(process.env, { dataDir: dir });
    out(created.length ? `Initialized ${dir}` : `${dir} already initialized; nothing overwritten`);
    for (const c of created) out(`  created ${c}`);
    await withRuntime(config, async (rt) => {
      const state = await readState(rt.db as never);
      if (!state || state.activeGen === 0) {
        const s = await rt.projector.rebuild();
        out(`  index built (generation ${s.gen}, ${s.indexed} documents)`);
      }
      await rt.projector.release();
      if (values["no-key"]) return;
      const existing = await rt.keys.list();
      if (existing.some((k) => k.status === "active")) {
        out(`  ${existing.filter((k) => k.status === "active").length} active key(s) exist; not creating more (appport-search key create)`);
        return;
      }
      const server = await rt.keys.create({ name: "server", owner: "operator", permissions: ["search.read", "search.web", "search.ingest", "search.browse", "search.admin"] });
      const uiOrigin = new URL(baseUrl(config)).origin;
      const ui = await rt.keys.create({ name: "ui", owner: "operator", permissions: ["search.read"], origins: [uiOrigin] });
      out();
      printServerKey(config, server.secret, server.grant);
      out();
      out(`Browser key for the built-in UI at ${baseUrl(config)}/ui (search.read, origin ${uiOrigin} only; paste it into the page):`);
      out(`  ${ui.secret}`);
      out();
      out("Embed search in your own page (create a browser key for that page's origin):");
      out(uiSnippet(baseUrl(config)).replace(/^/gm, "  "));
      out();
      out("Find capabilities by what they do, then use them through AppPort (see appport-search --help):");
      out(`  curl -s ${baseUrl(config)}/v1/discover -H "authorization: Bearer $${ENV.apiKey}" -H 'content-type: application/json' -d '{"intent":"Create and send an invoice","types":["capability"]}'`);
      out();
      out(`Next: appport-search start${dataDir ? ` --data-dir ${dataDir}` : ""}`);
    });
    return 0;
  }

  if (command === "publish") return publishCommand(positionals.slice(1), values, { out, err, dataDir });

  const config = loadConfig(process.env, dataDir ? { dataDir } : {});
  if (!config.verifierKey) {
    err(`${config.dataDir} is not initialized (no ${configPath(config.dataDir)} / secrets). Run: appport-search init${dataDir ? ` --data-dir ${dataDir}` : ""}`);
    return 2;
  }
  if (values.port) config.port = Number(values.port);
  if (values.host) config.host = values.host;

  if (command === "key") {
    return withRuntime(config, async (rt) => {
      if (sub === "create") {
        const { secret, grant } = await rt.keys.create(keyInput(values));
        if (values.json) out(JSON.stringify({ id: grant.id, secret, env: `${ENV.apiKey}=${secret}`, grant }));
        else if (grant.origins.length) {
          out(`Created browser key "${grant.name}" (id ${grant.id}) for ${grant.origins.join(", ")}: ${grant.permissions.join(", ")}.`);
          out("It will be visible in your page's source. The secret is shown once:");
          out();
          out(secret);
          out();
          out(uiSnippet(baseUrl(config), secret));
        } else printServerKey(config, secret, grant);
        return 0;
      }
      if (sub === "list") {
        const keys = await rt.keys.list();
        if (values.json) out(JSON.stringify(keys));
        else if (!keys.length) out("No keys. Create one: appport-search key create --name <name>");
        else for (const k of keys) out(`${k.id}  ${k.keyPrefix}  ${k.status.padEnd(7)}  ${k.name}  owner=${k.owner}  ${k.permissions.join(",")}  scopes=${k.scopes.join(",")}${k.origins.length ? `  origins=${k.origins.join(",")}` : ""}${k.lastUsedAt ? `  last used ${k.lastUsedAt}` : ""}`);
        return 0;
      }
      if (sub === "revoke" && arg) {
        const k = await rt.keys.revoke(arg);
        out(`Revoked ${k.id} (${k.name}). It is refused from now on.`);
        return 0;
      }
      if (sub === "rotate" && arg) {
        const r = await rt.keys.rotate(arg);
        if (values.json) out(JSON.stringify({ id: r.grant.id, secret: r.secret, env: `${ENV.apiKey}=${r.secret}`, replaced: r.replaced }));
        else {
          out(`Replaced ${r.replaced}; the old secret no longer works. New key ${r.grant.id}, same grant.`);
          out();
          out(`${ENV.apiKey}=${r.secret}`);
        }
        return 0;
      }
      err("usage: appport-search key create|list|revoke <id>|rotate <id>");
      return 1;
    });
  }

  if (command === "publisher") {
    return withRuntime(config, async (rt) => {
      if (sub === "create") {
        if (!values.name) {
          err("usage: appport-search publisher create --name <name> [--kind individual|organization] [--org <id>] [--scope public|org:<id>]");
          return 1;
        }
        const kind = (values.kind ?? (values.org ? "organization" : "individual")) as "individual" | "organization";
        const r = await createPublisher(rt, { name: values.name, kind, ...(values.org ? { organizationId: values.org } : {}), ...(values.scope?.[0] ? { visibility: values.scope[0] } : {}), ...(values.contact ? { contact: values.contact } : {}) });
        if (values.json) out(JSON.stringify({ publisher: r.publisher, scopes: r.scopes, keyId: r.key.id, secret: r.secret, env: `${ENV.apiKey}=${r.secret}` }));
        else {
          out(`Created ${kind} publisher "${r.publisher.name}" (${r.publisher.id}); it may publish into: ${r.scopes.join(", ")}`);
          out(`Its key ${r.key.id} (search.read, search.publish) acts only for this publisher. The secret is shown once:`);
          out();
          out(`${ENV.apiKey}=${r.secret}`);
          out();
          out(`Give it to the publisher. They publish with: appport-search publish <url> --url ${baseUrl(config)}`);
          out("A key is not proof of ownership: every publication still proves control of its origin (HTTPS file or DNS TXT record).");
        }
        return 0;
      }
      if (sub === "list") {
        const page = await rt.db.query({ collection: "publishers", limit: 500 } as never);
        const publishers = (page.records as unknown as { id: string; name: string; kind?: string; organizationId?: string; status: string; createdAt: string }[]).map(({ id, name, kind, organizationId, status, createdAt }) => ({ id, name, kind: kind ?? "individual", ...(organizationId ? { organizationId } : {}), status, createdAt }));
        const pubs = await rt.publications.listAll();
        if (values.json) out(JSON.stringify({ publishers, publications: pubs }));
        else if (!publishers.length) out("No publishers. Create one: appport-search publisher create --name <name>");
        else
          for (const p of publishers) {
            out(`${p.id}  ${p.kind.padEnd(12)}  ${p.status}  ${p.name}${p.organizationId ? `  org=${p.organizationId}` : ""}`);
            for (const x of pubs.filter((x) => x.publisherId === p.id)) out(`    ${x.id}  ${x.state.padEnd(20)} ${x.protocol.padEnd(7)} ${x.canonicalUrl}  ownership=${x.ownership.status}`);
          }
        return 0;
      }
      err("usage: appport-search publisher create|list");
      return 1;
    });
  }

  if (command === "publication") {
    if (!arg || !values.reason || !["suspend", "unsuspend", "revoke-ownership"].includes(sub ?? "")) {
      err("usage: appport-search publication suspend|unsuspend|revoke-ownership <publication-id> --reason <text>");
      return 1;
    }
    return withRuntime(config, async (rt) => {
      const actor = { kind: "operator" as const, id: OPERATOR_ID };
      const v = sub === "suspend" ? await rt.publications.suspend(actor, arg, values.reason!) : sub === "unsuspend" ? await rt.publications.unsuspend(actor, arg, values.reason!) : await rt.publications.revokeOwnership(actor, arg, values.reason!);
      out(values.json ? JSON.stringify(v) : `${v.id}: ${v.state}, ownership ${v.ownership.status}`);
      return 0;
    });
  }

  if (command === "verify") {
    if (!sub) {
      err("usage: appport-search verify <resource-id> [status|history|changes|availability|relationships|request] [--json]");
      return 1;
    }
    const action = arg ?? "status";
    if (!["status", "history", "changes", "availability", "relationships", "request"].includes(action)) {
      err(`unknown verify action "${action}"`);
      return 1;
    }
    return withRuntime(config, async (rt) => {
      // The operator reads in the resource's own scope.
      const scope = await rt.ledger.scopeOf(sub);
      if (!scope) {
        err(`resource ${sub} not found`);
        return 1;
      }
      const viewer = { scopes: [visibilityOfScope(scope)] };
      const v = rt.verification;
      const r =
        action === "request"
          ? await v.request(sub, viewer, { requestedBy: OPERATOR_ID, ...(values.reason ? { reason: values.reason } : {}) })
          : action === "history"
            ? await v.history(sub, viewer)
            : action === "changes"
              ? await v.changes(sub, viewer)
              : action === "availability"
                ? await v.availability(sub, viewer)
                : action === "relationships"
                  ? await v.relationships(sub, viewer)
                  : await v.status(sub, viewer);
      if (values.json || action !== "status") out(JSON.stringify(r, null, values.json ? 0 : 2));
      else printVerification({ out, err }, r as never);
      return 0;
    });
  }

  if (command === "start" || command === "worker") {
    const rt = await SearchRuntime.open(config);
    const worker = command === "worker" || !values["no-worker"] ? new SearchWorker(rt) : null;
    const http = command === "start" ? await startHttp(rt) : null;
    worker?.start();
    if (http) {
      out(`AppPort Search listening on ${http.url}`);
      out(`  REST ${http.url}/v1   AppPort ${http.url}/.well-known/appport   UI ${http.url}/ui   health ${http.url}/healthz`);
      out(worker ? "  worker: running in this process" : "  worker: not running here (start one with: appport-search worker)");
    } else out("AppPort Search worker running");
    if (config.storage === "memory") err("WARNING: in-memory storage. Everything is lost when this process exits.");
    await new Promise<void>((resolve) => {
      let stopping = false;
      const stop = (signal: string) => {
        if (stopping) return;
        stopping = true;
        rt.log("shutdown", { signal });
        void (async () => {
          await http?.close().catch(() => {});
          await worker?.stop().catch(() => {});
          await rt.close();
          resolve();
        })();
      };
      process.once("SIGINT", () => stop("SIGINT"));
      process.once("SIGTERM", () => stop("SIGTERM"));
    });
    return 0;
  }

  if (command === "ingest") {
    const seeds: Seed[] = positionals.slice(1).map((url) => ({ kind: "origin", url }) as Seed);
    if (values.registry) seeds.push(...mcpRegistryProvider().seeds(values.registry));
    if (!seeds.length) {
      err("usage: appport-search ingest <origin-url>... [--registry <name>] [--scope public|org:<id>] [--wait <seconds>]");
      return 1;
    }
    return withRuntime(config, async (rt) => {
      const run = await rt.discovery.startRun({ seeds, visibility: visibilityOfScope(values.scope?.[0] ?? "public") });
      out(`Started discovery run ${run.id} (${(await rt.discovery.tasks(run.id)).length} tasks)`);
      const wait = Number(values.wait ?? 0);
      if (wait > 0) {
        // A worker in this process, for the wait only: it executes this run's jobs and projects the index.
        const worker = new SearchWorker(rt, { pollMs: 200 });
        worker.start();
        const deadline = Date.now() + wait * 1000;
        while (Date.now() < deadline && !(await rt.discovery.completeIfSettled(run.id))) await new Promise((r) => setTimeout(r, 200));
        await worker.stop();
        await rt.projector.tick().catch(() => {});
        const tasks = await rt.discovery.tasks(run.id);
        out(`Run ${run.id}: ${JSON.stringify(summarizeRun(tasks))}`);
        for (const t of tasks.filter((t) => t.outcome?.error)) out(`  ${t.status.padEnd(11)} ${t.url}  ${t.outcome!.error!.category}: ${t.outcome!.error!.message}`);
      } else out("A running worker (appport-search start, or appport-search worker) will execute it.");
      return 0;
    });
  }

  if (command === "rebuild") {
    return withRuntime(config, async (rt) => {
      if (!(await rt.projector.acquire())) {
        await rt.requestRebuild();
        out("A worker holds the index writer; rebuild requested. The worker will run it.");
        return 0;
      }
      const s = await rt.projector.rebuild();
      out(`Rebuilt index: generation ${s.gen}, ${s.resources} resources, ${s.indexed} documents.`);
      return 0;
    });
  }

  if (command === "status") {
    return withRuntime(config, async (rt) => {
      const [index, worker, keys] = await Promise.all([rt.api.status(), rt.workerStatus(), rt.keys.list()]);
      const runs = await rt.discovery.runningRuns(100);
      const s = { dataDir: config.dataDir, storage: config.storage, baseUrl: baseUrl(config), index: index.state, worker, keys: { active: keys.filter((k) => k.status === "active").length, total: keys.length }, runningRuns: runs.length, browser: config.browser, web: rt.webStatus };
      if (values.json) out(JSON.stringify(s));
      else {
        out(`data ${s.dataDir} (${s.storage})   base URL ${s.baseUrl}`);
        out(`index generation ${index.state?.activeGen ?? 0}${index.state?.rebuild ? `, last rebuild ${index.state.rebuild.state} at ${index.state.rebuild.completedAt ?? index.state.rebuild.startedAt}` : ""}${index.state?.lastError ? `, last error: ${index.state.lastError.message}` : ""}`);
        out(`workers ${worker.workers.filter((w) => !w.stale).length} live   running runs ${runs.length}   keys ${s.keys.active} active / ${s.keys.total}`);
        out(`browser ${config.browser.enabled ? `enabled (interaction ${config.browser.interaction ? "on" : "off"})` : "disabled"}`);
        out(`web search ${rt.webStatus.enabled ? `enabled via ${rt.webStatus.provider} (results transient; terms ${rt.webStatus.terms?.version})` : `disabled: ${rt.webStatus.reason}`}`);
      }
      return 0;
    });
  }

  if (command === "snippet") {
    out(uiSnippet(baseUrl(config)));
    return 0;
  }

  err(`unknown command "${command}"\n`);
  out(HELP);
  return 1;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${(await import("node:fs")).realpathSync(process.argv[1])}`).href;
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      if (e instanceof ConfigError || e instanceof AuthorityError || (e as Error).name === "PublishingError" || (e as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
        err(`error: ${(e as Error).message}`);
        process.exit(1);
      }
      err(`error: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
