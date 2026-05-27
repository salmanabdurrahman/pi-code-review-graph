/**
 * Monorepo package boundary graph tests.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { rebuildPackageBoundaryGraph } from "../src/graph/packages";
import { scoreRisks } from "../src/graph/risk";
import { initializeGraphSchema } from "../src/graph/schema";
import { type GraphEdgeRecord, type GraphNodeRecord, GraphStore } from "../src/graph/store";
import { openSqliteAdapter } from "../src/sqlite/adapter";

const tempRoots: string[] = [];
const now = Date.now();

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await Bun.$`rm -rf ${root}`;
  }
});

test("rebuildPackageBoundaryGraph creates package nodes and cross-package dependency edges", async () => {
  const repoRoot = await makeTempRepo();
  await writePackage(repoRoot, "package.json", { name: "root", workspaces: ["packages/*"] });
  await writePackage(repoRoot, "packages/app/package.json", {
    name: "@repo/app",
    dependencies: { "@repo/core": "workspace:*" },
  });
  await writePackage(repoRoot, "packages/core/package.json", {
    name: "@repo/core",
    exports: { ".": "./src/index.ts" },
  });

  const store = await createStore();
  store.storeFileBatch(
    "packages/app/src/main.ts",
    [node("packages/app/src/main.ts", "File", "packages/app/src/main.ts")],
    [
      edge(
        "IMPORTS_FROM",
        "packages/app/src/main.ts",
        "packages/core/src/index.ts",
        "packages/app/src/main.ts",
      ),
    ],
  );
  store.storeFileBatch(
    "packages/core/src/index.ts",
    [node("packages/core/src/index.ts", "File", "packages/core/src/index.ts")],
    [],
  );

  await rebuildPackageBoundaryGraph(repoRoot, store);

  expect(store.searchNodes("@repo/app", 10).some((item) => item.kind === "Package")).toBe(true);
  expect(store.searchNodes("@repo/core", 10).some((item) => item.kind === "Package")).toBe(true);
  expect(
    store
      .getEdgesByKind("DEPENDS_ON")
      .some(
        (item) =>
          item.sourceQualified === "package:@repo/app" &&
          item.targetQualified === "package:@repo/core",
      ),
  ).toBe(true);
  expect(
    store
      .getEdgesBySource("package:@repo/core")
      .some(
        (item) => item.kind === "EXPORTS" && item.targetQualified === "packages/core/src/index.ts",
      ),
  ).toBe(true);

  const publicEntrypoint = store.getNodeByQualifiedName("packages/core/src/index.ts");
  const internalNode = node(
    "packages/core/src/internal.ts",
    "File",
    "packages/core/src/internal.ts",
  );
  if (!publicEntrypoint) throw new Error("public entrypoint missing");
  const risks = scoreRisks(store, [internalNode, publicEntrypoint]);
  expect(risks[0]?.node.qualifiedName).toBe("packages/core/src/index.ts");
  expect(risks[0]?.reasons).toContain("public package entrypoint");
});

async function makeTempRepo(): Promise<string> {
  const root = await Bun.$`mktemp -d`.text();
  const trimmed = root.trim();
  tempRoots.push(trimmed);
  return trimmed;
}

async function writePackage(repoRoot: string, path: string, data: unknown): Promise<void> {
  await mkdir(dirname(join(repoRoot, path)), { recursive: true });
  await writeFile(join(repoRoot, path), `${JSON.stringify(data, null, 2)}\n`);
}

async function createStore(): Promise<GraphStore> {
  const adapter = await openSqliteAdapter(":memory:");
  initializeGraphSchema(adapter);
  return new GraphStore(adapter);
}

function node(qualifiedName: string, kind: string, filePath: string): GraphNodeRecord {
  return {
    kind,
    name: qualifiedName.split("/").at(-1) ?? qualifiedName,
    qualifiedName,
    filePath,
    lineStart: 1,
    lineEnd: 1,
    language: "ts",
    parentName: null,
    params: null,
    returnType: null,
    isTest: false,
    fileHash: "hash",
    extraJson: "{}",
    updatedAt: now,
  };
}

function edge(
  kind: string,
  sourceQualified: string,
  targetQualified: string,
  filePath: string,
): GraphEdgeRecord {
  return {
    kind,
    sourceQualified,
    targetQualified,
    filePath,
    line: 1,
    confidence: 1,
    confidenceTier: "EXTRACTED",
    extraJson: "{}",
    updatedAt: now,
  };
}
