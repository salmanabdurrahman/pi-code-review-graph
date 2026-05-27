/**
 * TypeScript/JavaScript graph parser.
 *
 * Uses TypeScript Compiler API for stable TS/JS AST extraction without adding
 * heavy parser dependencies in MVP.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { RepoSourceFile } from "../repo/files";
import { extractCallsAndReferences } from "./calls";
import {
  extractImportsAndExports,
  loadTsResolverContext,
  qualifiedNameForImportedBinding,
} from "./imports";
import { extractTests, isTestFilePath } from "./tests";

/** Parsed graph payload for one repo source file. */
export interface ParsedTypeScriptFile {
  filePath: string;
  fileHash: string;
  nodes: GraphNodeRecord[];
  edges: GraphEdgeRecord[];
  exportedNames: string[];
}

/** Shared parser context reused across build/update passes. */
export interface TypeScriptParserContext {
  repoRoot: string;
  resolver: Awaited<ReturnType<typeof loadTsResolverContext>>;
}

const MAX_TS_AST_DEPTH = 256;

/** Create reusable parser context from repo-level TS config. */
export async function createTypeScriptParserContext(
  repoRoot: string,
): Promise<TypeScriptParserContext> {
  return {
    repoRoot,
    resolver: await loadTsResolverContext(repoRoot),
  };
}

