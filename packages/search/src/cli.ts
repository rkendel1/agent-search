#!/usr/bin/env node
import { parseArgs } from "node:util";
import { AuthorityError, OPERATOR_ID, PERMISSIONS, type Permission } from "./authority.js";
import { ConfigError, ENV, baseUrl, configPath, initDataDir, loadConfig, type SearchConfig } from "./config.js";
import { startHttp } from "./http.js";
import { VERSION, createPublisher } from "./app.js";
import { printVerification, publishCommand } from "./publish-cli.js";
import { SearchRuntime, SearchWorker } from "./runtime.js";
import { mcpRegistryProvider } from "./providers.js";
import { summarizeRun, type Seed } from "@appport/search-ingest";
import { visibilityOfScope } from "@appport/search-core";

const SHUTDOWN_TIMEOUT_MS = 30_000; // above the worker's own 20 s drain
import { readState } from "@appport/search-index";

const HELP = `appport-search: run and manage a standalone AppPort Search service

Usage: appport-search <command> [options]

Setup
  help, --help              This text (works before init)
  version, --version        The installed version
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

Federation (operator; exchanges discovery with explicitly registered peers, never authority)
  federation info [--json]  This installation's network id and name: give the id to a peer's operator
  federation identity [--json]   signing identity: keys, status, custody, key history (never private keys)
  federation key rotate     planned rotation: new key linked from the current one; the old key is retired
  federation key retire --kid <kid>
  federation key compromise --kid <kid> --confirm [--reason <text>]
                            emergency: a compromised current key is replaced by an UNLINKED key;
                            every peer must approve the new fingerprint out of band
  federation key recover --confirm [--reason <text>]
                            the current private key is lost: unlinked replacement, peers re-approve
  federation key create --name <peer> [--json]
                            A key for a peer installation: search.federate only, public scope. Shown once.
  federation reset-feed     Start a new feed epoch (after a restore): peers' cursors expire and they re-read
  peer add --name <n> --url <peer-base-url> --network-id <net_...> [--credential-env <VAR>]
           [--new ignore|review|automatic] [--updates review|automatic] [--visible true|false]
           [--require-verification true|false] [--interval <minutes>] [--enable] [--json]
                            Added disabled and least permissive unless told otherwise. The key for the
                            peer is read from the environment variable named by --credential-env.
  peer add ... --fingerprint sha256:<hex>   pin the peer's signing key fingerprint, obtained out of band
                            (without it the peer stays trust-pending until approved)
  peer trust <peer-id> approve --fingerprint <fp> | reject | suspend | resume | revoke
                            | compromise --kid <kid> [--since <time>]
                            a signature proves which network signed, never that a record is true or safe
  peer policy <peer-id> --legacy refuse|quarantine|permit   unsigned (protocol v1) records; default refuse
  peer policy <peer-id> --linked-rotations true|false       accept key rotations linked by a trusted key
  peer list [--json] | peer show <peer-id> [--json]
  peer enable|disable <peer-id>
  peer policy <peer-id> [--new ...] [--updates ...] [--visible ...] [--require-verification ...]
  peer sync <peer-id> [--json]    sync now (bounded); peer syncs <peer-id> [--json]: history
  peer imports [<peer-id>] [--status applied|pending-review|ignored|rejected] [--json]
  peer review <import-id> approve|reject [--reason <text>]
  peer remove <peer-id> [--reason <text>]   keeps history and provenance; withholds its imports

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
      "network-id": { type: "string" },
      "credential-env": { type: "string" },
      fingerprint: { type: "string" },
      kid: { type: "string" },
      since: { type: "string" },
      confirm: { type: "boolean" },
      legacy: { type: "string" },
      "linked-rotations": { type: "string" },
      new: { type: "string" },
      updates: { type: "string" },
      visible: { type: "string" },
      "require-verification": { type: "string" },
      interval: { type: "string" },
      enable: { type: "boolean" },
      status: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean" },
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
  if (command === "version" || values.version) {
    out(VERSION);
    return 0;
  }
  if (values.help || !command || command === "help") {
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

  if (command === "federation" || command === "peer") return federationCommand(command, positionals.slice(1), values, config);

  if (command === "start" || command === "worker") {
    if (command === "worker" && config.storage === "memory") {
      err("refusing to start a separate worker with in-memory storage: it would see none of the server's data. Use file storage, or run the worker inside `start`.");
      return 1;
    }
    const rt = await SearchRuntime.open(config);
    // Fail closed before serving anything: a key file that belongs to another network, holds a
    // different key than the identity names, or cannot be read safely is a configuration or
    // restore error, never something to work around by making a new key.
    const signing = await rt.feed.signingState();
    rt.log("federation.signing", { state: signing.state, custody: signing.custody.kind, location: signing.custody.location });
    if (signing.state === "foreign" || signing.state === "mismatch" || signing.state === "unavailable") {
      err(`refusing to ${command}: federation signing key custody is ${signing.state}.`);
      err(signing.detail ?? "");
      await rt.close();
      return 1;
    }
    if (signing.state === "missing") err(`WARNING: ${signing.detail ?? "the signing key is missing"} Readiness reports this until it is fixed.`);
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
        // Bounded: in-flight work is durable (jobs are leased and re-run after a restart), so a
        // shutdown that cannot finish in time exits non-zero rather than hanging the supervisor.
        setTimeout(() => {
          err(`shutdown did not finish within ${SHUTDOWN_TIMEOUT_MS / 1000}s; exiting. Leased work is retried after restart.`);
          process.exit(1);
        }, SHUTDOWN_TIMEOUT_MS).unref();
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

type Values = ReturnType<typeof parse>["values"];

function policyOf(values: Values): Record<string, unknown> {
  const bool = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    if (v !== "true" && v !== "false") throw new ConfigError(`--${name} must be true or false`);
    return v === "true";
  };
  const visible = bool(values.visible, "visible");
  const req = bool(values["require-verification"], "require-verification");
  const linked = bool(values["linked-rotations"], "linked-rotations");
  return {
    ...(values.legacy ? { legacyUnsigned: values.legacy } : {}),
    ...(linked !== undefined ? { acceptLinkedRotations: linked } : {}),
    ...(values.new ? { newPublications: values.new } : {}),
    ...(values.updates ? { updates: values.updates } : {}),
    ...(visible !== undefined ? { visible } : {}),
    ...(req !== undefined ? { requireLocalVerification: req } : {}),
  };
}

type TrustView = { state: string; pinnedFingerprint?: string; keys: { kid: string; fingerprint: string; status: string; source: string }[]; candidate?: { kid: string; fingerprint: string; reason: string; linked?: boolean }; signedSince?: string };

function printPeer(p: { id: string; name: string; networkId: string; networkName?: string; baseUrl: string; enabled: boolean; removedAt?: string; credentialEnv?: string; policy: object; status: { state: string; detail?: string; lastSuccessAt?: string; lastAttemptAt?: string; consecutiveFailures: number; protocolVersion?: number }; dueAt?: string; trust?: TrustView }): void {
  const pol = p.policy as Record<string, unknown>;
  out(`${p.id}  ${p.name}  ${p.removedAt ? "removed" : p.enabled ? "enabled" : "disabled"}  ${p.status.state}${p.status.detail ? ` (${p.status.detail})` : ""}`);
  out(`  network ${p.networkId}${p.networkName ? ` "${p.networkName}"` : ""}  ${p.baseUrl}${p.credentialEnv ? `  key from environment variable ${p.credentialEnv}` : "  no key"}`);
  out(`  policy  new=${pol["newPublications"]} updates=${pol["updates"]} visible=${pol["visible"]} requireLocalVerification=${pol["requireLocalVerification"]}`);
  out(`  legacy  unsigned=${pol["legacyUnsigned"]} acceptLinkedRotations=${pol["acceptLinkedRotations"]}${p.status.protocolVersion ? `  protocol v${p.status.protocolVersion}` : ""}`);
  if (p.trust) {
    const t = p.trust;
    out(`  trust   ${t.state}${t.pinnedFingerprint ? `  pinned ${t.pinnedFingerprint}` : "  no fingerprint pinned"}${t.signedSince ? `  signed since ${t.signedSince}` : ""}`);
    for (const k of t.keys) out(`    key ${k.kid}  ${k.status}  ${k.fingerprint}  (${k.source})`);
    if (t.candidate) out(`    CANDIDATE ${t.candidate.kid}  ${t.candidate.fingerprint}  ${t.candidate.linked ? "linked from a trusted key" : "NOT linked"}: ${t.candidate.reason}\n    Confirm this fingerprint with the peer's operator out of band, then: peer trust ${p.id} approve --fingerprint ${t.candidate.fingerprint}`);
  }
  out(`  sync    last ok ${p.status.lastSuccessAt ?? "never"}, last attempt ${p.status.lastAttemptAt ?? "never"}, failures ${p.status.consecutiveFailures}${p.dueAt ? `, next ${p.dueAt}` : ""}`);
}

