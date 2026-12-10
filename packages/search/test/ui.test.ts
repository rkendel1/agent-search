import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { visibilityOfScope } from "@appport/search-core";
import { DestinationPolicy, Retriever, WebNetworkAdapter, type ResolvedAddress } from "@appport/search-retrieval";
import { BRAVE_DESCRIPTOR, type WebSearchProvider } from "@appport/search-web";
import { SearchRuntime, SearchWorker, initDataDir, loadConfig, startHttp, type HttpServer } from "../src/index.js";

/** A contract-level stand-in provider (no network): two synthetic results. */
const webProvider: WebSearchProvider = {
  descriptor: { ...BRAVE_DESCRIPTOR, id: "fixture", name: "Fixture provider" },
  search: async (q) => ({
    results: [1, 2].map((i) => ({ url: `https://web${i}.example/forecast`, providerUrl: `https://web${i}.example/forecast`, domain: `web${i}.example`, rank: i, title: `Web forecast ${i} <b>x</b>`, snippet: `About ${q.q}`, original: {} })),
    retrievedAt: new Date().toISOString(),
    moreAvailable: false,
    warnings: [],
    usage: { requests: 1 },
  }),
};

/**
 * Acceptance 11: the drop-in UI works in a real browser, mounted on a different origin
 * with an origin-scoped key, and the built-in /ui page works with a pasted key.
 */

let fixture: Server;
let site: Server;
let P = 0;
let siteOrigin = "";
let dir = "";
let rt: SearchRuntime;
let http: HttpServer;
let worker: SearchWorker;
let browser: Browser;
let siteKey = "";
let uiKey = "";
let otherOriginKey = "";
let capKey = "";
interface ExampleApp { origin: string; port: number; close(): Promise<void> }
let invoicing: ExampleApp;

