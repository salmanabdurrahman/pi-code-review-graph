/** CLI entrypoint for generated CRG benchmark fixtures. */

import { type BenchmarkSize, runBenchmarks } from "../src/benchmark/harness";

const allowed = new Set<BenchmarkSize>(["small", "medium", "large"]);
const requested = process.argv
  .slice(2)
  .filter((arg): arg is BenchmarkSize => allowed.has(arg as BenchmarkSize));
const results = await runBenchmarks(requested.length ? requested : ["small", "medium"]);

process.stdout.write(
  `${JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2)}\n`,
);
