import { createHash } from "node:crypto";
import type { Retriever, RetrievalNetwork, RetrievalResult, RetrievalSuccess } from "@appport/search-retrieval";
import type { Browser, BrowserContext, Page, Route } from "playwright-core";

/**
 * A real browser for pages that need JavaScript, behind the same retrieval controls
 * as everything else.
 *
 * The browser has no network of its own. It is launched with every hostname mapped to
 * NOTFOUND, and every request it makes is intercepted and answered from the Retriever,
 * which applies the destination policy (public unicast only, allowed ports, DNS checked
 * and pinned per hop, redirects revalidated, sizes and times bounded). A request the
 * interception does not answer cannot leave the machine.
 *
 * What a page may do is limited further: GET/HEAD only; no page-initiated top-level
 * navigation; no frames, workers, WebSockets, media streams, beacons or downloads;
 * form submission is disabled; every context is fresh and empty (no cookies, storage,
 * profile, credentials or files). Page content is untrusted data: nothing in it is
 * read as an instruction.
 */

export const BROWSER_RUNTIME_VERSION = "0.1.0";

/** How a browser process is obtained. Chromium via playwright-core is the verified engine. */
export interface BrowserEngine {
  readonly id: string;
  readonly version: string;
  launch(): Promise<Browser>;
}

/** Chromium launched with no usable network: every request must be fulfilled by interception. */
export function chromiumEngine(options: { executablePath?: string } = {}): BrowserEngine {
  return {
    id: "chromium",
    version: "playwright-core",
    async launch() {
      const { chromium } = await import("playwright-core");
      return chromium.launch({
        headless: true,
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        args: [
          // Any request that escapes interception fails name resolution.
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-domain-reliability",
          "--disable-sync",
          "--no-pings",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--disable-features=DnsOverHttps,InterestFeedContentSuggestions,MediaRouter,OptimizationHints",
        ],
      });
    },
  };
}

export interface BrowserLimits {
  /** Wall time for one inspection, all pages included. */
  maxDurationMs: number;
  /** Time allowed for a page to become ready (network quiet) after its document loads. */
  readinessTimeoutMs: number;
  /** Pages per inspection: the requested page plus followed links. */
  maxPages: number;
  /** Requests per inspection, subresources included. */
  maxRequests: number;
  /** Bytes per inspection, all responses together. */
  maxTotalBytes: number;
  /** Bytes per document. */
  maxDocumentBytes: number;
  /** Bytes per subresource. */
  maxSubresourceBytes: number;
  /** Characters of rendered text kept per page. */
  maxTextChars: number;
  /** Links kept per page. */
  maxLinks: number;
}

export const DEFAULT_BROWSER_LIMITS: BrowserLimits = {
  maxDurationMs: 30_000,
  readinessTimeoutMs: 8_000,
  maxPages: 3,
  maxRequests: 150,
  maxTotalBytes: 16 * 1024 * 1024,
  maxDocumentBytes: 2 * 1024 * 1024,
  maxSubresourceBytes: 2 * 1024 * 1024,
  maxTextChars: 100_000,
  maxLinks: 300,
};

/** Bounded interactions. Each must be enabled by the runtime's policy and requested explicitly. */
export interface InteractionRequest {
  /** Open collapsed content: `<details>` and non-submit `aria-expanded="false"` controls outside forms. */
  expand?: boolean;
  /** Scroll down this many viewport heights (0–10), waiting for content after each. */
  scroll?: number;
  /** Follow links from the first page: same-origin by default, at most `max` (bounded by maxPages − 1). */
  follow?: { max: number; match?: string; sameOrigin?: boolean };
  screenshot?: boolean;
}

export interface InspectRequest {
  url: string;
  network?: RetrievalNetwork;
  interactions?: InteractionRequest;
  /** Lower any limit for this request (never raise it). */
  limits?: Partial<BrowserLimits>;
  signal?: AbortSignal;
}

export interface RequestRecord {
  url: string;
  resourceType: string;
  outcome: "fulfilled" | "blocked" | "failed";
  /** Why a request was blocked or failed, e.g. "method", "blocked-destination", "robots", "budget". */
  reason?: string;
  status?: number;
  bytes?: number;
}