const card = (name: string, description: string, host: string) => ({
  name,
  description,
  version: "1.0.0",
  supportedInterfaces: [{ url: `http://${host}:${P}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {},
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "main", name: `${name} skill`, description, tags: ["demo"] }],
});

function route(req: IncomingMessage, res: ServerResponse): void {
  const host = (req.headers.host ?? "").split(":")[0];
  const json = (b: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(b));
  };
  if (req.url === "/.well-known/agent-card.json" && host === "alpha.test") return json(card("Alpha Forecast Agent", "Marine forecast for harbours.", host));
  if (req.url === "/.well-known/agent-card.json" && host === "beta.test") return json(card("Beta Forecast Agent", "Pollen forecast for cities.", host));
  res.writeHead(404);
  res.end();
}

/** A third-party page: it only loads the script from Search and mounts it. */
function sitePage(req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><head><title>Site</title></head><body><div id="search"></div><script src="${http.url}/ui/appport-search.js"></script></body></html>`);
}

before(async () => {
  fixture = createServer(route);
  await new Promise<void>((r) => fixture.listen(0, "127.0.0.1", r));
  P = (fixture.address() as AddressInfo).port;
  site = createServer(sitePage);
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  siteOrigin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

  // The real example AppPort application, for the capability mode.
  const example = new URL("../../../../examples/appport-adoption/invoicing-app.mjs", import.meta.url).href;
  invoicing = await ((await import(example)) as { startInvoicingApp: () => Promise<ExampleApp> }).startInvoicingApp();
  dir = mkdtempSync(join(tmpdir(), "appport-search-ui-"));
  initDataDir(dir);
  const config = loadConfig({}, { dataDir: dir });
  config.log = "silent";
  config.web.ratePerSecond = 1000;
  const resolve = async (host: string): Promise<ResolvedAddress[]> => {
    if (host.endsWith(".test") || host === "127.0.0.1") return [{ address: "127.0.0.1", family: 4 }];
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  const retriever = new Retriever([new WebNetworkAdapter({ policy: new DestinationPolicy({ ports: [P, invoicing.port], allowCidrs: ["127.0.0.1/32"] }), resolver: resolve })]);
  rt = await SearchRuntime.open(config, { retriever, log: () => {}, webProvider });
  http = await startHttp(rt, { port: 0 });
  worker = new SearchWorker(rt, { pollMs: 100 });
  worker.start();
  await rt.projector.rebuild();

  const run = await rt.discovery.startRun({ seeds: [{ kind: "origin", url: `http://alpha.test:${P}` }, { kind: "origin", url: `http://beta.test:${P}` }, { kind: "origin", url: invoicing.origin }], visibility: visibilityOfScope("public") });
  const deadline = Date.now() + 20_000;
  while ((await rt.api.query(["public"], { q: "forecast" })).total < 2 || (await rt.api.query(["public"], { q: "invoice", types: ["capability"] })).total < 2) {
    if (Date.now() > deadline) throw new Error(`run ${run.id} did not index both agents`);
    await new Promise((r) => setTimeout(r, 100));
  }

  siteKey = (await rt.keys.create({ name: "site", owner: "site", permissions: ["search.read", "search.web"], origins: [siteOrigin] })).secret;
  uiKey = (await rt.keys.create({ name: "ui", owner: "ops", permissions: ["search.read"], origins: [http.url] })).secret;
  capKey = (await rt.keys.create({ name: "cap", owner: "site", permissions: ["search.read"], origins: [siteOrigin] })).secret;
  otherOriginKey = (await rt.keys.create({ name: "elsewhere", owner: "x", permissions: ["search.read"], origins: ["https://elsewhere.example"] })).secret;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await http?.close();
  await worker?.stop();
  await rt?.close();
  await new Promise<void>((r) => site.close(() => r()));
  await new Promise<void>((r) => fixture.close(() => r()));
  await invoicing?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function sitePageWith(key: string, options: Record<string, unknown> = {}): Promise<{ page: Page; errors: string[] }> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(siteOrigin + "/");
  await page.waitForFunction(() => typeof (window as any).AppPortSearch?.mount === "function");
  await page.evaluate(([base, k, o]) => {
    (window as any).widget = (window as any).AppPortSearch.mount("#search", { baseUrl: base, apiKey: k, ...(o as object) });
  }, [http.url, key, options] as const);
  return { page, errors };
}

test("11: the widget mounted on another origin searches, shows provenance and pages", async () => {
  const { page, errors } = await sitePageWith(siteKey, { limit: 1, types: ["agent"] });
  await page.fill(".aps input[type=search]", "forecast");
  await page.click(".aps button[type=submit]");
  await page.waitForSelector(".aps li");
  assert.match(await page.textContent(".aps-status") ?? "", /Showing 1 of 2/);
  const first = await page.$$eval(".aps li", (lis) => lis.map((li) => ({
    title: li.querySelector(".aps-title")?.textContent,
    href: li.querySelector("a.aps-title")?.getAttribute("href"),
    rel: li.querySelector("a.aps-title")?.getAttribute("rel"),
    chips: Array.from(li.querySelectorAll(".aps-chip")).map((c) => c.textContent),
  })));
  assert.equal(first.length, 1);
  assert.match(first[0]!.title ?? "", /Forecast Agent/);
  assert.match(first[0]!.href ?? "", /^http:\/\/(alpha|beta)\.test:/);
  assert.match(first[0]!.rel ?? "", /noopener/);
  assert.ok(first[0]!.chips.includes("source: crawler"), JSON.stringify(first[0]!.chips));
  assert.ok(!first[0]!.chips.includes("publisher-claimed"), "a crawled card is not a registered publisher claim");
  assert.ok(first[0]!.chips.includes("unverified"), "nothing is verified, and the UI says so");
  assert.ok(first[0]!.chips.includes("retrieved"));
  assert.match(await page.textContent(".aps-note") ?? "", /does not claim complete coverage/, "coverage note is shown");

  assert.equal(await page.isVisible(".aps-more"), true);
  await page.click(".aps-more");
  await page.waitForFunction(() => document.querySelectorAll(".aps li").length === 2);
  const titles = await page.$$eval(".aps li .aps-title", (xs) => xs.map((x) => x.textContent));
  assert.deepEqual([...titles].sort(), ["Alpha Forecast Agent", "Beta Forecast Agent"]);
  assert.equal(await page.isVisible(".aps-more"), false);
  assert.match(await page.textContent(".aps-status") ?? "", /Showing 2 of 2 \(all results\)/);

  await page.fill(".aps input[type=search]", "zzzz-nothing");
  await page.click(".aps button[type=submit]");
  await page.waitForFunction(() => document.querySelector(".aps-status")?.textContent === "No results.");
  assert.equal(await page.$$eval(".aps li", (xs) => xs.length), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

test("11: an invalid key and a key for another origin produce a visible error, not results", async () => {
  for (const [key, expect] of [["app_live_notarealkey_000000000000", /Search failed/], [otherOriginKey, /Search failed/]] as const) {
    const { page } = await sitePageWith(key);
    await page.evaluate(() => (window as any).widget.search("forecast"));
    await page.waitForSelector(".aps-status.aps-error");
    assert.match(await page.textContent(".aps-status") ?? "", expect);
    assert.equal(await page.$$eval(".aps li", (xs) => xs.length), 0);
    await page.close();
  }
});

test("11: result text is inserted as text, never as markup", async () => {
  const { page } = await sitePageWith(siteKey);
  await page.evaluate(() => {
    const realFetch = window.fetch;
    window.fetch = async () => new Response(JSON.stringify({ results: [{ id: "x", type: "agent", title: "<img src=x onerror=window.pwned=1>", url: "javascript:alert(1)", description: "<b>bold</b>", protocols: [], evidence: {} }], total: 1, coverage: { note: "" } }), { headers: { "content-type": "application/json" } });
    (window as any).restore = () => (window.fetch = realFetch);
  });
  await page.evaluate(() => (window as any).widget.search("x"));
  await page.waitForSelector(".aps li");
  assert.equal(await page.$$eval(".aps li img, .aps li b", (xs) => xs.length), 0);
  assert.equal(await page.$$eval("a.aps-title", (xs) => xs.length), 0, "a javascript: URL is not made a link");
  assert.equal(await page.evaluate(() => (window as any).pwned), undefined);
  await page.close();
});

test("11: the built-in /ui page works with a pasted key and keeps it out of the URL and storage", async () => {
  const page = await browser.newPage();
  await page.goto(http.url + "/ui");
  await page.fill("#key", uiKey);
  await page.click("#key-form button");
  await page.waitForSelector(".aps");
  await page.evaluate(() => {
    (document.querySelector(".aps input[type=search]") as HTMLInputElement).value = "pollen";
    (document.querySelector(".aps form") as HTMLFormElement).requestSubmit();
  });
  await page.waitForSelector(".aps li");
  assert.equal(await page.textContent(".aps li .aps-title"), "Beta Forecast Agent");
  assert.equal(await page.inputValue("#key"), "", "the key field is cleared after use");
  assert.ok(!page.url().includes(uiKey));
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie);
  assert.ok(!stored.includes(uiKey));
  await page.close();
});

test("23: the widget searches the web when asked, and labels provider results as such", async () => {
  const { page, errors } = await sitePageWith(siteKey, { sources: ["web"] });
  await page.evaluate(() => (window as any).widget.search("forecast"));
  await page.waitForSelector(".aps li");
  const items = await page.$$eval(".aps li", (lis) => lis.map((li) => ({ title: li.querySelector(".aps-title")?.textContent, chips: Array.from(li.querySelectorAll(".aps-chip")).map((c) => c.textContent) })));
  assert.equal(items.length, 2);
  assert.equal(items[0]!.title, "Web forecast 1 <b>x</b>", "provider text is shown as text");
  assert.ok(items[0]!.chips.includes("web result · Fixture provider #1"), JSON.stringify(items[0]!.chips));
  assert.ok(items[0]!.chips.includes("unverified"));
  assert.match((await page.textContent(".aps-status")) ?? "", /^Showing 2 results \(no more\)$/, "no invented total");
  assert.match((await page.textContent(".aps-note")) ?? "", /unverified leads/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("capability mode: intent discovery, the five steps, and Connect/Use only where AppPort can actually be used", async () => {
  const { page, errors } = await sitePageWith(capKey, { mode: "capabilities", types: ["capability"] });
  assert.match((await page.getAttribute(".aps input[type=search]", "placeholder")) ?? "", /What do you need to do/);
  await page.fill(".aps input[type=search]", "Create and send an invoice");
  await page.click(".aps button[type=submit]");
  await page.waitForSelector(".aps li");
  const first = await page.$eval(".aps li", (li) => ({
    title: li.querySelector(".aps-title")?.textContent,
    chips: Array.from(li.querySelectorAll(".aps-chip")).map((c) => c.textContent),
    inputs: Array.from(li.querySelectorAll(".aps-inputs")).map((c) => c.textContent),
  }));
  assert.equal(first.title, "invoice.create");
  assert.ok(first.chips.some((c) => /^match: name/.test(c ?? "")), JSON.stringify(first.chips));
  assert.ok(first.chips.includes("source: crawler") && first.chips.includes("protocol-verified") && !first.chips.includes("unverified"), JSON.stringify(first.chips));
  assert.ok(first.inputs.some((t) => /^Required inputs: /.test(t ?? "") && ["customerEmail", "amountCents", "currency"].every((f) => t!.includes(f))), JSON.stringify(first.inputs));
  await page.click(".aps li .aps-details");
  await page.waitForSelector(".aps li .aps-panel");
  const steps = await page.$$eval(".aps li:first-child .aps-step", (xs) => xs.map((x) => ({ title: x.querySelector("h4")?.textContent, off: x.classList.contains("off"), code: Array.from(x.querySelectorAll("pre")).map((p) => p.textContent) })));
  assert.deepEqual(steps.map((s) => s.title), ["1. Discover", "2. Inspect", "3. Connect", "4. Authorize", "5. Use"]);
  assert.ok(steps.every((s) => !s.off), "an available AppPort capability enables every step");
  assert.match(steps[2]!.code.join(), new RegExp(`AppPort.discover\\(\\{ origin: "${invoicing.origin}"`));
  assert.match(steps[4]!.code.join(), /app\.call\("invoice\.create"/);
  const panel = (await page.textContent(".aps li:first-child .aps-panel")) ?? "";
  assert.match(panel, /Required permissions \(stated by the application\): invoices\.write/);
  assert.match(panel, /Search grants nothing/i);
  assert.match(panel, /Discovery does not establish trust/);

  // An A2A skill: discoverable and inspectable, but Search offers no Connect or Use for it.
  await page.fill(".aps input[type=search]", "marine forecast");
  await page.click(".aps button[type=submit]");
  await page.waitForFunction(() => document.querySelector(".aps li .aps-title")?.textContent === "Alpha Forecast Agent skill");
  assert.ok((await page.$$eval(".aps li:first-child .aps-chip", (xs) => xs.map((x) => x.textContent))).includes("unverified"));
  await page.click(".aps li .aps-details");
  await page.waitForSelector(".aps li .aps-panel");
  const a2a = await page.$$eval(".aps li:first-child .aps-step", (xs) => xs.map((x) => ({ off: x.classList.contains("off"), code: x.querySelectorAll("pre").length, text: x.textContent })));
  assert.deepEqual(a2a.map((s) => s.off), [false, false, true, true, true]);
  assert.equal(a2a[2]!.code + a2a[4]!.code, 0, "no connection or invocation code for a path that does not exist");
  assert.match(a2a[2]!.text ?? "", /Not available through AppPort/);
  // The native A2A path is described, never performed: no buttons, and it says Search has not connected.
  assert.match(a2a[2]!.text ?? "", /Native A2A path — Search has not connected/);
  assert.match(a2a[2]!.text ?? "", /Use an A2A client/);
  assert.match(a2a[3]!.text ?? "", /Authentication required \(as stated\)/);
  assert.match(a2a[4]!.text ?? "", /Search never invokes/);
  // The only control in the panel reads Search's own verification records; nothing connects or invokes.
  assert.equal(await page.$$eval(".aps li:first-child .aps-panel button", (xs) => xs.filter((b) => !b.closest(".aps-verify")).length), 0, "nothing to press");
  assert.deepEqual(await page.$$eval(".aps li:first-child .aps-verify button", (xs) => xs.map((b) => b.textContent)), ["Verification details"]);
  assert.match((await page.textContent(".aps li:first-child .aps-panel")) ?? "", /Native identity: A2A 1\.0 · skill · id main/);
  assert.deepEqual(errors, []);
  await page.close();
});
