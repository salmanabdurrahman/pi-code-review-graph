/** Import/export extraction and TS-aware module resolution helpers. */

import { access, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const SUPPORTED_SOURCE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".cts",
  ".mjs",
  ".cjs",
] as const;

/** TS config subset used for best-effort module resolution. */
export interface TsResolverContext {
  tsconfigPath?: string;
  compilerOptions: ts.CompilerOptions;
}

/** Imported binding mapping used by call and test resolution. */
export interface ImportedBinding {
  localName: string;
  importedName: string;
  targetFilePath?: string;
  isTypeOnly: boolean;
  /** Best-effort candidates used when re-exports/default exports hide exact names. */
  targetQualifiedCandidates?: string[];
}

/** Import/export analysis result for one source file. */
export interface ImportExtractionResult {
  importEdges: ParserEdgeDraft[];
  exportEdges: ParserEdgeDraft[];
  importedBindings: Map<string, ImportedBinding>;
  packageBoundary?: PackageBoundary;
}

/** Minimal edge draft shared with parser pipeline. */
export interface ParserEdgeDraft {
  kind: string;
  sourceQualified: string;
  targetQualified: string;
  filePath: string;
  line: number;
  confidence: number;
  confidenceTier: string;
  extra: Record<string, unknown>;
}

/** Nearest package boundary metadata for repo file. */
export interface PackageBoundary {
  packageName?: string;
  packageRoot: string;
}

/** Load nearest tsconfig and parsed compiler options for repo. */
export async function loadTsResolverContext(repoRoot: string): Promise<TsResolverContext> {
  const configPath = ts.findConfigFile(repoRoot, ts.sys.fileExists, "tsconfig.json");
  if (!configPath) {
    return {
      compilerOptions: {
        allowJs: true,
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
    };
  }

  const rawConfig = ts.readConfigFile(configPath, ts.sys.readFile);
  if (rawConfig.error) {
    return {
      tsconfigPath: configPath,
      compilerOptions: {
        allowJs: true,
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
    };
  }

  const parsed = ts.parseJsonConfigFileContent(rawConfig.config, ts.sys, dirname(configPath));
  return {
    tsconfigPath: configPath,
    compilerOptions: parsed.options,
  };
}

/** Extract import and export edges plus imported binding metadata. */
export async function extractImportsAndExports(args: {
  sourceFile: ts.SourceFile;
  filePath: string;
  repoRoot: string;
  fileQualifiedName: string;
  resolver: TsResolverContext;
}): Promise<ImportExtractionResult> {
  const importedBindings = new Map<string, ImportedBinding>();
  const importEdges: ParserEdgeDraft[] = [];
  const exportEdges: ParserEdgeDraft[] = [];
  const packageBoundary = await findNearestPackageBoundary(args.repoRoot, args.filePath);
  const importerAbsolutePath = resolve(args.repoRoot, args.filePath);

  for (const statement of args.sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      const resolved = resolveImportSpecifier(
        specifier,
        importerAbsolutePath,
        args.repoRoot,
        args.resolver,
      );
      importEdges.push({
        kind: "IMPORTS_FROM",
        sourceQualified: args.fileQualifiedName,
        targetQualified: resolved?.relativePath ?? specifier,
        filePath: args.filePath,
        line: args.sourceFile.getLineAndCharacterOfPosition(statement.getStart()).line + 1,
        confidence: resolved ? 1 : 0.4,
        confidenceTier: resolved ? "EXTRACTED" : "AMBIGUOUS",
        extra: {
          specifier,
          isTypeOnly: statement.importClause?.isTypeOnly ?? false,
          packageBoundary,
        },
      });

      const clause = statement.importClause;
      if (!clause) {
        continue;
      }

      if (clause.name) {
        importedBindings.set(clause.name.text, {
          localName: clause.name.text,
          importedName: "default",
          targetFilePath: resolved?.relativePath,
          isTypeOnly: clause.isTypeOnly,
          targetQualifiedCandidates: resolved
            ? [`${resolved.relativePath}::default`, `${resolved.relativePath}::${clause.name.text}`]
            : undefined,
        });
      }

      const namedBindings = clause.namedBindings;
      if (!namedBindings) {
        continue;
      }

      if (ts.isNamespaceImport(namedBindings)) {
        importedBindings.set(namedBindings.name.text, {
          localName: namedBindings.name.text,
          importedName: "*",
          targetFilePath: resolved?.relativePath,
          isTypeOnly: clause.isTypeOnly,
          targetQualifiedCandidates: resolved ? [resolved.relativePath] : undefined,
        });
        continue;
      }

      for (const element of namedBindings.elements) {
        importedBindings.set(element.name.text, {
          localName: element.name.text,
          importedName: element.propertyName?.text ?? element.name.text,
          targetFilePath: resolved?.relativePath,
          isTypeOnly: clause.isTypeOnly || element.isTypeOnly,
          targetQualifiedCandidates: resolved
            ? [`${resolved.relativePath}::${element.propertyName?.text ?? element.name.text}`]
            : undefined,
        });
      }
      continue;
    }

    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      const specifier = ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
      const resolved = specifier
        ? resolveImportSpecifier(specifier, importerAbsolutePath, args.repoRoot, args.resolver)
        : undefined;
      if (statement.exportClause && ts.isNamedExports(statement.exportClause) && resolved) {
        for (const element of statement.exportClause.elements) {
          importedBindings.set(element.name.text, {
            localName: element.name.text,
            importedName: element.propertyName?.text ?? element.name.text,
            targetFilePath: resolved.relativePath,
            isTypeOnly: statement.isTypeOnly,
            targetQualifiedCandidates: [
              `${resolved.relativePath}::${element.propertyName?.text ?? element.name.text}`,
            ],
          });
        }
      }
      exportEdges.push({
        kind: "EXPORTS",
        sourceQualified: args.fileQualifiedName,
        targetQualified: resolved?.relativePath ?? specifier ?? args.fileQualifiedName,
        filePath: args.filePath,
        line: args.sourceFile.getLineAndCharacterOfPosition(statement.getStart()).line + 1,
        confidence: resolved || !specifier ? 1 : 0.4,
        confidenceTier: resolved || !specifier ? "EXTRACTED" : "AMBIGUOUS",
        extra: {
          specifier,
          exportAll: !statement.exportClause,
        },
      });
    }
  }

  function visitDynamicImports(node: ts.Node, depth = 0): void {
    if (depth > 256) {
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const specifier = node.arguments[0].text;
      const resolved = resolveImportSpecifier(
        specifier,
        importerAbsolutePath,
        args.repoRoot,
        args.resolver,
      );
      importEdges.push({
        kind: "IMPORTS_FROM",
        sourceQualified: args.fileQualifiedName,
        targetQualified: resolved?.relativePath ?? specifier,
        filePath: args.filePath,
        line: args.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        confidence: resolved ? 0.8 : 0.3,
        confidenceTier: resolved ? "INFERRED" : "AMBIGUOUS",
        extra: {
          specifier,
          dynamic: true,
          packageBoundary,
        },
      });
    }

    ts.forEachChild(node, (child) => visitDynamicImports(child, depth + 1));
  }

  visitDynamicImports(args.sourceFile);
  return { importEdges, exportEdges, importedBindings, packageBoundary };
}

