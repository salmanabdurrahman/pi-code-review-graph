/**
 * Rust AST parser backed by Tree-sitter WebAssembly.
 *
 * The parser loads only the Rust grammar WASM asset packaged with this project.
 * It avoids native Node bindings and keeps Rust support independent from local
 * Rust toolchains while preserving AST-grade extraction for review graph data.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Language, Parser, type Node as SyntaxNode } from "web-tree-sitter";
import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { RepoSourceFile } from "../repo/files";
import type { ParsedSourceFile } from "./adapter";

const MAX_TREE_SITTER_DEPTH = 256;

/** Context for Rust Tree-sitter parsing. */
export interface RustTreeSitterParserContext {
  repoRoot: string;
  parser: Parser;
}

interface RustDeclaration {
  kind: "Function" | "Method" | "Type" | "Test";
  name: string;
  lineStart: number;
  lineEnd: number;
  parentName: string | null;
  params: string | null;
  isTest: boolean;
}

interface RustCall {
  source: string | null;
  target: string;
  line: number;
}

let parserInitPromise: Promise<void> | null = null;

/** Create Rust parser context and load the bundled Tree-sitter Rust WASM grammar. */
export async function createRustTreeSitterParserContext(
  repoRoot: string,
): Promise<RustTreeSitterParserContext> {
  if (process.env.CRG_DISABLE_RUST_TREE_SITTER === "1") {
    throw new Error(
      "Rust Tree-sitter parser disabled by CRG_DISABLE_RUST_TREE_SITTER. Keep Rust feature flag disabled or package the Rust WASM grammar.",
    );
  }
  if (!parserInitPromise) {
    parserInitPromise = Parser.init();
  }
  await parserInitPromise;

  const parser = new Parser();
  const wasmPath = fileURLToPath(new URL("./assets/tree-sitter-rust.wasm", import.meta.url));
  const language = await Language.load(wasmPath);
  parser.setLanguage(language);
  return { repoRoot, parser };
}

/** Parse Rust source with Tree-sitter and convert syntax facts to graph records. */
export async function parseRustTreeSitterFile(
  source: RepoSourceFile,
  context: RustTreeSitterParserContext,
): Promise<ParsedSourceFile> {
  const content = await readFile(source.absolutePath, "utf8");
  const fileHash = createHash("sha256").update(content).digest("hex");
  const lines = content.split(/\r?\n/u);
  const tree = context.parser.parse(content);
  if (!tree) {
    throw new Error(`Rust Tree-sitter parser returned no tree for ${source.relativePath}.`);
  }
  const root = tree.rootNode;
  const now = Date.now();
  const isFileTest = isRustTestPath(source.relativePath);
  const declarations: RustDeclaration[] = [];
  const calls: RustCall[] = [];

  collectRustFacts(root, declarations, calls, []);

  const declarationNames = new Set(declarations.map((declaration) => declaration.name));
  const nodes: GraphNodeRecord[] = [
    {
      kind: "File",
      name: source.relativePath.split("/").at(-1) ?? source.relativePath,
      qualifiedName: source.relativePath,
      filePath: source.relativePath,
      lineStart: 1,
      lineEnd: Math.max(lines.length, 1),
      language: "rust",
      parentName: null,
      params: null,
      returnType: null,
      isTest: isFileTest,
      fileHash,
      extraJson: JSON.stringify({
        parser: "tree-sitter-rust-wasm",
        docs: "https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md",
      }),
      updatedAt: now,
    },
  ];
  const edges: GraphEdgeRecord[] = [];

  for (const declaration of declarations) {
    const qualifiedName = `${source.relativePath}#${declaration.name}`;
    nodes.push({
      kind: declaration.isTest ? "Test" : declaration.kind,
      name: declaration.name,
      qualifiedName,
      filePath: source.relativePath,
      lineStart: declaration.lineStart,
      lineEnd: declaration.lineEnd,
      language: "rust",
      parentName: declaration.parentName
        ? `${source.relativePath}#${declaration.parentName}`
        : source.relativePath,
      params: declaration.params,
      returnType: null,
      isTest: isFileTest || declaration.isTest,
      fileHash,
      extraJson: JSON.stringify({ parser: "tree-sitter-rust-wasm" }),
      updatedAt: now,
    });
    edges.push(
      edge(
        "CONTAINS",
        declaration.parentName
          ? `${source.relativePath}#${declaration.parentName}`
          : source.relativePath,
        qualifiedName,
        source.relativePath,
        declaration.lineStart,
        1,
        "AST",
        {},
      ),
    );
  }

  for (const imported of collectRustImports(root)) {
    edges.push(
      edge(
        "IMPORTS_FROM",
        source.relativePath,
        imported.target,
        source.relativePath,
        imported.line,
        1,
        "AST",
        {
          parser: "tree-sitter-rust-wasm",
        },
      ),
    );
  }

  for (const call of calls) {
    const sourceQualified = call.source
      ? `${source.relativePath}#${call.source}`
      : source.relativePath;
    const resolved = declarationNames.has(call.target);
    const targetQualified = resolved ? `${source.relativePath}#${call.target}` : call.target;
    edges.push(
      edge(
        "CALLS",
        sourceQualified,
        targetQualified,
        source.relativePath,
        call.line,
        resolved ? 0.95 : 0.8,
        resolved ? "AST" : "HEURISTIC",
        { parser: "tree-sitter-rust-wasm" },
      ),
    );
  }

  for (const call of calls) {
    if (call.source && isRustTestName(call.source) && declarationNames.has(call.target)) {
      edges.push(
        edge(
          "TESTED_BY",
          `${source.relativePath}#${call.target}`,
          `${source.relativePath}#${call.source}`,
          source.relativePath,
          call.line,
          0.75,
          "HEURISTIC",
          { parser: "tree-sitter-rust-wasm" },
        ),
      );
    }
  }

  return {
    filePath: source.relativePath,
    fileHash,
    nodes,
    edges,
    exportedNames: [...declarationNames],
  };
}

