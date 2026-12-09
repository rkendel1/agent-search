import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for the Brave web search endpoint.
 *
 * SYNTHETIC: the bodies below follow the field names and types in Brave's published API
 * reference (read 2026-12-09). They were written by hand, not recorded from the live API:
 * no live response is stored anywhere in this repository (Brave's terms prohibit storing
 * search results).
 */

export interface BraveCall {
  path: string;
  params: Record<string, string>;
  token: string | undefined;
}

export type Behaviour = (call: BraveCall, n: number) => { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number; raw?: string };

export function braveResult(i: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "search_result",
    title: `Durable agent memory, part ${i}`,
    url: `https://example${i}.org/articles/memory-${i}`,
    description: `How agents keep durable memory across sessions: approach ${i}.`,
    page_age: `2026-0${(i % 9) + 1}-15T10:00:00`,
    age: `${i} days ago`,
    language: "en",
    family_friendly: true,
    meta_url: { scheme: "https", netloc: `example${i}.org`, hostname: `example${i}.org`, path: ` › articles › memory-${i}` },
    profile: { name: `Example ${i}`, url: `https://example${i}.org/` },
    ...overrides,
  };
}

export function braveBody(results: unknown[], more = true): Record<string, unknown> {
  return { type: "search", query: { original: "q", more_results_available: more }, web: { type: "search", results } };
}

export async function fakeBrave(behaviour: Behaviour): Promise<{ url: string; calls: BraveCall[]; close: () => Promise<void> }> {
  const calls: BraveCall[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? "/", "http://x");
    const call: BraveCall = { path: u.pathname, params: Object.fromEntries(u.searchParams), token: req.headers["x-subscription-token"] as string | undefined };
    calls.push(call);
    const b = behaviour(call, calls.length);
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(b.status, { "content-type": "application/json", ...(b.headers ?? {}) });
      res.end(b.raw ?? (b.body === undefined ? "" : JSON.stringify(b.body)));
    };
    if (b.delayMs) setTimeout(send, b.delayMs);
    else send();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
