import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import { DestinationPolicy, Retriever, WebNetworkAdapter, isRetryable, type ResolvedAddress, type RetrievalFailure, type RetrievalSuccess } from "../src/index.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

function listen(host: string, handler: Handler): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, host, () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

let fixture: { server: Server; port: number };
let internal: { server: Server; port: number };
let internalHits = 0;
const routes = new Map<string, Handler>();

before(async () => {
  fixture = await listen("127.0.0.1", (req, res) => {
    const handler = routes.get(new URL(req.url!, "http://x").pathname);
    if (handler) handler(req, res);
    else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    }
  });
  internal = await listen("127.0.0.2", (_req, res) => {
    internalHits++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"secret":true}');
  });
});
after(() => {
  fixture.server.close();
  internal.server.close();
});

/** Resolver mapping test hostnames; counts lookups. */
function resolver(map: Record<string, ResolvedAddress[] | (() => ResolvedAddress[])>) {
  const calls: string[] = [];
  const fn = async (host: string) => {
    calls.push(host);
    const entry = map[host];
    if (!entry) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return typeof entry === "function" ? entry() : entry;
  };
  return Object.assign(fn, { calls });
}

const v4 = (address: string): ResolvedAddress[] => [{ address, family: 4 }];

/** The fixture is allowed explicitly; everything else uses the default policy. */
function fixtureAdapter(extra: { resolver?: ReturnType<typeof resolver>; limits?: object; allowInternal?: boolean } = {}) {
  return new WebNetworkAdapter({
    policy: new DestinationPolicy({
      ports: [80, 443, fixture.port, internal.port],
      allowCidrs: ["127.0.0.1/32", ...(extra.allowInternal ? ["127.0.0.2/32"] : [])],
    }),
    resolver: extra.resolver ?? resolver({ "fixture.test": v4("127.0.0.1"), "internal.test": v4("127.0.0.2") }),
    ...(extra.limits ? { limits: extra.limits } : {}),
  });
}

const JSON_ONLY = ["application/json", "application/*+json"];
const url = (path: string, host = "fixture.test") => `http://${host}:${fixture.port}${path}`;
const fail = (r: unknown) => r as RetrievalFailure;
const ok = (r: unknown) => r as RetrievalSuccess;

routes.set("/card.json", (req, res) => {
  if (req.headers["if-none-match"] === '"v1"') {
    res.writeHead(304, { etag: '"v1"' });
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", etag: '"v1"', "last-modified": "Mon, 01 Dec 2026 00:00:00 GMT" });
  res.end('{"name":"agent"}');
});

test("retrieves an allowed document with metadata and a content hash", async () => {
  const r = ok(await fixtureAdapter().retrieve({ url: url("/card.json"), network: "web", accept: JSON_ONLY }));
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.mediaType, "application/json");
  assert.equal(r.charset, "utf-8");
  assert.equal(Buffer.from(r.body).toString(), '{"name":"agent"}');
  assert.match(r.contentHash!, /^sha256:[0-9a-f]{64}$/);
  assert.equal(r.headers.etag, '"v1"');
  assert.equal(r.remoteAddress, "127.0.0.1");
  assert.ok(r.startedAt <= r.completedAt);
});

test("conditional retrieval: 304 is reported as not modified with no body", async () => {
  const r = ok(await fixtureAdapter().retrieve({ url: url("/card.json"), network: "web", accept: JSON_ONLY, conditional: { etag: '"v1"' } }));
  assert.equal(r.ok, true);
  assert.equal(r.notModified, true);
  assert.equal(r.bytes, 0);
});