async function federationCommand(command: "federation" | "peer", args: string[], values: Values, config: SearchConfig): Promise<number> {
  const json = (v: unknown) => out(JSON.stringify(v, null, 2));
  return withRuntime(config, async (rt) => {
    const fed = rt.federation;
    const [sub, id, extra] = args;
    try {
      if (command === "federation") {
        if (sub === "info") {
          const i = await rt.feed.info();
          if (values.json) json(i);
          else {
            out(`network ${i.network.id}  "${i.network.name}"  (created ${i.network.createdAt})`);
            out(`protocol ${i.protocol} version ${i.version} (offers ${(i.versions ?? [i.version]).join(", ")}); ${i.publications} public publication(s) exported; feed epoch ${i.epoch}`);
            const cur = i.identity?.keys.find((k) => k.kid === i.identity!.currentKid);
            if (cur) out(`signing key ${cur.kid}  fingerprint ${cur.fingerprint}  (give the fingerprint to peers' operators over a channel you trust)`);
            if (i.signing?.state === "unavailable") out(`SIGNING UNAVAILABLE: ${i.signing.detail ?? ""}`);
            out(`A peer registers this installation with: peer add --network-id ${i.network.id} --url ${baseUrl(config)} ...`);
          }
          return 0;
        }
        if (sub === "key" && id === "create") {
          if (!values.name) throw new ConfigError("--name is required");
          const r = await rt.keys.create({ name: values.name, owner: `peer:${values.name.slice(0, 80)}`, permissions: ["search.federate"], scopes: ["public"] });
          if (values.json) json({ secret: r.secret, key: r.grant });
          else {
            out(`Created federation key "${r.grant.name}" (${r.grant.id}, prefix ${r.grant.keyPrefix}): search.federate, public scope only.`);
            out(`Secret (shown once; give it to the peer's operator over a private channel):`);
            out(r.secret);
          }
          return 0;
        }
        if (sub === "identity") {
          const st = await rt.feed.keyStatus();
          if (values.json) json(st);
          else {
            out(`network ${st.identity.networkId}  identity document seq ${st.identity.seq}, issued ${st.identity.issuedAt}`);
            out(`current key ${st.identity.currentKid}; custody ${st.custody.kind} ${st.custody.holdsCurrent ? "holds it" : "DOES NOT hold it: signing is unavailable"}`);
            for (const k of st.identity.keys) out(`  ${k.kid}  ${k.status}  ${k.fingerprint}  active ${k.activatedAt}${k.retiredAt ? `  retired ${k.retiredAt}` : ""}${k.lostAt ? `  lost ${k.lostAt}` : ""}${k.compromisedAt ? `  compromised ${k.compromisedAt}` : ""}${k.link ? `  linked from ${k.link.from}` : ""}`);
            for (const e of st.events.slice(-10)) out(`  ${e.at}  ${e.action}${e.kid ? ` ${e.kid}` : ""} by ${e.by}${e.detail ? `: ${e.detail}` : ""}`);
            out("Private keys are never shown.");
          }
          return 0;
        }
        if (sub === "key" && id && ["rotate", "retire", "compromise", "recover"].includes(id)) {
          let doc;
          if (id === "rotate") doc = await rt.feed.rotateKey(OPERATOR_ID);
          else if (id === "retire") {
            if (!values.kid) throw new ConfigError("federation key retire --kid <kid>");
            doc = await rt.feed.retireKey(values.kid, OPERATOR_ID);
          } else if (id === "compromise") {
            if (!values.kid || !values.confirm) throw new ConfigError("federation key compromise --kid <kid> --confirm [--reason <text>]: every peer must then approve the new key out of band");
            doc = await rt.feed.declareCompromise(values.kid, OPERATOR_ID, values.reason);
          } else {
            if (!values.confirm) throw new ConfigError("federation key recover --confirm [--reason <text>]: replaces a lost current key; every peer must approve the new key out of band");
            doc = await rt.feed.recoverLostKey(OPERATOR_ID, values.reason);
          }
          const cur = doc.keys.find((k) => k.kid === doc.currentKid)!;
          if (values.json) json(doc);
          else out(`identity seq ${doc.seq}: current key ${cur.kid}  fingerprint ${cur.fingerprint}${cur.link ? "  (linked from the previous key)" : "  (NOT linked: peers must approve it out of band)"}`);
          return 0;
        }
        if (sub === "reset-feed") {
          const epoch = await rt.feed.resetEpoch();
          out(`New feed epoch ${epoch}: every peer's cursor is now expired; peers re-read this installation's feed from the start (records are matched by revision, so nothing is duplicated).`);
          return 0;
        }
        err("usage: federation info | federation identity | federation key create --name <peer> | federation key rotate | federation key retire --kid <kid> | federation key compromise --kid <kid> --confirm | federation key recover --confirm | federation reset-feed");
        return 2;
      }
      switch (sub) {
        case "add": {
          if (!values.name || !values.url || !values["network-id"]) throw new ConfigError("peer add needs --name, --url and --network-id");
          let p = await fed.addPeer({ name: values.name, baseUrl: values.url, networkId: values["network-id"], ...(values["credential-env"] ? { credentialEnv: values["credential-env"] } : {}), policy: policyOf(values) as never, ...(values.interval ? { intervalMinutes: Number(values.interval) } : {}), ...(values.fingerprint ? { fingerprint: values.fingerprint } : {}) }, OPERATOR_ID);
          if (values.enable) p = await fed.setEnabled(p.id, true, OPERATOR_ID);
          if (values.json) json(p);
          else printPeer(p);
          return 0;
        }
        case "list": {
          const peers = await fed.listPeers();
          if (values.json) json(peers);
          else if (!peers.length) out("no peers");
          else peers.forEach(printPeer);
          return 0;
        }
        case "show": {
          const p = await fed.getPeer(id ?? "");
          const syncs = await fed.syncs(p.id, 10);
          if (values.json) json({ peer: p, syncs });
          else {
            printPeer(p);
            for (const h of p.history.slice(-10)) out(`  ${h.at}  ${h.action} by ${h.by}`);
          }
          return 0;
        }
        case "enable":
        case "disable": {
          printPeer(await fed.setEnabled(id ?? "", sub === "enable", OPERATOR_ID));
          return 0;
        }
        case "policy": {
          printPeer(await fed.updatePeer(id ?? "", { policy: policyOf(values) as never, ...(values.interval ? { intervalMinutes: Number(values.interval) } : {}), ...(values["credential-env"] ? { credentialEnv: values["credential-env"] } : {}) }, OPERATOR_ID));
          return 0;
        }
        case "sync": {
          const s = await fed.sync(id ?? "", "operator");
          if (values.json) json(s);
          else out(`${s.outcome}: ${s.pages} page(s); received ${s.counts.received}, applied ${s.counts.applied}, unchanged ${s.counts.unchanged}, held ${s.counts.held}, ignored ${s.counts.ignored}, rejected ${s.counts.rejected}${s.error ? `; ${s.error.state}: ${s.error.detail}` : ""}`);
          return s.outcome === "failed" ? 1 : 0;
        }
        case "syncs": {
          const list = await fed.syncs(id ?? "", 50);
          if (values.json) json(list);
          else for (const s of list) out(`${s.startedAt}  ${s.trigger}  ${s.outcome}  pages ${s.pages}  applied ${s.counts.applied} held ${s.counts.held} rejected ${s.counts.rejected}${s.error ? `  ${s.error.state}` : ""}`);
          return 0;
        }
        case "imports": {
          const list = await fed.imports({ ...(id ? { peerId: id } : {}), ...(values.status ? { status: values.status as never } : {}) });
          if (values.json) json(list);
          else for (const i of list) out(`${i.id}  ${i.status}  ${i.remotePublicationId}  ${i.lifecycle ?? ""}${i.resourceId ? `  -> ${i.resourceId}` : ""}${i.pending ? "  (waiting for review)" : ""}${i.rejection ? `  rejected [${i.rejection.code ?? "?"}]: ${i.rejection.reason}` : ""}${i.signature ? `  signed ${i.signature.kid}` : i.legacy ? `  UNSIGNED (legacy ${i.legacy.policy})` : ""}`);
          return 0;
        }
        case "review": {
          if (extra !== "approve" && extra !== "reject") throw new ConfigError("peer review <import-id> approve|reject");
          const r = await fed.review(id ?? "", extra, OPERATOR_ID, values.reason);
          out(`${r.id}: ${r.status}${r.resourceId ? ` -> ${r.resourceId}` : ""}`);
          return 0;
        }
        case "trust": {
          let p;
          switch (extra) {
            case "approve":
              if (!values.fingerprint) throw new ConfigError("peer trust <peer-id> approve --fingerprint sha256:... (confirmed with the peer's operator out of band)");
              p = await fed.approveKey(id ?? "", values.fingerprint, OPERATOR_ID);
              break;
            case "reject":
              p = await fed.rejectKey(id ?? "", OPERATOR_ID, values.reason);
              break;
            case "suspend":
              p = await fed.suspendTrust(id ?? "", OPERATOR_ID, values.reason);
              break;
            case "resume":
              p = await fed.resumeTrust(id ?? "", OPERATOR_ID);
              break;
            case "revoke":
              p = await fed.revokeTrust(id ?? "", OPERATOR_ID, values.reason);
              break;
            case "compromise":
              if (!values.kid) throw new ConfigError("peer trust <peer-id> compromise --kid <kid> [--since <iso time>]");
              p = await fed.declarePeerKeyCompromised(id ?? "", values.kid, OPERATOR_ID, values.since);
              break;
            default:
              throw new ConfigError("peer trust <peer-id> approve --fingerprint <fp> | reject | suspend | resume | revoke | compromise --kid <kid> [--since <time>]");
          }
          if (values.json) json(p);
          else printPeer(p);
          return 0;
        }
        case "remove": {
          const r = await fed.removePeer(id ?? "", OPERATOR_ID, values.reason);
          out(`${r.peer.id} removed; ${r.withheld} imported resource(s) withheld. Its history and provenance are kept.`);
          return 0;
        }
      }
      err("usage: peer add|list|show|enable|disable|policy|trust|sync|syncs|imports|review|remove (see --help)");
      return 2;
    } catch (e) {
      if ((e as { name?: string }).name === "FederationError" || e instanceof ConfigError) {
        err((e as Error).message);
        return 1;
      }
      throw e;
    }
  });
}
