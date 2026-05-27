/** Test detection helpers for TS/JS parser. */

import ts from "typescript";
import {
  type ImportedBinding,
  type ParserEdgeDraft,
  qualifiedNameForImportedBinding,
} from "./imports";

const MAX_TEST_AST_DEPTH = 256;

const TEST_FILE_PATTERN = /(?:^|\/)(?:__tests__\/.*|.*\.(?:test|spec)\.[cm]?[jt]sx?)$/u;
const TEST_CALL_NAMES = new Set(["test", "it", "describe"]);

/** Extracted test node metadata used by parser pipeline. */
export interface TestNodeDraft {
  kind: "Test";
  name: string;
  qualifiedName: string;
  lineStart: number;
  lineEnd: number;
  parentName: string | null;
}

/** Result of test detection pass. */
export interface TestExtractionResult {
  isTestFile: boolean;
  testNodes: TestNodeDraft[];
  testedByEdges: ParserEdgeDraft[];
}

/** Return whether repo-relative file path is test-like by convention. */
export function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_PATTERN.test(filePath);
}

/** Extract test blocks and best-effort TESTED_BY edges. */
export function extractTests(args: {
  sourceFile: ts.SourceFile;
  filePath: string;
  localSymbols: Map<string, { qualifiedName: string; isTest: boolean }>;
  importedBindings: Map<string, ImportedBinding>;
  calledNamesByContainer: Map<string, string[]>;
}): TestExtractionResult {
  const testNodes: TestNodeDraft[] = [];
  const testedByEdges: ParserEdgeDraft[] = [];
  const isTestFile = isTestFilePath(args.filePath);

  function visit(node: ts.Node, depth = 0): void {
    if (depth > MAX_TEST_AST_DEPTH) {
      return;
    }

    if (ts.isCallExpression(node)) {
      const calleeName = getCallIdentifierName(node.expression);
      if (!calleeName || !TEST_CALL_NAMES.has(calleeName)) {
        ts.forEachChild(node, (child) => visit(child, depth + 1));
        return;
      }

      const lineStart = args.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const lineEnd = args.sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const title = getTestTitle(node.arguments[0]) ?? `${calleeName}@${lineStart}`;
      const qualifiedName = `${args.filePath}::test:${lineStart}`;
      testNodes.push({
        kind: "Test",
        name: title,
        qualifiedName,
        lineStart,
        lineEnd,
        parentName: null,
      });

      const body =
        node.arguments.find(ts.isArrowFunction) ?? node.arguments.find(ts.isFunctionExpression);
      const calledNames = body ? collectCalledNames(body) : [];
      for (const calledName of calledNames) {
        const localTarget = args.localSymbols.get(calledName);
        if (localTarget && !localTarget.isTest) {
          testedByEdges.push({
            kind: "TESTED_BY",
            sourceQualified: localTarget.qualifiedName,
            targetQualified: qualifiedName,
            filePath: args.filePath,
            line: lineStart,
            confidence: 0.9,
            confidenceTier: "INFERRED",
            extra: {
              calledName,
            },
          });
          continue;
        }

        const importedBinding = args.importedBindings.get(calledName);
        if (importedBinding?.targetFilePath && !importedBinding.isTypeOnly) {
          testedByEdges.push({
            kind: "TESTED_BY",
            sourceQualified: qualifiedNameForImportedBinding(importedBinding, calledName),
            targetQualified: qualifiedName,
            filePath: args.filePath,
            line: lineStart,
            confidence: 0.8,
            confidenceTier: "INFERRED",
            extra: {
              calledName,
            },
          });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, depth + 1));
  }

  visit(args.sourceFile);
  return { isTestFile, testNodes, testedByEdges };
}

function getCallIdentifierName(expression: ts.LeftHandSideExpression): string | undefined {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  return undefined;
}

function getTestTitle(argument: ts.Expression | undefined): string | undefined {
  if (!argument) {
    return undefined;
  }
  if (ts.isStringLiteralLike(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    return argument.text;
  }
  return undefined;
}

function collectCalledNames(node: ts.Node): string[] {
  const calledNames = new Set<string>();

  function visit(current: ts.Node, depth = 0): void {
    if (depth > MAX_TEST_AST_DEPTH) {
      return;
    }

    if (ts.isCallExpression(current)) {
      const name = getCallIdentifierName(current.expression);
      if (name) {
        calledNames.add(name);
      }
    }
    ts.forEachChild(current, (child) => visit(child, depth + 1));
  }

  ts.forEachChild(node, visit);
  return [...calledNames];
}