test("default policy refuses loopback, private, link-local/metadata, CGNAT and reserved addresses", async () => {
  const internalHitsBefore = internalHits;
  const adapter = new WebNetworkAdapter({
    resolver: resolver({
      "ten.test": v4("10.0.0.5"),
      "metadata.test": v4("169.254.169.254"),
      "cgnat.test": v4("100.64.1.1"),
      "v6loop.test": [{ address: "::1", family: 6 }],
      "mapped.test": [{ address: "::ffff:127.0.0.1", family: 6 }],
      "mappedhex.test": [{ address: "::ffff:7f00:2", family: 6 }],
      "ula.test": [{ address: "fd00::1", family: 6 }],
      "nat64.test": [{ address: "64:ff9b::a00:1", family: 6 }],
      "mixed.test": [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.2", family: 4 }],
    }),
  });
  const targets = [
    "http://127.0.0.1/",
    "http://127.0.0.2/",
    "http://[::1]/",
    "http://0.0.0.0/",
    "http://169.254.169.254/latest/meta-data/",
    "http://ten.test/",
    "http://metadata.test/",
    "http://cgnat.test/",
    "http://v6loop.test/",
    "http://mapped.test/",
    "http://mappedhex.test/",
    "http://ula.test/",
    "http://nat64.test/",
    "http://mixed.test/",
    "http://localhost/",
    "http://metadata.google.internal/",
    "http://printer.local/",
    "http://intranet/",
  ];
  for (const t of targets) {
    const r = fail(await adapter.retrieve({ url: t, network: "web", accept: JSON_ONLY }));
    assert.equal(r.ok, false, t);
    assert.equal(r.category, "blocked-destination", `${t}: ${r.category} ${r.message}`);
  }
  assert.equal(internalHits, internalHitsBefore);
});

test("ports, schemes, credentials and malformed URLs are refused before any network access", async () => {
  const res = resolver({});
  const adapter = new WebNetworkAdapter({ resolver: res });
  const cases: [string, string][] = [
    ["http://example.com:8080/", "blocked-port"],
    ["http://example.com:22/", "blocked-port"],
    ["file:///etc/passwd", "unsupported-scheme"],
    ["ftp://example.com/x", "unsupported-scheme"],
    ["javascript:alert(1)", "unsupported-scheme"],
    ["gopher://example.com/", "unsupported-scheme"],
    ["https://user:pw@example.com/", "invalid-url"],
    ["not a url", "invalid-url"],
    ["http://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion/", "network-mismatch"],
  ];
  for (const [u, category] of cases) {
    const r = fail(await adapter.retrieve({ url: u, network: "web", accept: JSON_ONLY }));
    assert.equal(r.category, category, u);
  }
  assert.deepEqual(res.calls, [], "no DNS lookups were made");
});

test("DNS rebinding: one lookup per hop, the socket is pinned to the checked address", async () => {
  let n = 0;
  const res = resolver({ "rebind.test": () => (n++ === 0 ? v4("127.0.0.1") : v4("127.0.0.2")) });
  routes.set("/self-redirect", (_req, res2) => {
    res2.writeHead(302, { location: "/card.json" });
    res2.end();
  });
  const before = internalHits;
  // Single hop: resolved once, connected to the checked address.
  const one = ok(await fixtureAdapter({ resolver: res }).retrieve({ url: url("/card.json", "rebind.test"), network: "web", accept: JSON_ONLY }));
  assert.equal(one.ok, true);
  assert.equal(one.remoteAddress, "127.0.0.1");
  assert.equal(res.calls.length, 1);
  // A redirect re-resolves, and the new (internal) answer is refused.
  const two = fail(await fixtureAdapter({ resolver: res }).retrieve({ url: url("/self-redirect", "rebind.test"), network: "web", accept: JSON_ONLY }));
  assert.equal(two.category, "blocked-destination");
  assert.equal(internalHits, before, "the internal service was never contacted");
});

test("redirects are revalidated: to internal addresses, to metadata, loops, and off-origin when required", async () => {
  routes.set("/to-internal", (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.2:${internal.port}/secret` });
    res.end();
  });
  routes.set("/to-metadata", (_req, res) => {
    res.writeHead(301, { location: "http://169.254.169.254/latest/meta-data/iam" });
    res.end();
  });
  routes.set("/to-internal-name", (_req, res) => {
    res.writeHead(307, { location: `http://internal.test:${internal.port}/` });
    res.end();
  });
  routes.set("/loop", (_req, res) => {
    res.writeHead(302, { location: "/loop" });
    res.end();
  });
  routes.set("/to-file", (_req, res) => {
    res.writeHead(302, { location: "file:///etc/passwd" });
    res.end();
  });
  routes.set("/to-other-origin", (_req, res) => {
    res.writeHead(302, { location: url("/card.json", "other.test") });
    res.end();
  });
  const before = internalHits;
  const adapter = fixtureAdapter({ resolver: resolver({ "fixture.test": v4("127.0.0.1"), "internal.test": v4("127.0.0.2"), "other.test": v4("127.0.0.1") }) });
  assert.equal(fail(await adapter.retrieve({ url: url("/to-internal"), network: "web", accept: JSON_ONLY })).category, "blocked-destination");
  assert.equal(fail(await adapter.retrieve({ url: url("/to-metadata"), network: "web", accept: JSON_ONLY })).category, "blocked-destination");
  assert.equal(fail(await adapter.retrieve({ url: url("/to-internal-name"), network: "web", accept: JSON_ONLY })).category, "blocked-destination");
  const loop = fail(await adapter.retrieve({ url: url("/loop"), network: "web", accept: JSON_ONLY }));
  assert.equal(loop.category, "too-many-redirects");
  assert.equal(loop.redirects.length, 3);
  assert.equal(fail(await adapter.retrieve({ url: url("/to-file"), network: "web", accept: JSON_ONLY })).category, "unsupported-scheme");
  const cross = fail(
    await adapter.retrieve({ url: url("/to-other-origin"), network: "web", accept: JSON_ONLY, limits: { sameOriginRedirects: true } }),
  );
  assert.equal(cross.category, "redirect-blocked");
  const followed = ok(await adapter.retrieve({ url: url("/to-other-origin"), network: "web", accept: JSON_ONLY }));
  assert.equal(followed.ok, true);
  assert.equal(followed.redirects.length, 1);
  assert.equal(internalHits, before);
});

test("size limits: declared length, streamed body, and decompression bombs", async () => {
  routes.set("/declared-big", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": String(10 * 1024 * 1024) });
    res.end();
  });
  routes.set("/streamed-big", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    let sent = 0;
    const pump = () => {
      while (sent < 8 * 1024 * 1024) {
        sent += chunk.length;
        if (!res.write(chunk)) return res.once("drain", pump);
      }
      res.end();
    };
    res.on("error", () => {});
    pump();
  });
  const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x20));
  routes.set("/gzip-bomb", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(bomb.length) });
    res.on("error", () => {});
    res.end(bomb);
  });
  routes.set("/gzip-ok", (_req, res) => {
    const body = gzipSync(Buffer.from('{"ok":true}'));
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(body);
  });
  routes.set("/gzip-corrupt", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
    res.end(Buffer.from("definitely not gzip"));
  });
  routes.set("/weird-encoding", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-encoding": "compress" });
    res.end("x");
  });
  const adapter = fixtureAdapter({ limits: { maxBytes: 1024 * 1024, maxWireBytes: 1024 * 1024 } });
  const req = (p: string) => adapter.retrieve({ url: url(p), network: "web", accept: JSON_ONLY });
  assert.equal(fail(await req("/declared-big")).category, "too-large");
  assert.equal(fail(await req("/streamed-big")).category, "too-large");
  assert.equal(fail(await req("/gzip-bomb")).category, "too-large");
  assert.equal(Buffer.from(ok(await req("/gzip-ok")).body).toString(), '{"ok":true}');
  assert.equal(fail(await req("/gzip-corrupt")).category, "decompression-failure");
  assert.equal(fail(await req("/weird-encoding")).category, "decompression-failure");
});