export interface PageCapture {
  requestedUrl: string;
  /** The URL the rendered document came from, after redirects. */
  finalUrl: string;
  redirects: { from: string; to: string; status: number }[];
  status?: number;
  title: string;
  lang?: string;
  description?: string;
  canonical?: string;
  text: string;
  textTruncated: boolean;
  headings: string[];
  links: { href: string; text: string }[];
  /** JSON-LD blocks as found in the rendered DOM, parsed; invalid blocks are dropped. */
  structuredData: unknown[];
  meta: Record<string, string>;
  /** Serialized rendered DOM, for adapters. Bounded by maxDocumentBytes. */
  renderedHtml: string;
  renderedHash: string;
  /** Hash of the document as retrieved over HTTP, before scripts ran. */
  documentHash?: string;
  readiness: "network-idle" | "readiness-timeout";
  interactions: { expanded: number; scrolled: number };
  screenshot?: { mediaType: "image/png"; bytes: number; hash: string; data: Uint8Array };
  capturedAt: string;
}

export interface BrowserEvidence {
  /** Content came from rendering in a browser, not from a single HTTP retrieval. */
  method: "browser-render";
  engine: { id: string; version: string };
  runtime: { id: "appport-search-browser"; version: string };
  network: RetrievalNetwork;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  requests: { total: number; fulfilled: number; blocked: number; failed: number; bytes: number; log: RequestRecord[] };
  /** A note for consumers: rendered content is untrusted page data. */
  untrusted: true;
}

export type InspectResult =
  | { ok: true; pages: PageCapture[]; evidence: BrowserEvidence }
  | { ok: false; category: InspectFailure; message: string; pages: PageCapture[]; evidence: BrowserEvidence };

export type InspectFailure = "invalid-url" | "robots-disallowed" | "retrieval-failed" | "not-html" | "timeout" | "budget-exceeded" | "busy" | "browser-error" | "aborted";

/**
 * Decides whether a URL may be retrieved under robots.txt. Injected so the runtime does not
 * own crawl policy. Return `refused` with a retrieval category when robots.txt itself could
 * not be fetched because the destination is refused by policy: that, not robots, is the cause.
 */
export type RobotsCheck = (url: string) => Promise<boolean | { allowed: boolean; refused?: string }>;

export interface BrowserRuntimeOptions {
  retriever: Retriever;
  engine?: BrowserEngine;
  robots?: RobotsCheck;
  limits?: Partial<BrowserLimits>;
  /** Inspections running at once. Further calls wait, up to `queueLimit`, then fail with "busy". */
  concurrency?: number;
  queueLimit?: number;
  /** Interactions (expand, scroll, follow) are refused unless enabled here. */
  allowInteraction?: boolean;
  log?: (event: string, fields?: Record<string, unknown>) => void;
  now?: () => Date;
}

const BLOCKED_TYPES = new Set(["media", "websocket", "eventsource", "manifest", "texttrack", "ping", "other"]);
/** Resource types checked against robots.txt: documents and data requests. Page assets are not. */
const ROBOTS_TYPES = new Set(["document", "fetch", "xhr"]);
const HTML = ["text/html", "application/xhtml+xml"];
const sha256 = (data: Uint8Array | string) => "sha256:" + createHash("sha256").update(data).digest("hex");

/** Disables the page's own ways of acting: submitting forms, opening windows, beacons. Runs before page scripts. */
const LOCKDOWN = `(() => {
  const deny = () => { throw new DOMException("disabled by AppPort Search browser policy", "SecurityError"); };
  try { Object.defineProperty(HTMLFormElement.prototype, "submit", { value: deny, configurable: false }); } catch {}
  try { Object.defineProperty(HTMLFormElement.prototype, "requestSubmit", { value: deny, configurable: false }); } catch {}
  try { window.addEventListener("submit", (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true); } catch {}
  try { Object.defineProperty(window, "open", { value: () => null, configurable: false }); } catch {}
  try { Object.defineProperty(Navigator.prototype, "sendBeacon", { value: () => false, configurable: false }); } catch {}
})();`;