/** Parse one TS/JS source file into graph nodes and edges. */
export async function parseTypeScriptFile(
  source: RepoSourceFile,
  context: TypeScriptParserContext,
): Promise<ParsedTypeScriptFile> {
  const content = await readFile(source.absolutePath, "utf8");
  const fileHash = createHash("sha256").update(content).digest("hex");
  const sourceFile = ts.createSourceFile(
    source.absolutePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFromPath(source.relativePath),
  );
  const language = detectLanguage(source.relativePath);
  const now = Date.now();
  const fileQualifiedName = source.relativePath;
  const baseNodes: GraphNodeRecord[] = [];
  const baseEdges: GraphEdgeRecord[] = [];
  const containersByNode = new Map<ts.Node, string>();
  const localSymbols = new Map<string, { qualifiedName: string; kind: string; isTest: boolean }>();
  const exportedNames = new Set<string>();
  const fileIsTest = isTestFilePath(source.relativePath);

  baseNodes.push({
    kind: "File",
    name: source.relativePath.split("/").at(-1) ?? source.relativePath,
    qualifiedName: fileQualifiedName,
    filePath: source.relativePath,
    lineStart: 1,
    lineEnd: sourceFile.getLineAndCharacterOfPosition(sourceFile.end).line + 1,
    language,
    parentName: null,
    params: null,
    returnType: null,
    isTest: fileIsTest,
    fileHash,
    extraJson: "{}",
    updatedAt: now,
  });

  const importResult = await extractImportsAndExports({
    sourceFile,
    filePath: source.relativePath,
    repoRoot: context.repoRoot,
    fileQualifiedName,
    resolver: context.resolver,
  });

  for (const draft of [...importResult.importEdges, ...importResult.exportEdges]) {
    baseEdges.push({
      kind: draft.kind,
      sourceQualified: draft.sourceQualified,
      targetQualified: draft.targetQualified,
      filePath: draft.filePath,
      line: draft.line,
      confidence: draft.confidence,
      confidenceTier: draft.confidenceTier,
      extraJson: JSON.stringify(draft.extra),
      updatedAt: now,
    });
  }

  function registerSymbol(node: GraphNodeRecord, ownerNode?: ts.Node): void {
    baseNodes.push(node);
    localSymbols.set(node.name, {
      qualifiedName: node.qualifiedName,
      kind: node.kind,
      isTest: node.isTest,
    });
    if (ownerNode) {
      containersByNode.set(ownerNode, node.qualifiedName);
    }
    baseEdges.push({
      kind: "CONTAINS",
      sourceQualified: node.parentName ?? fileQualifiedName,
      targetQualified: node.qualifiedName,
      filePath: source.relativePath,
      line: node.lineStart ?? 1,
      confidence: 1,
      confidenceTier: "EXTRACTED",
      extraJson: "{}",
      updatedAt: now,
    });
    if (node.parentName === null && node.qualifiedName !== fileQualifiedName) {
      baseEdges.push({
        kind: "CONTAINS",
        sourceQualified: fileQualifiedName,
        targetQualified: node.qualifiedName,
        filePath: source.relativePath,
        line: node.lineStart ?? 1,
        confidence: 1,
        confidenceTier: "EXTRACTED",
        extraJson: "{}",
        updatedAt: now,
      });
    }
  }

  function visit(node: ts.Node, parentSymbol?: GraphNodeRecord, depth = 0): void {
    if (depth > MAX_TS_AST_DEPTH) {
      baseEdges.push({
        kind: "REFERENCES",
        sourceQualified: parentSymbol?.qualifiedName ?? fileQualifiedName,
        targetQualified: "parser-warning::max-depth",
        filePath: source.relativePath,
        line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        confidence: 0.1,
        confidenceTier: "AMBIGUOUS",
        extraJson: JSON.stringify({ maxDepth: MAX_TS_AST_DEPTH }),
        updatedAt: now,
      });
      return;
    }

    if (ts.isFunctionDeclaration(node) && node.name) {
      const symbolNode = buildSymbolNode({
        kind: "Function",
        name: node.name.text,
        filePath: source.relativePath,
        language,
        sourceFile,
        tsNode: node,
        parentSymbol,
        fileHash,
        updatedAt: now,
        params: node.parameters.map((parameter) => parameter.getText(sourceFile)),
        returnType: node.type?.getText(sourceFile) ?? null,
        isTest: fileIsTest,
      });
      registerSymbol(symbolNode, node);
      if (hasExportModifier(node)) {
        exportedNames.add(symbolNode.name);
      }
      ts.forEachChild(node, (child) => visit(child, symbolNode, depth + 1));
      return;
    }

    if (ts.isVariableStatement(node)) {
      const isExported = hasExportModifier(node);
      for (const declaration of node.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) ||
            ts.isFunctionExpression(declaration.initializer))
        ) {
          const initializer = declaration.initializer;
          const symbolNode = buildSymbolNode({
            kind: "Function",
            name: declaration.name.text,
            filePath: source.relativePath,
            language,
            sourceFile,
            tsNode: initializer,
            parentSymbol,
            fileHash,
            updatedAt: now,
            params: initializer.parameters.map((parameter) => parameter.getText(sourceFile)),
            returnType: initializer.type?.getText(sourceFile) ?? null,
            isTest: fileIsTest,
          });
          registerSymbol(symbolNode, initializer);
          if (isExported) {
            exportedNames.add(symbolNode.name);
          }
          ts.forEachChild(initializer, (child) => visit(child, symbolNode, depth + 1));
        }
      }
      return;
    }

    if (ts.isClassDeclaration(node) && node.name) {
      const symbolNode = buildSymbolNode({
        kind: "Class",
        name: node.name.text,
        filePath: source.relativePath,
        language,
        sourceFile,
        tsNode: node,
        parentSymbol,
        fileHash,
        updatedAt: now,
        params: null,
        returnType: null,
        isTest: fileIsTest,
      });
      registerSymbol(symbolNode, node);
      if (hasExportModifier(node)) {
        exportedNames.add(symbolNode.name);
      }
      addHeritageEdges(node, symbolNode);
      ts.forEachChild(node, (child) => visit(child, symbolNode, depth + 1));
      return;
    }

    if (ts.isMethodDeclaration(node) && node.name) {
      const methodName = getPropertyName(node.name);
      if (methodName) {
        const symbolNode = buildSymbolNode({
          kind: "Method",
          name: methodName,
          filePath: source.relativePath,
          language,
          sourceFile,
          tsNode: node,
          parentSymbol,
          fileHash,
          updatedAt: now,
          params: node.parameters.map((parameter) => parameter.getText(sourceFile)),
          returnType: node.type?.getText(sourceFile) ?? null,
          isTest: fileIsTest,
        });
        registerSymbol(symbolNode, node);
        ts.forEachChild(node, (child) => visit(child, symbolNode, depth + 1));
        return;
      }
    }

    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      const symbolNode = buildSymbolNode({
        kind: "Type",
        name: node.name.text,
        filePath: source.relativePath,
        language,
        sourceFile,
        tsNode: node,
        parentSymbol,
        fileHash,
        updatedAt: now,
        params: null,
        returnType: null,
        isTest: fileIsTest,
      });
      registerSymbol(symbolNode, node);
      if (hasExportModifier(node)) {
        exportedNames.add(symbolNode.name);
      }
      if (ts.isInterfaceDeclaration(node)) {
        addHeritageEdges(node, symbolNode);
      }
      ts.forEachChild(node, (child) => visit(child, symbolNode, depth + 1));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, parentSymbol, depth + 1));
  }

  function addHeritageEdges(
    node: ts.ClassDeclaration | ts.InterfaceDeclaration,
    symbolNode: GraphNodeRecord,
  ): void {
    for (const clause of node.heritageClauses ?? []) {
      const kind =
        clause.token === ts.SyntaxKind.ExtendsKeyword
          ? "INHERITS"
          : clause.token === ts.SyntaxKind.ImplementsKeyword
            ? "IMPLEMENTS"
            : undefined;
      if (!kind) {
        continue;
      }
      for (const heritageType of clause.types) {
        const targetText = heritageType.expression.getText(sourceFile);
        const importedBinding = importResult.importedBindings.get(targetText);
        baseEdges.push({
          kind,
          sourceQualified: symbolNode.qualifiedName,
          targetQualified: importedBinding
            ? qualifiedNameForImportedBinding(importedBinding, targetText)
            : (localSymbols.get(targetText)?.qualifiedName ?? `unresolved::${targetText}`),
          filePath: source.relativePath,
          line: sourceFile.getLineAndCharacterOfPosition(heritageType.getStart()).line + 1,
          confidence: importedBinding || localSymbols.has(targetText) ? 0.9 : 0.4,
          confidenceTier:
            importedBinding || localSymbols.has(targetText) ? "INFERRED" : "AMBIGUOUS",
          extraJson: JSON.stringify({ heritage: targetText }),
          updatedAt: now,
        });
      }
    }
  }

  visit(sourceFile);

  for (const exportedName of exportedNames) {
    const target = localSymbols.get(exportedName);
    if (!target) {
      continue;
    }

    baseEdges.push({
      kind: "EXPORTS",
      sourceQualified: fileQualifiedName,
      targetQualified: target.qualifiedName,
      filePath: source.relativePath,
      line: 1,
      confidence: 1,
      confidenceTier: "EXTRACTED",
      extraJson: JSON.stringify({ local: true }),
      updatedAt: now,
    });
  }

  const callResult = extractCallsAndReferences({
    sourceFile,
    filePath: source.relativePath,
    fileQualifiedName,
    containersByNode,
    localSymbols,
    importedBindings: importResult.importedBindings,
  });
  for (const draft of [...callResult.callEdges, ...callResult.referenceEdges]) {
    baseEdges.push({
      kind: draft.kind,
      sourceQualified: draft.sourceQualified,
      targetQualified: draft.targetQualified,
      filePath: draft.filePath,
      line: draft.line,
      confidence: draft.confidence,
      confidenceTier: draft.confidenceTier,
      extraJson: JSON.stringify(draft.extra),
      updatedAt: now,
    });
  }

  const testResult = extractTests({
    sourceFile,
    filePath: source.relativePath,
    localSymbols,
    importedBindings: importResult.importedBindings,
    calledNamesByContainer: callResult.calledNamesByContainer,
  });
  for (const testNode of testResult.testNodes) {
    const node: GraphNodeRecord = {
      kind: "Test",
      name: testNode.name,
      qualifiedName: testNode.qualifiedName,
      filePath: source.relativePath,
      lineStart: testNode.lineStart,
      lineEnd: testNode.lineEnd,
      language,
      parentName: null,
      params: null,
      returnType: null,
      isTest: true,
      fileHash,
      extraJson: "{}",
      updatedAt: now,
    };
    baseNodes.push(node);
    baseEdges.push({
      kind: "CONTAINS",
      sourceQualified: fileQualifiedName,
      targetQualified: testNode.qualifiedName,
      filePath: source.relativePath,
      line: testNode.lineStart,
      confidence: 1,
      confidenceTier: "EXTRACTED",
      extraJson: "{}",
      updatedAt: now,
    });
  }
  for (const draft of testResult.testedByEdges) {
    baseEdges.push({
      kind: draft.kind,
      sourceQualified: draft.sourceQualified,
      targetQualified: draft.targetQualified,
      filePath: draft.filePath,
      line: draft.line,
      confidence: draft.confidence,
      confidenceTier: draft.confidenceTier,
      extraJson: JSON.stringify(draft.extra),
      updatedAt: now,
    });
  }

  return {
    filePath: source.relativePath,
    fileHash,
    nodes: dedupeNodes(baseNodes),
    edges: dedupeEdges(baseEdges),
    exportedNames: [...exportedNames].sort((left, right) => left.localeCompare(right)),
  };
}

