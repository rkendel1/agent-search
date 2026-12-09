#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { ProviderResult, WebSearchProvider } from "./contract.js";
import { canonicalUrl } from "./rank.js";
import { runBenchmark, validateCorpus, type BenchCorpus, type BenchSummary } from "./bench.js";
import { BRAVE_DESCRIPTOR, BRAVE_TERMS_VERSION, braveProvider } from "./providers/brave.js";

/**
 * Benchmark runner.
 *
 *   node dist/src/bench-cli.js --corpus <file> --mode fixture [--out <file>]
 *   node dist/src/bench-cli.js --corpus <file> --mode brave   [--out <file>]
 *
 * fixture: a SYNTHETIC provider derived from the corpus itself. It checks that the harness,
 *   gateway and ranking run end to end and that the metrics move the right way. Its scores
 *   say NOTHING about search quality: the synthetic provider is built to hit known targets.
 *
 * brave: live calls with the operator's own Brave subscription. Refused unless
 *   APPPORT_SEARCH_BENCH_LIVE=1, APPPORT_SEARCH_WEB_TERMS_ACK=<terms version> and
 *   APPPORT_SEARCH_BRAVE_API_KEY are set. The operator is responsible for confirming that
 *   benchmarking is within their agreement (Brave's terms restrict storing results and using
 *   them to "benchmark" AI models). Results are scored in memory; the output holds numbers only.
 */

function fixtureProvider(corpus: BenchCorpus): WebSearchProvider {
  const byQ = new Map(corpus.queries.map((q) => [q.q, q]));
  return {
    descriptor: { ...BRAVE_DESCRIPTOR, id: "synthetic-fixture", name: "Synthetic fixture (harness check only)", retention: { ...BRAVE_DESCRIPTOR.retention } },
    async search(query) {
      const q = byQ.get(query.q);
      if (!q) throw new Error("fixture provider: query not in corpus");
      // Deterministic pattern: judged target, two unjudged pages, a tracking-param duplicate of
      // the target, the next judged target, then unjudged filler; every third result has no date.
      const results: ProviderResult[] = [];
      const push = (url: string, i: number) => {
        const r: ProviderResult = { url: canonicalUrl(url)!, providerUrl: url, domain: new URL(url).hostname, rank: results.length + 1, title: i % 4 === 3 ? undefined : `Synthetic ${i}`, snippet: `Synthetic text for ${q.id}`, original: {} } as ProviderResult;
        if (i % 3 !== 2) r.published = { value: "2026-12-01", iso: "2026-12-01T00:00:00.000Z" };
        if (r.title === undefined) delete r.title;
        results.push(r);
      };
      const judged = q.judgments.map((j) => j.prefix);
      let n = 0;
      push(judged[0]!, n++);
      push(`https://unjudged-a.invalid/${q.id}`, n++);
      push(`https://unjudged-b.invalid/${q.id}`, n++);
      push(`${judged[0]!}${judged[0]!.includes("?") ? "&" : "?"}utm_source=bench`, n++);
      if (judged[1]) push(judged[1], n++);
      while (results.length < query.limit) push(`https://filler${n}.invalid/${q.id}`, n++);
      return { results: results.slice(0, query.limit), retrievedAt: new Date().toISOString(), moreAvailable: false, warnings: [], usage: { requests: 1 } };
    },
  };
}

function print(s: BenchSummary): string {
  const lines = [
    `corpus ${s.corpus.version} (${s.corpus.queries} queries, judged by ${s.corpus.judgedBy} on ${s.corpus.judgedAt})`,
    `provider ${s.provider.name} [${s.provider.mode}] at ${s.ranAt}`,
    `errors ${s.errors}/${s.queries} (rate ${s.errorRate})`,
    `P@5 ${s.mean.precisionAt5}  P@10 ${s.mean.precisionAt10}  R@10 ${s.mean.recallAt10}  MRR ${s.mean.reciprocalRank}  nDCG@10 ${s.mean.ndcgAt10}`,
    `duplicates ${s.mean.duplicateRate}  diversity ${s.mean.domainDiversity}  dated ${s.mean.publishedKnownRate}  fresh ${s.mean.freshRate ?? "n/a"}`,
    `missing title ${s.mean.missingTitleRate}  missing snippet ${s.mean.missingSnippetRate}`,
    `latency p50 ${s.latencyMs.p50} ms  p95 ${s.latencyMs.p95} ms  max ${s.latencyMs.max} ms  cost/query ${s.costPerQueryUsd ?? "n/a"} USD`,
  ];
  for (const [cat, c] of Object.entries(s.byCategory)) lines.push(`  ${cat.padEnd(15)} n=${c.queries}  P@5 ${c.precisionAt5}  MRR ${c.reciprocalRank}  nDCG@10 ${c.ndcgAt10}`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { corpus: { type: "string" }, mode: { type: "string", default: "fixture" }, out: { type: "string" }, json: { type: "boolean", default: false } } });
  if (!values.corpus) {
    process.stderr.write("usage: bench-cli --corpus <file> --mode fixture|brave [--out <file>] [--json]\n");
    return 2;
  }
  const corpus = validateCorpus(JSON.parse(await readFile(values.corpus, "utf8")));
  let provider: WebSearchProvider;
  let gateway: Parameters<typeof runBenchmark>[2]["gateway"];
  if (values.mode === "fixture") {
    provider = fixtureProvider(corpus);
    gateway = { ratePerSecond: 1000, concurrency: 1 };
  } else if (values.mode === "brave") {
    const env = process.env;
    if (env.APPPORT_SEARCH_BENCH_LIVE !== "1") return refuse("set APPPORT_SEARCH_BENCH_LIVE=1 to make live provider calls");
    if (env.APPPORT_SEARCH_WEB_TERMS_ACK !== BRAVE_TERMS_VERSION) return refuse(`set APPPORT_SEARCH_WEB_TERMS_ACK=${BRAVE_TERMS_VERSION} after reading the provider terms`);
    if (!env.APPPORT_SEARCH_BRAVE_API_KEY) return refuse("set APPPORT_SEARCH_BRAVE_API_KEY (the operator's own subscription)");
    provider = braveProvider({ apiKey: env.APPPORT_SEARCH_BRAVE_API_KEY });
    gateway = { ratePerSecond: 1, concurrency: 1, priceUsdPerRequest: 0.005 };
  } else {
    return refuse(`unknown mode ${values.mode}`);
  }
  const summary = await runBenchmark(corpus, provider, { mode: values.mode!, gateway });
  const text = values.json ? JSON.stringify(summary, null, 2) : print(summary);
  if (values.out) await writeFile(values.out, JSON.stringify(summary, null, 2) + "\n");
  process.stdout.write(text + "\n");
  return 0;
}

function refuse(msg: string): number {
  process.stderr.write(`bench: ${msg}\n`);
  return 2;
}

main().then((code) => process.exit(code), (e: Error) => {
  process.stderr.write(`bench: ${e.message}\n`);
  process.exit(1);
});