class Semaphore {
  #active = 0;
  readonly #waiting: (() => void)[] = [];
  constructor(
    readonly size: number,
    readonly queueLimit: number,
  ) {}
  get active() {
    return this.#active;
  }
  get queued() {
    return this.#waiting.length;
  }
  async acquire(): Promise<boolean> {
    if (this.#active < this.size) {
      this.#active++;
      return true;
    }
    if (this.#waiting.length >= this.queueLimit) return false;
    await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#active++;
    return true;
  }
  release(): void {
    this.#active--;
    this.#waiting.shift()?.();
  }
}

function httpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

const withoutFragment = (u: string) => u.split("#")[0]!;

export class BrowserRuntime {
  readonly #retriever: Retriever;
  readonly #engine: BrowserEngine;
  readonly #robots: RobotsCheck | undefined;
  readonly #limits: BrowserLimits;
  readonly #allowInteraction: boolean;
  readonly #gate: Semaphore;
  readonly #log: NonNullable<BrowserRuntimeOptions["log"]>;
  readonly #now: () => Date;
  #browser: Promise<Browser> | null = null;
  #closed = false;

  constructor(options: BrowserRuntimeOptions) {
    this.#retriever = options.retriever;
    this.#engine = options.engine ?? chromiumEngine();
    this.#robots = options.robots;
    this.#limits = { ...DEFAULT_BROWSER_LIMITS, ...options.limits };
    this.#allowInteraction = options.allowInteraction ?? false;
    this.#gate = new Semaphore(Math.max(1, options.concurrency ?? 2), options.queueLimit ?? 8);
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? (() => new Date());
  }

  async #robotsDecision(url: string): Promise<{ allowed: boolean; refused?: string }> {
    const d = await this.#robots!(url);
    return typeof d === "boolean" ? { allowed: d } : d;
  }

