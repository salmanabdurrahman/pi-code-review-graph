/** Call/reference extraction for TypeScript parser. */

import ts from "typescript";
import {
  type ImportedBinding,
  type ParserEdgeDraft,
  qualifiedNameForImportedBinding,
} from "./imports";

const MAX_CALL_AST_DEPTH = 256;

/** Resolvable local symbol metadata. */
export interface LocalSymbolTarget {
  qualifiedName: string;
  kind: string;
  isTest: boolean;
}

/** Call extraction result for one file. */
export interface CallExtractionResult {
  callEdges: ParserEdgeDraft[];
  referenceEdges: ParserEdgeDraft[];
  calledNamesByContainer: Map<string, string[]>;
}

/** Extract direct calls and lightweight references. */
export function extractCallsAndReferences(args: {
  sourceFile: ts.SourceFile;
  filePath: string;
  fileQualifiedName: string;
  containersByNode: Map<ts.Node, string>;
  localSymbols: Map<string, LocalSymbolTarget>;
  importedBindings: Map<string, ImportedBinding>;
}): CallExtractionResult {
  const callEdges: ParserEdgeDraft[] = [];
  const referenceEdges: ParserEdgeDraft[] = [];
  const calledNamesByContainer = new Map<string, string[]>();

  function visit(node: ts.Node, depth = 0): void {
    if (depth > MAX_CALL_AST_DEPTH) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const line = args.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      const containerQualifiedName =
        findContainerQualifiedName(node, args.containersByNode) ?? args.fileQualifiedName;
      const callTarget = resolveExpressionTarget(
        node.expression,
        args.localSymbols,
        args.importedBindings,
      );
      const calledNames = calledNamesByContainer.get(containerQualifiedName) ?? [];
      calledNames.push(callTarget.displayName);
      calledNamesByContainer.set(containerQualifiedName, calledNames);

      callEdges.push({
        kind: "CALLS",
        sourceQualified: containerQualifiedName,
        targetQualified: callTarget.targetQualified,
        filePath: args.filePath,
        line,
        confidence: callTarget.confidence,
        confidenceTier: callTarget.confidenceTier,
        extra: {
          expressionText: node.expression.getText(args.sourceFile),
        },
      });
    } else if (ts.isIdentifier(node)) {
      const containerQualifiedName =
        findContainerQualifiedName(node, args.containersByNode) ?? args.fileQualifiedName;
      const localTarget = args.localSymbols.get(node.text);
      if (localTarget) {
        referenceEdges.push({
          kind: "REFERENCES",
          sourceQualified: containerQualifiedName,
          targetQualified: localTarget.qualifiedName,
          filePath: args.filePath,
          line: args.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          confidence: 0.6,
          confidenceTier: "INFERRED",
          extra: {
            identifier: node.text,
          },
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, depth + 1));
  }

  visit(args.sourceFile);
  return { callEdges, referenceEdges, calledNamesByContainer };
}

function findContainerQualifiedName(
  node: ts.Node,
  containersByNode: Map<ts.Node, string>,
): string | undefined {
  let current: ts.Node | undefined = node;
  while (current) {
    const qualifiedName = containersByNode.get(current);
    if (qualifiedName) {
      return qualifiedName;
    }
    current = current.parent;
  }
  return undefined;
}

function resolveExpressionTarget(
  expression: ts.LeftHandSideExpression,
  localSymbols: Map<string, LocalSymbolTarget>,
  importedBindings: Map<string, ImportedBinding>,
): {
  targetQualified: string;
  displayName: string;
  confidence: number;
  confidenceTier: string;
} {
  if (ts.isIdentifier(expression)) {
    const localTarget = localSymbols.get(expression.text);
    if (localTarget) {
      return {
        targetQualified: localTarget.qualifiedName,
        displayName: expression.text,
        confidence: 1,
        confidenceTier: "EXTRACTED",
      };
    }

    const importedBinding = importedBindings.get(expression.text);
    if (importedBinding?.targetFilePath) {
      return {
        targetQualified: qualifiedNameForImportedBinding(importedBinding, expression.text),
        displayName: expression.text,
        confidence: importedBinding.isTypeOnly ? 0.3 : 0.85,
        confidenceTier: importedBinding.isTypeOnly ? "AMBIGUOUS" : "INFERRED",
      };
    }

    return {
      targetQualified: `unresolved::${expression.text}`,
      displayName: expression.text,
      confidence: 0.2,
      confidenceTier: "AMBIGUOUS",
    };
  }

  if (ts.isPropertyAccessExpression(expression)) {
    const ownerText = expression.expression.getText();
    const propertyText = expression.name.text;
    const importedBinding = ts.isIdentifier(expression.expression)
      ? importedBindings.get(expression.expression.text)
      : undefined;
    if (importedBinding?.targetFilePath) {
      return {
        targetQualified: `${importedBinding.targetFilePath}::${propertyText}`,
        displayName: `${ownerText}.${propertyText}`,
        confidence: 0.7,
        confidenceTier: "INFERRED",
      };
    }

    return {
      targetQualified: `unresolved::${ownerText}.${propertyText}`,
      displayName: `${ownerText}.${propertyText}`,
      confidence: 0.2,
      confidenceTier: "AMBIGUOUS",
    };
  }

  if (ts.isElementAccessExpression(expression)) {
    return {
      targetQualified: `unresolved::${expression.getText()}`,
      displayName: expression.getText(),
      confidence: 0.1,
      confidenceTier: "AMBIGUOUS",
    };
  }

  return {
    targetQualified: `unresolved::${expression.getText()}`,
    displayName: expression.getText(),
    confidence: 0.1,
    confidenceTier: "AMBIGUOUS",
  };
}