test("content types are validated before the body is read", async () => {
  routes.set("/html", (_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<script>alert(1)</script>");
  });
  routes.set("/no-type", (_req, res) => {
    res.writeHead(200);
    res.end("{}");
  });
  routes.set("/vendor-json", (_req, res) => {
    res.writeHead(200, { "content-type": "application/vnd.oai.openapi+json" });
    res.end("{}");
  });
  const adapter = fixtureAdapter();
  assert.equal(fail(await adapter.retrieve({ url: url("/html"), network: "web", accept: JSON_ONLY })).category, "unsupported-content-type");
  assert.equal(fail(await adapter.retrieve({ url: url("/no-type"), network: "web", accept: JSON_ONLY })).category, "unsupported-content-type");
  assert.equal(ok(await adapter.retrieve({ url: url("/vendor-json"), network: "web", accept: JSON_ONLY })).ok, true);
  assert.equal(ok(await adapter.retrieve({ url: url("/html"), network: "web", accept: ["text/*"] })).ok, true);
});

test("HTTP failures are categorized; retryability is explicit", async () => {
  routes.set("/gone", (_req, res) => {
    res.writeHead(410);
    res.end();
  });
  routes.set("/boom", (_req, res) => {
    res.writeHead(503);
    res.end();
  });
  routes.set("/slow-down", (_req, res) => {
    res.writeHead(429);
    res.end();
  });
  routes.set("/forbidden", (_req, res) => {
    res.writeHead(403);
    res.end();
  });
  const adapter = fixtureAdapter();
  const cat = async (p: string) => fail(await adapter.retrieve({ url: url(p), network: "web", accept: JSON_ONLY }));
  const notFound = await cat("/missing");
  assert.equal(notFound.category, "not-found");
  assert.equal(notFound.status, 404);
  assert.equal((await cat("/gone")).category, "gone");
  assert.equal((await cat("/boom")).category, "server-error");
  assert.equal((await cat("/slow-down")).category, "rate-limited");
  assert.equal((await cat("/forbidden")).category, "client-error");
  assert.equal(isRetryable("server-error"), true);
  assert.equal(isRetryable("not-found"), false);
  assert.equal(isRetryable("blocked-destination"), false);
  // Unresolvable hosts are a DNS failure, not a block.
  assert.equal(fail(await adapter.retrieve({ url: url("/x", "nowhere.test"), network: "web", accept: JSON_ONLY })).category, "dns-failure");
  // Nothing listening.
  const closed = await listen("127.0.0.1", () => {});
  const port = closed.port;
  await new Promise((r) => closed.server.close(r));
  const refused = new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [port], allowCidrs: ["127.0.0.1/32"] }), resolver: resolver({}) });
  assert.equal(fail(await refused.retrieve({ url: `http://127.0.0.1:${port}/`, network: "web", accept: JSON_ONLY })).category, "connect-failure");
});