  get engine(): { id: string; version: string } {
    return { id: this.#engine.id, version: this.#engine.version };
  }

  get limits(): Readonly<BrowserLimits> {
    return this.#limits;
  }

  get interactionAllowed(): boolean {
    return this.#allowInteraction;
  }

  status(): { running: boolean; active: number; queued: number; concurrency: number } {
    return { running: this.#browser !== null, active: this.#gate.active, queued: this.#gate.queued, concurrency: this.#gate.size };
  }

  #launch(): Promise<Browser> {
    if (this.#closed) return Promise.reject(new Error("browser runtime is closed"));
    this.#browser ??= this.#engine.launch().then((b) => {
      b.on("disconnected", () => {
        this.#browser = null;
      });
      return b;
    });
    this.#browser.catch(() => {
      this.#browser = null;
    });
    return this.#browser;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const b = await this.#browser?.catch(() => null);
    this.#browser = null;
    await b?.close().catch(() => {});
  }

  async inspect(request: InspectRequest): Promise<InspectResult> {
    const started = this.#now();
    const limits: BrowserLimits = { ...this.#limits };
    for (const [k, v] of Object.entries(request.limits ?? {}) as [keyof BrowserLimits, number][]) {
      if (Number.isFinite(v) && v > 0) limits[k] = Math.min(v, this.#limits[k]);
    }
    const network = request.network ?? "web";
    const log: RequestRecord[] = [];
    const totals = { total: 0, fulfilled: 0, blocked: 0, failed: 0, bytes: 0 };
    const evidence = (): BrowserEvidence => {
      const completed = this.#now();
      return {
        method: "browser-render",
        engine: this.engine,
        runtime: { id: "appport-search-browser", version: BROWSER_RUNTIME_VERSION },
        network,
        startedAt: started.toISOString(),
        completedAt: completed.toISOString(),
        durationMs: completed.getTime() - started.getTime(),
        requests: { ...totals, log: log.slice(0, 200) },
        untrusted: true,
      };
    };
    const pages: PageCapture[] = [];
    const fail = (category: InspectFailure, message: string): InspectResult => ({ ok: false, category, message, pages, evidence: evidence() });

    const start = httpUrl(String(request.url ?? ""));
    if (!start) return fail("invalid-url", "url must be an absolute http(s) URL");
    const want = request.interactions ?? {};
    const interactive = !!(want.expand || want.scroll || want.follow);
    if (interactive && !this.#allowInteraction) return fail("invalid-url", "interactions are not enabled for this browser runtime");
    if (want.scroll !== undefined && (!Number.isInteger(want.scroll) || want.scroll < 0 || want.scroll > 10)) return fail("invalid-url", "scroll must be an integer from 0 to 10");
    if (this.#robots) {
      const decision = await this.#robotsDecision(start.href);
      if (decision.refused) return fail("retrieval-failed", `${decision.refused}: the destination is refused by the retrieval policy`);
      if (!decision.allowed) return fail("robots-disallowed", "robots.txt does not allow this page");
    }

    if (!(await this.#gate.acquire())) return fail("busy", "the browser is at capacity; try again later");
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const deadline = setTimeout(() => abort.abort(), limits.maxDurationMs);
    let context: BrowserContext | undefined;
    try {
      const browser = await this.#launch();
      context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: "block",
        javaScriptEnabled: true,
        bypassCSP: false,
        ignoreHTTPSErrors: false,
        permissions: [],
        viewport: { width: 1280, height: 900 },
        locale: "en-US",
      });
      abort.signal.addEventListener("abort", () => void context?.close().catch(() => {}), { once: true });
      await context.addInitScript(LOCKDOWN);
      await context.routeWebSocket(/.*/, (ws) => {
        totals.total++;
        totals.blocked++;
        log.push({ url: ws.url(), resourceType: "websocket", outcome: "blocked", reason: "websocket" });
        void ws.close({ code: 1008, reason: "blocked" });
      });

      // Top-level navigations we started, by URL (without fragment). Anything else the page tries is refused.
      const allowedNavigations = new Set<string>();
      // Retrieval results within this inspection, so a redirect is not fetched twice.
      const fetched = new Map<string, RetrievalSuccess>();
      const documents = new Map<string, { result: RetrievalSuccess; redirects: { from: string; to: string; status: number }[]; redirectTo?: string }>();
      let mainPage: Page | undefined;

      const block = (route: Route, url: string, type: string, reason: string) => {
        totals.blocked++;
        log.push({ url: url.slice(0, 500), resourceType: type, outcome: "blocked", reason });
        // A cancelled navigation ("aborted") leaves the current page in place; other blocks fail the request.
        return route.abort(route.request().isNavigationRequest() ? "aborted" : "blockedbyclient").catch(() => {});
      };

      await context.route("**/*", async (route) => {
        const req = route.request();
        const url = req.url();
        const type = req.resourceType();
        totals.total++;
        if (abort.signal.aborted) return block(route, url, type, "deadline");
        if (totals.total > limits.maxRequests) return block(route, url, type, "budget-requests");
        if (totals.bytes >= limits.maxTotalBytes) return block(route, url, type, "budget-bytes");
        const method = req.method();
        if (method !== "GET" && method !== "HEAD") return block(route, url, type, "method");
        if (!httpUrl(url)) return block(route, url, type, "scheme");
        if (BLOCKED_TYPES.has(type)) return block(route, url, type, "resource-type");
        const isDocument = req.isNavigationRequest();
        if (isDocument) {
          if (req.frame() !== mainPage?.mainFrame() || req.frame().parentFrame()) return block(route, url, type, "frame");
          if (!allowedNavigations.has(withoutFragment(url))) return block(route, url, type, "page-navigation");
        }
        if (this.#robots && ROBOTS_TYPES.has(type) && !isDocument) {
          const decision = await this.#robotsDecision(url);
          if (decision.refused) return block(route, url, type, decision.refused);
          if (!decision.allowed) return block(route, url, type, "robots");
        }

        let result: RetrievalResult | undefined = fetched.get(withoutFragment(url));
        if (!result) {
          result = await this.#retriever.retrieve({
            url,
            network,
            accept: isDocument ? HTML : ["*/*"],
            limits: {
              maxBytes: Math.min(isDocument ? limits.maxDocumentBytes : limits.maxSubresourceBytes, limits.maxTotalBytes - totals.bytes),
              totalTimeoutMs: Math.max(1, limits.maxDurationMs - (this.#now().getTime() - started.getTime())),
            },
            signal: abort.signal,
          });
        }
        if (!result.ok) {
          totals.failed++;
          log.push({ url: url.slice(0, 500), resourceType: type, outcome: "failed", reason: result.category, ...(result.status ? { status: result.status } : {}) });
          if (isDocument) documents.set(withoutFragment(url), { result: result as never, redirects: result.redirects });
          return route.abort(result.category === "blocked-destination" || result.category === "blocked-port" ? "blockedbyclient" : "failed").catch(() => {});
        }
        const finalUrl = withoutFragment(result.url);
        if (!fetched.has(finalUrl)) {
          totals.bytes += result.bytes;
          fetched.set(finalUrl, result);
        }
        if (isDocument && finalUrl !== withoutFragment(url)) {
          // The retriever followed and revalidated the redirects. Chromium does not route the
          // hop after a fulfilled redirect, so instead this navigation is cancelled and the
          // runtime navigates to the final URL itself (answered from `fetched`).
          allowedNavigations.add(finalUrl);
          documents.set(withoutFragment(url), { result, redirects: result.redirects, redirectTo: result.url });
          documents.set(finalUrl, { result, redirects: result.redirects });
          log.push({ url: url.slice(0, 500), resourceType: type, outcome: "fulfilled", status: result.redirects[0]?.status ?? 302, reason: "redirected" });
          totals.fulfilled++;
          return route.abort("aborted").catch(() => {});
        }
        if (isDocument && !documents.has(finalUrl)) documents.set(finalUrl, { result, redirects: result.redirects });
        totals.fulfilled++;
        log.push({ url: url.slice(0, 500), resourceType: type, outcome: "fulfilled", status: result.status, bytes: result.bytes });
        return route
          .fulfill({
            status: result.status,
            headers: result.headers.contentType ? { "content-type": result.headers.contentType } : {},
            body: Buffer.from(result.body),
          })
          .catch(() => {});
      });

      const page = (mainPage = await context.newPage());
      page.on("dialog", (d) => void d.dismiss().catch(() => {}));
      page.on("download", (d) => void d.cancel().catch(() => {}));
      page.on("popup", (p) => void p.close().catch(() => {}));

      const visit = async (target: string): Promise<PageCapture | InspectResult> => {
        allowedNavigations.add(withoutFragment(target));
        let response;
        let navTarget = target;
        let redirects: PageCapture["redirects"] = [];
        for (let hop = 0; ; hop++) {
          try {
            response = await page.goto(navTarget, { waitUntil: "domcontentloaded", timeout: Math.max(1, limits.maxDurationMs - (this.#now().getTime() - started.getTime())) });
            break;
          } catch (error) {
            if (abort.signal.aborted) return fail(request.signal?.aborted ? "aborted" : "timeout", "the inspection ran out of time");
            const doc = documents.get(withoutFragment(navTarget));
            if (doc?.redirectTo && hop === 0) {
              redirects = doc.redirects;
              navTarget = doc.redirectTo;
              continue;
            }
            const r = doc?.result as RetrievalResult | undefined;
            if (r && !r.ok) return fail("retrieval-failed", `${r.category}: ${r.message}`);
            return fail("browser-error", (error as Error).message.split("\n")[0]!.slice(0, 300));
          }
        }
        const doc = documents.get(withoutFragment(page.url())) ?? documents.get(withoutFragment(navTarget));
        if (!doc || !response) return fail("retrieval-failed", "the document was not retrieved");
        if (!doc.result.mediaType || !HTML.includes(doc.result.mediaType)) return fail("not-html", "the browser renders HTML documents only");

        const readiness = await quiet(page, limits.readinessTimeoutMs, abort.signal);
        let expanded = 0;
        let scrolled = 0;
        if (want.expand) expanded = await expand(page, abort.signal);
        for (let i = 0; i < (want.scroll ?? 0) && !abort.signal.aborted; i++) {
          await page.evaluate(() => window.scrollBy(0, window.innerHeight)).catch(() => {});
          scrolled++;
          await quiet(page, Math.min(2_000, limits.readinessTimeoutMs), abort.signal);
        }
        if (expanded || scrolled) await quiet(page, Math.min(2_000, limits.readinessTimeoutMs), abort.signal);
        if (abort.signal.aborted) return fail(request.signal?.aborted ? "aborted" : "timeout", "the inspection ran out of time");

        const extracted = await extract(page, limits);
        let screenshot: PageCapture["screenshot"];
        if (want.screenshot) {
          const data = await page.screenshot({ type: "png", fullPage: false, timeout: 5_000 }).catch(() => null);
          if (data) screenshot = { mediaType: "image/png", bytes: data.length, hash: sha256(data), data: new Uint8Array(data) };
        }
        return {
          requestedUrl: target,
          finalUrl: page.url(),
          redirects: redirects.length ? redirects : doc.redirects,
          status: doc.result.status,
          ...extracted,
          renderedHash: sha256(extracted.renderedHtml),
          ...(doc.result.contentHash ? { documentHash: doc.result.contentHash } : {}),
          readiness,
          interactions: { expanded, scrolled },
          ...(screenshot ? { screenshot } : {}),
          capturedAt: this.#now().toISOString(),
        };
      };

      const first = await visit(start.href);
      if ("ok" in first) return first;
      pages.push(first);

      if (want.follow && want.follow.max > 0) {
        const max = Math.min(want.follow.max, limits.maxPages - 1);
        const origin = new URL(first.finalUrl).origin;
        const match = want.follow.match?.toLowerCase();
        const candidates = first.links
          .filter((l) => (want.follow!.sameOrigin ?? true ? new URL(l.href).origin === origin : true))
          .filter((l) => !match || l.text.toLowerCase().includes(match) || l.href.toLowerCase().includes(match))
          .map((l) => withoutFragment(l.href))
          .filter((h, i, all) => all.indexOf(h) === i && h !== withoutFragment(first.finalUrl));
        for (const href of candidates.slice(0, max)) {
          if (abort.signal.aborted) break;
          if (this.#robots && !(await this.#robotsDecision(href)).allowed) {
            log.push({ url: href, resourceType: "document", outcome: "blocked", reason: "robots" });
            totals.blocked++;
            continue;
          }
          const next = await visit(href);
          if ("ok" in next) {
            this.#log("browser.follow-failed", { url: href, category: next.ok ? undefined : next.category });
            if (abort.signal.aborted) break;
            continue;
          }
          pages.push(next);
        }
      }
      if (totals.total > limits.maxRequests || totals.bytes >= limits.maxTotalBytes) {
        this.#log("browser.budget-reached", { requests: totals.total, bytes: totals.bytes });
      }
      return { ok: true, pages, evidence: evidence() };
    } catch (error) {
      if (abort.signal.aborted) return fail(request.signal?.aborted ? "aborted" : "timeout", "the inspection ran out of time");
      this.#log("browser.error", { message: (error as Error).message.split("\n")[0] });
      return fail("browser-error", (error as Error).message.split("\n")[0]!.slice(0, 300));
    } finally {
      clearTimeout(deadline);
      request.signal?.removeEventListener("abort", onAbort);
      await context?.close().catch(() => {});
      this.#gate.release();
    }
  }
}

/** Wait until no request has been in flight for 500 ms, or the timeout. */
async function quiet(page: Page, timeoutMs: number, signal: AbortSignal): Promise<PageCapture["readiness"]> {
  let inflight = 0;
  let lastChange = Date.now();
  const up = () => {
    inflight++;
    lastChange = Date.now();
  };
  const down = () => {
    inflight = Math.max(0, inflight - 1);
    lastChange = Date.now();
  };
  page.on("request", up);
  page.on("requestfinished", down);
  page.on("requestfailed", down);
  try {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && !signal.aborted) {
      if (inflight === 0 && Date.now() - lastChange >= 500) return "network-idle";
      await new Promise((r) => setTimeout(r, 100));
    }
    return "readiness-timeout";
  } finally {
    page.off("request", up);
    page.off("requestfinished", down);
    page.off("requestfailed", down);
  }
}

/** Open collapsed content. Never a submit control, never inside a form, never a link. */
async function expand(page: Page, signal: AbortSignal): Promise<number> {
  const handles = await page.$$("details:not([open]) > summary, [aria-expanded='false']").catch(() => []);
  let n = 0;
  for (const h of handles.slice(0, 20)) {
    if (signal.aborted) break;
    const safe = await h
      .evaluate((el) => {
        if (el.closest("form") || el.closest("a[href]")) return false;
        const tag = el.tagName.toLowerCase();
        if (tag === "summary") return true;
        if (tag === "input") return false;
        if (tag === "button") return (el.getAttribute("type") ?? "").toLowerCase() === "button";
        return el.getAttribute("role") === "button" || el.getAttribute("role") === "tab";
      })
      .catch(() => false);
    if (!safe) continue;
    await h.click({ timeout: 1_000, noWaitAfter: true }).then(
      () => n++,
      () => {},
    );
  }
  return n;
}

async function extract(page: Page, limits: BrowserLimits) {
  const data = await page.evaluate(
    ({ maxText, maxLinks }) => {
      const meta: Record<string, string> = {};
      for (const m of Array.from(document.querySelectorAll("meta[name], meta[property]")).slice(0, 200)) {
        const k = (m.getAttribute("name") ?? m.getAttribute("property") ?? "").toLowerCase().slice(0, 100);
        const v = (m.getAttribute("content") ?? "").slice(0, 2000);
        if (k && v && !(k in meta)) meta[k] = v;
      }
      const text = (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n");
      const links: { href: string; text: string }[] = [];
      const seen = new Set<string>();
      for (const a of Array.from(document.querySelectorAll("a[href]"))) {
        if (links.length >= maxLinks) break;
        const href = (a as HTMLAnchorElement).href;
        if (!/^https?:/i.test(href) || seen.has(href)) continue;
        seen.add(href);
        links.push({ href: href.slice(0, 2000), text: ((a as HTMLElement).innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 200) });
      }
      const jsonld = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
        .slice(0, 20)
        .map((s) => (s.textContent ?? "").slice(0, 200_000));
      return {
        title: (document.title ?? "").slice(0, 300),
        lang: document.documentElement.lang || undefined,
        canonical: (document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null)?.href,
        text: text.slice(0, maxText),
        textTruncated: text.length > maxText,
        headings: Array.from(document.querySelectorAll("h1, h2, h3"))
          .slice(0, 50)
          .map((h) => ((h as HTMLElement).innerText ?? "").trim().slice(0, 200))
          .filter(Boolean),
        links,
        jsonld,
        meta,
      };
    },
    { maxText: limits.maxTextChars, maxLinks: limits.maxLinks },
  );
  const structuredData: unknown[] = [];
  for (const block of data.jsonld) {
    try {
      structuredData.push(JSON.parse(block));
    } catch {
      // Invalid JSON-LD is dropped; the rendered HTML keeps it for adapters that report findings.
    }
  }
  let html = await page.content();
  if (Buffer.byteLength(html) > limits.maxDocumentBytes) html = Buffer.from(html).subarray(0, limits.maxDocumentBytes).toString("utf8");
  const description = data.meta["description"] ?? data.meta["og:description"];
  return {
    title: data.title,
    ...(data.lang ? { lang: data.lang } : {}),
    ...(description ? { description } : {}),
    ...(data.canonical && /^https?:/i.test(data.canonical) ? { canonical: data.canonical } : {}),
    text: data.text,
    textTruncated: data.textTruncated,
    headings: data.headings,
    links: data.links,
    structuredData,
    meta: data.meta,
    renderedHtml: html,
  };
}