function collectRustFacts(
  node: SyntaxNode,
  declarations: RustDeclaration[],
  calls: RustCall[],
  stack: RustDeclaration[],
  depth = 0,
): void {
  if (depth > MAX_TREE_SITTER_DEPTH) {
    return;
  }
  const declaration = declarationFromNode(node, stack.at(-1) ?? null);
  const nextStack = declaration ? [...stack, declaration] : stack;
  if (declaration) {
    declarations.push(declaration);
  }

  if (node.type === "call_expression") {
    const target = callTargetName(node);
    if (target) {
      calls.push({ source: stack.at(-1)?.name ?? null, target, line: node.startPosition.row + 1 });
    }
  }

  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    if (child) collectRustFacts(child, declarations, calls, nextStack, depth + 1);
  }
}

function declarationFromNode(
  node: SyntaxNode,
  parent: RustDeclaration | null,
): RustDeclaration | null {
  if (!["function_item", "struct_item", "enum_item", "trait_item"].includes(node.type)) return null;
  const nameNode = node.childForFieldName("name");
  if (!nameNode) return null;

  const name = nameNode.text;
  const isTest = hasTestAttribute(node) || isRustTestName(name);
  return {
    kind:
      node.type === "function_item" ? (parent?.kind === "Type" ? "Method" : "Function") : "Type",
    name,
    lineStart: node.startPosition.row + 1,
    lineEnd: node.endPosition.row + 1,
    parentName: parent?.name ?? null,
    params: paramsForNode(node),
    isTest,
  };
}

function collectRustImports(root: SyntaxNode): Array<{ target: string; line: number }> {
  const imports: Array<{ target: string; line: number }> = [];
  visit(root, (node) => {
    if (node.type === "use_declaration") {
      const text = node.text
        .replace(/^\s*use\s+/u, "")
        .replace(/;\s*$/u, "")
        .trim();
      if (text) imports.push({ target: text, line: node.startPosition.row + 1 });
    }
    if (node.type === "mod_item") {
      const nameNode = node.childForFieldName("name");
      if (nameNode) imports.push({ target: nameNode.text, line: node.startPosition.row + 1 });
    }
  });
  return imports;
}

function visit(node: SyntaxNode, callback: (node: SyntaxNode) => void, depth = 0): void {
  if (depth > MAX_TREE_SITTER_DEPTH) {
    return;
  }
  callback(node);
  for (let index = 0; index < node.childCount; index += 1) {
    const child = node.child(index);
    if (child) visit(child, callback, depth + 1);
  }
}

function paramsForNode(node: SyntaxNode): string | null {
  const params = node.childForFieldName("parameters");
  return params?.text ?? null;
}

function callTargetName(node: SyntaxNode): string | null {
  const fn = node.childForFieldName("function") ?? node.namedChild(0);
  if (!fn) return null;
  if (fn.type === "identifier") return fn.text;
  if (fn.type === "scoped_identifier" || fn.type === "field_expression") {
    return fn.lastNamedChild?.text ?? null;
  }
  return null;
}

function hasTestAttribute(node: SyntaxNode): boolean {
  let previous = node.previousNamedSibling;
  while (previous?.type === "attribute_item") {
    if (/^#\s*\[\s*test\s*\]/u.test(previous.text)) return true;
    previous = previous.previousNamedSibling;
  }
  return false;
}

function isRustTestName(name: string): boolean {
  return /^test_|_test$/u.test(name);
}

function isRustTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__)(\/|$)|(_test|\.test|\.spec)\./u.test(path);
}

function edge(
  kind: string,
  sourceQualified: string,
  targetQualified: string,
  filePath: string,
  line: number,
  confidence: number,
  confidenceTier: "AST" | "HEURISTIC",
  extra: unknown,
): GraphEdgeRecord {
  return {
    kind,
    sourceQualified,
    targetQualified,
    filePath,
    line,
    confidence,
    confidenceTier,
    extraJson: JSON.stringify(extra),
    updatedAt: Date.now(),
  };
}