test("timeouts and cancellation", async () => {
  routes.set("/hang", () => {
    /* never answers */
  });
  const adapter = fixtureAdapter({ limits: { totalTimeoutMs: 300 } });
  const t0 = Date.now();
  const r = fail(await adapter.retrieve({ url: url("/hang"), network: "web", accept: JSON_ONLY }));
  assert.equal(r.category, "timeout");
  assert.ok(Date.now() - t0 < 2_000);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 50);
  const c = fail(await fixtureAdapter().retrieve({ url: url("/hang"), network: "web", accept: JSON_ONLY, signal: ac.signal }));
  assert.equal(c.category, "aborted");
});

test("a request may tighten limits but never loosen them", async () => {
  routes.set("/medium", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(Buffer.alloc(4096, 0x20));
  });
  const adapter = fixtureAdapter({ limits: { maxBytes: 1000, maxWireBytes: 1000 } });
  const r = fail(await adapter.retrieve({ url: url("/medium"), network: "web", accept: JSON_ONLY, limits: { maxBytes: 10_000_000, maxWireBytes: 10_000_000 } }));
  assert.equal(r.category, "too-large");
});

test("network boundary: requests are routed by network; no adapter means an explicit failure", async () => {
  const retriever = new Retriever([fixtureAdapter()]);
  const tor = fail(await retriever.retrieve({ url: "http://abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion/", network: "tor", accept: JSON_ONLY }));
  assert.equal(tor.category, "network-unavailable");
  assert.equal(fail(await fixtureAdapter().retrieve({ url: url("/card.json"), network: "private", accept: JSON_ONLY })).category, "network-mismatch");
  assert.equal(ok(await retriever.retrieve({ url: url("/card.json"), network: "web", accept: JSON_ONLY })).ok, true);
});

test("default policy allows ordinary public unicast addresses (v4 and v6)", () => {
  const policy = new DestinationPolicy();
  for (const a of ["34.61.200.254", "8.8.8.8", "93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "::ffff:8.8.8.8"]) {
    assert.equal(policy.isAllowedAddress(a), true, a);
  }
  for (const a of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "224.0.0.1", "255.255.255.255"]) {
    assert.equal(policy.isAllowedAddress(a), false, a);
  }
});