function buildSymbolNode(args: {
  kind: string;
  name: string;
  filePath: string;
  language: string;
  sourceFile: ts.SourceFile;
  tsNode: ts.Node;
  parentSymbol?: GraphNodeRecord;
  fileHash: string;
  updatedAt: number;
  params: string[] | null;
  returnType: string | null;
  isTest: boolean;
}): GraphNodeRecord {
  const lineStart = args.sourceFile.getLineAndCharacterOfPosition(args.tsNode.getStart()).line + 1;
  const lineEnd = args.sourceFile.getLineAndCharacterOfPosition(args.tsNode.getEnd()).line + 1;
  const parentPrefix = args.parentSymbol ? `${args.parentSymbol.name}.` : "";
  return {
    kind: args.kind,
    name: args.name,
    qualifiedName: `${args.filePath}::${parentPrefix}${args.name}`,
    filePath: args.filePath,
    lineStart,
    lineEnd,
    language: args.language,
    parentName: args.parentSymbol?.qualifiedName ?? null,
    params: args.params ? JSON.stringify(args.params) : null,
    returnType: args.returnType,
    isTest: args.isTest,
    fileHash: args.fileHash,
    extraJson: "{}",
    updatedAt: args.updatedAt,
  };
}

function dedupeNodes(nodes: GraphNodeRecord[]): GraphNodeRecord[] {
  const seen = new Map<string, GraphNodeRecord>();
  for (const node of nodes) {
    seen.set(node.qualifiedName, node);
  }
  return [...seen.values()].sort((left, right) =>
    left.qualifiedName.localeCompare(right.qualifiedName),
  );
}

function dedupeEdges(edges: GraphEdgeRecord[]): GraphEdgeRecord[] {
  const seen = new Map<string, GraphEdgeRecord>();
  for (const edge of edges) {
    const key = [edge.kind, edge.sourceQualified, edge.targetQualified, edge.line].join("\u0000");
    seen.set(key, edge);
  }
  return [...seen.values()].sort((left, right) => {
    const leftKey = `${left.kind}:${left.sourceQualified}:${left.targetQualified}:${left.line}`;
    const rightKey = `${right.kind}:${right.sourceQualified}:${right.targetQualified}:${right.line}`;
    return leftKey.localeCompare(rightKey);
  });
}

function scriptKindFromPath(path: string): ts.ScriptKind {
  if (path.endsWith(".tsx")) {
    return ts.ScriptKind.TSX;
  }
  if (path.endsWith(".jsx")) {
    return ts.ScriptKind.JSX;
  }
  if (path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function detectLanguage(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].includes(extension ?? "")) {
    return extension ?? "ts";
  }
  return "ts";
}

function hasExportModifier(node: ts.Node): boolean {
  return (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;
}

function getPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}
