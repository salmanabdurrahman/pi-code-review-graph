/**
 * Lightweight opt-in parser for first non-TS languages.
 *
 * This is intentionally heuristic while Tree-sitter WebAssembly remains under
 * runtime evaluation. Edges use HEURISTIC confidence so review/risk code can
 * separate them from TypeScript AST-derived graph data.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { RepoSourceFile } from "../repo/files";
import type { ParsedSourceFile } from "./adapter";

/** Shared context for heuristic parsers. */
export interface HeuristicParserContext {
  repoRoot: string;
}

/** Create context for heuristic parser adapters. */
export async function createHeuristicParserContext(
  repoRoot: string,
): Promise<HeuristicParserContext> {
  return { repoRoot };
}

/** Parse Python, Go, or Rust file with bounded declaration/import heuristics. */
export async function parseHeuristicFile(
  source: RepoSourceFile,
  _context: unknown,
  language: "python" | "go" | "rust",
): Promise<ParsedSourceFile> {
  const content = await readFile(source.absolutePath, "utf8");
  const fileHash = createHash("sha256").update(content).digest("hex");
  const now = Date.now();
  const lines = content.split(/\r?\n/u);
  const nodes: GraphNodeRecord[] = [
    {
      kind: "File",
      name: source.relativePath.split("/").at(-1) ?? source.relativePath,
      qualifiedName: source.relativePath,
      filePath: source.relativePath,
      lineStart: 1,
      lineEnd: Math.max(lines.length, 1),
      language,
      parentName: null,
      params: null,
      returnType: null,
      isTest: isTestPath(source.relativePath),
      fileHash,
      extraJson: JSON.stringify({ parser: "heuristic" }),
      updatedAt: now,
    },
  ];
  const edges: GraphEdgeRecord[] = [];

  for (const match of extractDeclarations(lines, language)) {
    const qualifiedName = `${source.relativePath}#${match.name}`;
    nodes.push({
      kind: match.kind,
      name: match.name,
      qualifiedName,
      filePath: source.relativePath,
      lineStart: match.line,
      lineEnd: match.line,
      language,
      parentName: source.relativePath,
      params: null,
      returnType: null,
      isTest:
        isTestPath(source.relativePath) || /^test_/u.test(match.name) || /_test$/u.test(match.name),
      fileHash,
      extraJson: JSON.stringify({ parser: "heuristic" }),
      updatedAt: now,
    });
    edges.push({
      kind: "CONTAINS",
      sourceQualified: source.relativePath,
      targetQualified: qualifiedName,
      filePath: source.relativePath,
      line: match.line,
      confidence: 0.55,
      confidenceTier: "HEURISTIC",
      extraJson: "{}",
      updatedAt: now,
    });
  }

  for (const imported of extractImports(lines, language)) {
    edges.push({
      kind: "IMPORTS_FROM",
      sourceQualified: source.relativePath,
      targetQualified: imported.target,
      filePath: source.relativePath,
      line: imported.line,
      confidence: 0.5,
      confidenceTier: "HEURISTIC",
      extraJson: JSON.stringify({ unresolved: true }),
      updatedAt: now,
    });
  }

  return { filePath: source.relativePath, fileHash, nodes, edges, exportedNames: [] };
}

function extractDeclarations(
  lines: string[],
  language: string,
): Array<{ kind: "Function" | "Class" | "Type"; name: string; line: number }> {
  const results: Array<{ kind: "Function" | "Class" | "Type"; name: string; line: number }> = [];
  const patterns =
    language === "python"
      ? [
          [/^\s*def\s+([A-Za-z_]\w*)\s*\(/u, "Function"],
          [/^\s*class\s+([A-Za-z_]\w*)\b/u, "Class"],
        ]
      : language === "go"
        ? [
            [/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/u, "Function"],
            [/^\s*type\s+([A-Za-z_]\w*)\b/u, "Type"],
          ]
        : [
            [/^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)\s*\(/u, "Function"],
            [/^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)\b/u, "Type"],
          ];

  lines.forEach((line, index) => {
    for (const [pattern, kind] of patterns as Array<[RegExp, "Function" | "Class" | "Type"]>) {
      const match = pattern.exec(line);
      if (match?.[1]) {
        results.push({ kind, name: match[1], line: index + 1 });
      }
    }
  });
  return results;
}

function extractImports(
  lines: string[],
  language: string,
): Array<{ target: string; line: number }> {
  const results: Array<{ target: string; line: number }> = [];
  const patterns =
    language === "python"
      ? [/^\s*import\s+([\w.]+)/u, /^\s*from\s+([\w.]+)\s+import\s+/u]
      : language === "go"
        ? [/^\s*import\s+"([^"]+)"/u]
        : [/^\s*use\s+([^;]+);/u, /^\s*(?:pub\s+)?mod\s+([A-Za-z_]\w*)\s*;/u];

  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (match?.[1]) {
        results.push({ target: match[1], line: index + 1 });
      }
    }
  });
  return results;
}

function isTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__)(\/|$)|(_test|\.test|\.spec)\./u.test(path);
}
