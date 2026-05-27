/** Local benchmark harness for generated CRG fixture repos. */

import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { buildGraphForContext } from "../commands/build";
import { getDatabasePath } from "../commands/status";
import { buildReviewContext } from "../context/reviewContext";
import { initializeGraphSchema } from "../graph/schema";
import { GraphStore } from "../graph/store";
import { enableRepoConfig, loadRepoConfig } from "../repo/config";
import { identifyRepo } from "../repo/identify";
import { openSqliteAdapter } from "../sqlite/adapter";

/** Supported generated benchmark fixture sizes. */
export type BenchmarkSize = "small" | "medium" | "large";

/** Single benchmark measurement emitted as stable JSON. */
export interface BenchmarkResult {
  size: BenchmarkSize;
  files: number;
  fullBuildDurationMs: number;
  incrementalDurationMs: number;
  dbSizeBytes: number;
  contextChars: number;
  truncationCount: number;
  nodes: number;
  edges: number;
}

const SIZE_FILES: Record<BenchmarkSize, number> = { small: 8, medium: 40, large: 120 };

/** Run generated fixture benchmarks and return machine-readable results. */
export async function runBenchmarks(
  sizes: BenchmarkSize[] = ["small", "medium"],
): Promise<BenchmarkResult[]> {
  const results: BenchmarkResult[] = [];
  for (const size of sizes) {
    const repoRoot = await createFixtureRepo(size);
    try {
      const identity = await identifyRepo(repoRoot);
      await enableRepoConfig(identity);
      const dbPath = getDatabasePath(repoRoot);
      await mkdir(join(repoRoot, ".pi", "code-review-graph"), { recursive: true });
      const initAdapter = await openSqliteAdapter(dbPath);
      try {
        initializeGraphSchema(initAdapter);
      } finally {
        initAdapter.close();
      }
      const ctx = createBenchmarkCommandContext(repoRoot);
      const full = await buildGraphForContext(ctx, "full");
      await writeFile(join(repoRoot, "src", "module-0.ts"), renderModule(0, true));
      await $`git -C ${repoRoot} add src/module-0.ts`.quiet();
      const incremental = await buildGraphForContext(ctx, "incremental");
      const dbStat = await stat(dbPath);
      const adapter = await openSqliteAdapter(dbPath);
      try {
        initializeGraphSchema(adapter);
        const store = new GraphStore(adapter);
        const loaded = await loadRepoConfig(repoRoot);
        const reviewContext = await buildReviewContext({
          repoRoot,
          store,
          config: loaded.config,
          focusPaths: ["src/module-0.ts"],
        });
        const stats = store.getStats();
        results.push({
          size,
          files: SIZE_FILES[size],
          fullBuildDurationMs: full.durationMs,
          incrementalDurationMs: incremental.durationMs,
          dbSizeBytes: dbStat.size,
          contextChars: reviewContext.text.length,
          truncationCount: reviewContext.truncated ? 1 : 0,
          nodes: stats.nodeCount,
          edges: stats.edgeCount,
        });
      } finally {
        adapter.close();
      }
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  }
  return results;
}

async function createFixtureRepo(size: BenchmarkSize): Promise<string> {
  const repoRoot = await mkdtemp(join(tmpdir(), `crg-bench-${size}-`));
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(join(repoRoot, "package.json"), JSON.stringify({ type: "module" }, null, 2));
  for (let index = 0; index < SIZE_FILES[size]; index += 1) {
    await writeFile(join(repoRoot, "src", `module-${index}.ts`), renderModule(index, false));
  }
  await writeFile(join(repoRoot, "src", "module-0.test.ts"), renderTestModule());
  await $`git -C ${repoRoot} init`.quiet();
  await $`git -C ${repoRoot} add .`.quiet();
  await $`git -C ${repoRoot} -c user.email=crg@example.test -c user.name=CRG commit -m init`.quiet();
  return repoRoot;
}

function renderModule(index: number, changed: boolean): string {
  const next = index === 0 ? 1 : index - 1;
  const importLine = index === 0 ? "" : `import { value${next} } from "./module-${next}";\n`;
  return `${importLine}export interface Shape${index} { value: number }\nexport function value${index}(input: number): number {\n  return input + ${index}${index === 0 ? "" : ` + value${next}(1)`};\n}\nexport function apiHandler${index}(token: string): Shape${index} {\n  return { value: value${index}(token.length) + ${changed ? 2 : 1} };\n}\n`;
}

function renderTestModule(): string {
  return `import { apiHandler0 } from "./module-0";\ntest("apiHandler0", () => {\n  if (apiHandler0("token").value <= 0) throw new Error("bad");\n});\n`;
}

function createBenchmarkCommandContext(cwd: string) {
  return {
    cwd,
    ui: {
      notify: () => undefined,
      setStatus: () => undefined,
      setWidget: () => undefined,
    },
  };
}
