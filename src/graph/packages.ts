/**
 * Monorepo package boundary extraction and graph aggregation helpers.
 */

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GraphEdgeRecord, GraphNodeRecord, GraphStore } from "./store";

/** Package boundary discovered from package metadata. */
export interface PackageBoundaryRecord {
  name: string;
  root: string;
  packageJsonPath: string;
  entrypoints: string[];
}

/** Cross-package dependency summary for impact/risk contexts. */
export interface PackageDependencyStats {
  packageName: string;
  fanIn: number;
  fanOut: number;
  dependents: string[];
  dependencies: string[];
}

interface PackageJsonShape {
  name?: unknown;
  main?: unknown;
  module?: unknown;
  types?: unknown;
  typings?: unknown;
  exports?: unknown;
  workspaces?: unknown;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", ".pi"]);
const SOURCE_ENTRY_SUFFIXES = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

/** Discover package boundaries from package.json files, including workspace children. */
export async function discoverPackageBoundaries(
  repoRoot: string,
): Promise<PackageBoundaryRecord[]> {
  const packageJsonPaths = await findPackageJsonFiles(repoRoot, "");
  const boundaries: PackageBoundaryRecord[] = [];

  for (const packageJsonPath of packageJsonPaths) {
    const absolutePath = join(repoRoot, packageJsonPath);
    const parsed = await readPackageJson(absolutePath);
    if (!parsed) continue;

    const root = dirname(packageJsonPath).replace(/\\/gu, "/");
    const normalizedRoot = root === "." ? "" : root;
    const name =
      typeof parsed.name === "string" && parsed.name.trim()
        ? parsed.name
        : normalizedRoot || "root";
    boundaries.push({
      name,
      root: normalizedRoot,
      packageJsonPath,
      entrypoints: entrypointCandidates(parsed, normalizedRoot),
    });
  }

  return boundaries.sort((left, right) => left.root.localeCompare(right.root));
}

/** Rebuild package nodes plus package-level dependency/export edges from file-level graph. */
export async function rebuildPackageBoundaryGraph(
  repoRoot: string,
  store: GraphStore,
): Promise<void> {
  const boundaries = await discoverPackageBoundaries(repoRoot);
  const now = Date.now();
  store.clearPackageBoundaryData();
  for (const boundary of boundaries) {
    store.upsertNode(packageNode(boundary, now));
    for (const entrypoint of boundary.entrypoints) {
      store.upsertEdge({
        kind: "EXPORTS",
        sourceQualified: packageQualifiedName(boundary),
        targetQualified: entrypoint,
        filePath: boundary.packageJsonPath,
        line: 1,
        confidence: 0.8,
        confidenceTier: "INFERRED",
        extraJson: JSON.stringify({ entrypoint: true }),
        updatedAt: now,
      });
    }
  }

  const importEdges = store.getEdgesByKind("IMPORTS_FROM");
  const packageEdges = new Map<string, GraphEdgeRecord>();
  for (const edge of importEdges) {
    const sourcePackage = findBoundaryForPath(boundaries, edge.filePath);
    const targetPackage = findBoundaryForPath(boundaries, edge.targetQualified);
    if (!sourcePackage || !targetPackage || sourcePackage.name === targetPackage.name) continue;

    const key = `${sourcePackage.name}\u0000${targetPackage.name}`;
    packageEdges.set(key, {
      kind: "DEPENDS_ON",
      sourceQualified: packageQualifiedName(sourcePackage),
      targetQualified: packageQualifiedName(targetPackage),
      filePath: edge.filePath,
      line: edge.line,
      confidence: Math.min(edge.confidence, 0.9),
      confidenceTier: edge.confidenceTier === "EXTRACTED" ? "INFERRED" : edge.confidenceTier,
      extraJson: JSON.stringify({ sourceFile: edge.filePath, targetFile: edge.targetQualified }),
      updatedAt: now,
    });
  }

  for (const edge of packageEdges.values()) {
    store.upsertEdge(edge);
  }
}

/** Return cross-package fan-in/out stats from stored package dependency edges. */
export function getPackageDependencyStats(store: GraphStore, limit = 20): PackageDependencyStats[] {
  const edges = store.getEdgesByKind("DEPENDS_ON");
  const stats = new Map<string, { fanIn: Set<string>; fanOut: Set<string> }>();
  for (const edge of edges) {
    const source = edge.sourceQualified.replace(/^package:/u, "");
    const target = edge.targetQualified.replace(/^package:/u, "");
    if (!stats.has(source)) stats.set(source, { fanIn: new Set(), fanOut: new Set() });
    if (!stats.has(target)) stats.set(target, { fanIn: new Set(), fanOut: new Set() });
    stats.get(source)?.fanOut.add(target);
    stats.get(target)?.fanIn.add(source);
  }

  return [...stats.entries()]
    .map(([packageName, value]) => ({
      packageName,
      fanIn: value.fanIn.size,
      fanOut: value.fanOut.size,
      dependents: [...value.fanIn].sort(),
      dependencies: [...value.fanOut].sort(),
    }))
    .sort(
      (left, right) =>
        right.fanIn + right.fanOut - (left.fanIn + left.fanOut) ||
        left.packageName.localeCompare(right.packageName),
    )
    .slice(0, Math.max(1, Math.min(100, limit)));
}

function packageNode(boundary: PackageBoundaryRecord, updatedAt: number): GraphNodeRecord {
  return {
    kind: "Package",
    name: boundary.name,
    qualifiedName: packageQualifiedName(boundary),
    filePath: boundary.packageJsonPath,
    lineStart: 1,
    lineEnd: 1,
    language: "json",
    parentName: null,
    params: null,
    returnType: null,
    isTest: false,
    fileHash: null,
    extraJson: JSON.stringify({ packageRoot: boundary.root, entrypoints: boundary.entrypoints }),
    updatedAt,
  };
}

function packageQualifiedName(boundary: PackageBoundaryRecord): string {
  return `package:${boundary.name}`;
}

function findBoundaryForPath(
  boundaries: PackageBoundaryRecord[],
  filePath: string,
): PackageBoundaryRecord | undefined {
  return [...boundaries]
    .sort((left, right) => right.root.length - left.root.length)
    .find(
      (boundary) =>
        boundary.root === "" ||
        filePath === boundary.root ||
        filePath.startsWith(`${boundary.root}/`),
    );
}

async function findPackageJsonFiles(repoRoot: string, relativeDir: string): Promise<string[]> {
  const absoluteDir = join(repoRoot, relativeDir);
  const entries = await readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      paths.push(...(await findPackageJsonFiles(repoRoot, join(relativeDir, entry.name))));
      continue;
    }
    if (entry.isFile() && entry.name === "package.json") {
      paths.push(join(relativeDir, entry.name).replace(/\\/gu, "/"));
    }
  }
  return paths;
}

async function readPackageJson(path: string): Promise<PackageJsonShape | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as PackageJsonShape;
  } catch {
    return undefined;
  }
}

function entrypointCandidates(parsed: PackageJsonShape, root: string): string[] {
  const values = new Set<string>();
  for (const value of [parsed.main, parsed.module, parsed.types, parsed.typings]) {
    if (typeof value === "string") values.add(value);
  }
  collectExports(parsed.exports, values);
  if (values.size === 0) values.add("index");

  return [...values]
    .flatMap((value) => normalizeEntrypoint(root, value))
    .sort((left, right) => left.localeCompare(right));
}

function collectExports(value: unknown, values: Set<string>): void {
  if (typeof value === "string") {
    values.add(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const nested of Object.values(value as Record<string, unknown>)) {
    collectExports(nested, values);
  }
}

function normalizeEntrypoint(root: string, value: string): string[] {
  const clean = value.replace(/^\.\//u, "").replace(/\\/gu, "/");
  const joined = root ? `${root}/${clean}` : clean;
  if (SOURCE_ENTRY_SUFFIXES.some((suffix) => joined.endsWith(suffix))) return [joined];
  return SOURCE_ENTRY_SUFFIXES.map((suffix) => `${joined}${suffix}`);
}
