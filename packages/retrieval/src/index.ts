import type { NetworkAdapter, RetrievalNetwork, RetrievalRequest, RetrievalResult } from "./types.js";

export * from "./types.js";
export { DestinationPolicy, systemResolver, type DestinationPolicyOptions, type ResolvedAddress, type Resolver } from "./destination.js";
export { DEFAULT_LIMITS, WEB_ADAPTER_VERSION, WebNetworkAdapter, acceptsMediaType, type WebAdapterOptions } from "./web.js";

/**
 * Routes each request to the adapter for its network. A network with no adapter
 * (Tor and private networks today) fails explicitly with `network-unavailable`;
 * nothing falls back to another network.
 */
export class Retriever {
  readonly #adapters = new Map<RetrievalNetwork, NetworkAdapter>();

  constructor(adapters: readonly NetworkAdapter[]) {
    for (const a of adapters) {
      if (this.#adapters.has(a.network)) throw new Error(`two adapters for network ${a.network}`);
      this.#adapters.set(a.network, a);
    }
  }

  async retrieve(request: RetrievalRequest): Promise<RetrievalResult> {
    const adapter = this.#adapters.get(request.network);
    if (adapter) return adapter.retrieve(request);
    const now = new Date().toISOString();
    return {
      ok: false,
      category: "network-unavailable",
      message: `no retrieval adapter is configured for network ${request.network}`,
      requestedUrl: request.url,
      url: request.url,
      network: request.network,
      redirects: [],
      startedAt: now,
      completedAt: now,
      durationMs: 0,
      adapter: { id: "none", version: "0" },
    };
  }
}

/** Decode a successful body as text using its declared charset (UTF-8 by default). Invalid bytes are replaced, never executed. */
export function bodyText(body: Uint8Array, charset?: string): string {
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: false }).decode(body);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(body);
  }
}