/** Build graph qualified name for imported binding using shared TS parser format. */
export function qualifiedNameForImportedBinding(
  binding: ImportedBinding,
  fallbackName: string,
): string {
  if (binding.targetQualifiedCandidates?.[0]) {
    return binding.targetQualifiedCandidates[0];
  }
  if (binding.targetFilePath) {
    return `${binding.targetFilePath}::${binding.importedName === "*" ? fallbackName : binding.importedName}`;
  }
  return `unresolved::${fallbackName}`;
}

/** Resolve import using TypeScript module resolver first, fallback relative lookup. */
export function resolveImportSpecifier(
  specifier: string,
  importerAbsolutePath: string,
  repoRoot: string,
  resolver: TsResolverContext,
): { absolutePath: string; relativePath: string } | undefined {
  const host: ts.ModuleResolutionHost = {
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  };

  const resolution = ts.resolveModuleName(
    specifier,
    importerAbsolutePath,
    resolver.compilerOptions,
    host,
  );
  const resolvedPath = resolution.resolvedModule?.resolvedFileName;
  if (resolvedPath) {
    const normalizedResolvedPath = resolve(resolvedPath);
    const relativePath = toRepoRelativePath(repoRoot, normalizedResolvedPath);
    if (relativePath) {
      return { absolutePath: normalizedResolvedPath, relativePath };
    }
  }

  if (!specifier.startsWith(".")) {
    return undefined;
  }

  const guessed = resolveRelativeCandidate(dirname(importerAbsolutePath), specifier);
  if (!guessed) {
    return undefined;
  }

  const relativePath = toRepoRelativePath(repoRoot, guessed);
  return relativePath ? { absolutePath: guessed, relativePath } : undefined;
}

function resolveRelativeCandidate(baseDirectory: string, specifier: string): string | undefined {
  const baseCandidate = resolve(baseDirectory, specifier);
  for (const suffix of SUPPORTED_SOURCE_SUFFIXES) {
    const directPath = `${baseCandidate}${suffix}`;
    if (ts.sys.fileExists(directPath)) {
      return directPath;
    }
  }

  for (const suffix of SUPPORTED_SOURCE_SUFFIXES) {
    const indexPath = join(baseCandidate, `index${suffix}`);
    if (ts.sys.fileExists(indexPath)) {
      return indexPath;
    }
  }

  if (ts.sys.fileExists(baseCandidate)) {
    return baseCandidate;
  }

  return undefined;
}

function toRepoRelativePath(repoRoot: string, absolutePath: string): string | undefined {
  const path = relative(repoRoot, absolutePath).replace(/\\/gu, "/");
  return path.startsWith("../") ? undefined : path;
}

async function findNearestPackageBoundary(
  repoRoot: string,
  filePath: string,
): Promise<PackageBoundary | undefined> {
  let currentDirectory = dirname(resolve(repoRoot, filePath));
  const resolvedRoot = resolve(repoRoot);

  while (currentDirectory.startsWith(resolvedRoot)) {
    const packageJsonPath = join(currentDirectory, "package.json");
    try {
      await access(packageJsonPath);
      const raw = await readFile(packageJsonPath, "utf8");
      const parsed = JSON.parse(raw) as { name?: string };
      return {
        packageName: typeof parsed.name === "string" ? parsed.name : undefined,
        packageRoot: toRepoRelativePath(repoRoot, currentDirectory) ?? "",
      };
    } catch {
      // keep climbing
    }

    if (currentDirectory === resolvedRoot) {
      break;
    }
    currentDirectory = dirname(currentDirectory);
  }

  return undefined;
}
