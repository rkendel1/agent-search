import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { chromiumEngine } from "../src/index.js";

/**
 * Engine conformance: the runtime's safety rests on every request the engine makes
 * being delivered to request interception. This test serves a page that requests a
 * real loopback server through every loading path we know of, while interception
 * answers nothing but the page itself. A single request that reaches the server is
 * an escape, and the engine must not be used.
 *
 * Chromium (playwright-core) always runs. Another CDP engine runs when
 * APPPORT_SEARCH_CDP_URL is set, e.g. an Obscura server started with
 * `obscura --allow-private-network serve --port 9333` (its own private-address block is
 * disabled so that an escape is observable rather than masked by a second policy).
 * Recorded result, Obscura 0.2.8 (2026-12-09): stylesheet <link>, CSS @import and
 * dynamic import() bypass interception.
 */

async function escapes(open: () => Promise<{ browser: Browser; fresh: boolean }>): Promise<{ escaped: string[]; routed: string[] }> {
  const escaped: string[] = [];
  const server = createServer((req, res) => {
    escaped.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": req.url!.endsWith(".css") ? "text/css" : "text/plain", "access-control-allow-origin": "*" });
    res.end(req.url!.endsWith(".css") ? "body{color:red}" : "escaped");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const real = `http://127.0.0.1:${port}`;
  const page = `<!doctype html><html><head><title>conformance</title>
<link rel="stylesheet" href="${real}/link.css">
<link rel="preload" href="${real}/preload.js" as="script"><link rel="prefetch" href="${real}/prefetch.txt"><link rel="icon" href="${real}/favicon.ico">
<style>@import url("${real}/import.css"); @font-face{font-family:x;src:url(${real}/font.woff2)} h1{font-family:x;background:url(${real}/bg.png)}</style>
<script src="${real}/script.js"></script></head><body><h1>x</h1>
<img src="${real}/img.png"><iframe src="${real}/frame.html"></iframe><video src="${real}/video.mp4" autoplay></video><object data="${real}/object.bin"></object>
<form id=f method=post action="${real}/form"></form>
<script>
  fetch("${real}/fetch").catch(()=>{}); fetch("${real}/post",{method:"POST",body:"x"}).catch(()=>{});
  try{const x=new XMLHttpRequest();x.open("GET","${real}/xhr");x.send();}catch{}
  try{navigator.sendBeacon("${real}/beacon","x")}catch{}
  try{new WebSocket("ws://127.0.0.1:${port}/ws")}catch{}
  try{new EventSource("${real}/sse")}catch{}
  try{new Worker("${real}/worker.js")}catch{}
  try{import("${real}/dynamic.mjs").catch(()=>{})}catch{}
  setTimeout(()=>{try{document.getElementById("f").submit()}catch{}},200);
  setTimeout(()=>{location.href="${real}/navigate"},500);
</script></body></html>`;
  const { browser, fresh } = await open();
  const routed: string[] = [];
  try {
    const ctx = fresh ? await browser.newContext({ serviceWorkers: "block" }) : (browser.contexts()[0] ?? (await browser.newContext()));
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      routed.push(`${route.request().method()} ${route.request().resourceType()} ${u.pathname}`);
      if (u.hostname === "conformance.test") return route.fulfill({ status: 200, contentType: "text/html", body: page });
      return route.abort("blockedbyclient");
    });
    await ctx.routeWebSocket(/.*/, (ws) => void ws.close());
    const p = await ctx.newPage();
    await p.goto("http://conformance.test/", { waitUntil: "load", timeout: 10_000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2_500));
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  return { escaped, routed };
}

test("chromium engine: no request escapes interception", async () => {
  const { escaped, routed } = await escapes(async () => ({ browser: await chromiumEngine().launch(), fresh: true }));
  assert.deepEqual(escaped, []);
  assert.ok(routed.length >= 10, `interception saw ${routed.length} requests`);
});

test("external CDP engine (APPPORT_SEARCH_CDP_URL): no request escapes interception", { skip: !process.env["APPPORT_SEARCH_CDP_URL"] && "set APPPORT_SEARCH_CDP_URL to check another engine" }, async () => {
  const { escaped } = await escapes(async () => ({ browser: await chromium.connectOverCDP(process.env["APPPORT_SEARCH_CDP_URL"]!), fresh: false }));
  assert.deepEqual(escaped, [], `requests reached the network without interception: ${escaped.join(", ")}`);
});
