/**
 * Parser adapter contracts and language dispatch.
 *
 * Parser availability follows repo language config. Optional runtime-backed
 * parsers are skipped with warnings when local executables/assets are missing.
 */

import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { CrgConfig } from "../repo/config";
import type { RepoSourceFile } from "../repo/files";
import { createGoAstParserContext, parseGoAstFile } from "./goAstParser";
import { createPythonAstParserContext, parsePythonAstFile } from "./pythonAstParser";
import { createRustTreeSitterParserContext, parseRustTreeSitterFile } from "./rustTreeSitterParser";
import { createTypeScriptParserContext, parseTypeScriptFile } from "./typescriptParser";

/** Parser confidence tier for graph data provenance. */
export type ParserConfidenceTier = "AST" | "HEURISTIC";

/** Capability flags advertised by each parser adapter. */
export interface ParserCapabilities {
  declarations: boolean;
  imports: boolean;
  calls: boolean;
  tests: boolean;
  packageBoundaries: boolean;
}

/** Parsed graph payload returned by any language parser. */
export interface ParsedSourceFile {
  filePath: string;
  fileHash: string;
  nodes: GraphNodeRecord[];
  edges: GraphEdgeRecord[];
  exportedNames: string[];
}

/** Language parser adapter boundary used by build/update flows. */
export interface ParserAdapter<Context = unknown> {
  id: string;
  language: string;
  extensions: readonly string[];
  confidenceTier: ParserConfidenceTier;
  capabilities: ParserCapabilities;
  createContext(repoRoot: string): Promise<Context>;
  parseFile(source: RepoSourceFile, context: Context): Promise<ParsedSourceFile>;
}

/** Runtime parser registry for enabled repo languages. */
export interface ParserRegistry {
  adapters: ParserAdapter[];
  warnings: string[];
  parseFile(source: RepoSourceFile): Promise<ParsedSourceFile>;
}

/** Create parser registry from repo config. */
export async function createParserRegistry(
  repoRoot: string,
  config: CrgConfig,
): Promise<ParserRegistry> {
  const adapters = getEnabledParserAdapters(config);
  const contexts = new Map<string, unknown>();

  const availableAdapters: ParserAdapter[] = [];
  const warnings: string[] = [];

  for (const adapter of adapters) {
    try {
      contexts.set(adapter.id, await adapter.createContext(repoRoot));
      availableAdapters.push(adapter);
    } catch (error) {
      if (adapter.id === "typescript") {
        throw error;
      }
      warnings.push(`${adapter.language} parser unavailable: ${(error as Error).message}`);
    }
  }

  return {
    adapters: availableAdapters,
    warnings,
    parseFile(source) {
      const adapter = availableAdapters.find((candidate) =>
        candidate.extensions.some((extension) => source.relativePath.endsWith(extension)),
      );
      if (!adapter) {
        throw new Error(`No CRG parser adapter for ${source.relativePath}.`);
      }
      return adapter.parseFile(source, contexts.get(adapter.id));
    },
  };
}

/** Return enabled parser adapters from repo language config. */
export function getEnabledParserAdapters(config: CrgConfig): ParserAdapter[] {
  const adapters: ParserAdapter[] = [];
  const enabled = config.enabledLanguages ?? [];

  if (enabled.includes("typescript") || enabled.includes("javascript")) {
    adapters.push(typescriptAdapter);
  }

  for (const language of enabled) {
    if (language === "python") {
      adapters.push(pythonAstAdapter);
    }
    if (language === "go") {
      adapters.push(goAstAdapter);
    }
    if (language === "rust") {
      adapters.push(rustTreeSitterAdapter);
    }
  }

  if (adapters.length === 0) {
    adapters.push(typescriptAdapter);
  }

  return [...new Map(adapters.map((adapter) => [adapter.id, adapter])).values()];
}

const typescriptAdapter: ParserAdapter<Awaited<ReturnType<typeof createTypeScriptParserContext>>> =
  {
    id: "typescript",
    language: "typescript/javascript",
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    confidenceTier: "AST",
    capabilities: {
      declarations: true,
      imports: true,
      calls: true,
      tests: true,
      packageBoundaries: true,
    },
    createContext: createTypeScriptParserContext,
    parseFile: parseTypeScriptFile,
  };

const pythonAstAdapter: ParserAdapter<Awaited<ReturnType<typeof createPythonAstParserContext>>> = {
  id: "python",
  language: "python",
  extensions: [".py"],
  confidenceTier: "AST",
  capabilities: {
    declarations: true,
    imports: true,
    calls: true,
    tests: true,
    packageBoundaries: false,
  },
  createContext: createPythonAstParserContext,
  parseFile: parsePythonAstFile,
};

const goAstAdapter: ParserAdapter<Awaited<ReturnType<typeof createGoAstParserContext>>> = {
  id: "go",
  language: "go",
  extensions: [".go"],
  confidenceTier: "AST",
  capabilities: {
    declarations: true,
    imports: true,
    calls: true,
    tests: true,
    packageBoundaries: false,
  },
  createContext: createGoAstParserContext,
  parseFile: parseGoAstFile,
};

const rustTreeSitterAdapter: ParserAdapter<
  Awaited<ReturnType<typeof createRustTreeSitterParserContext>>
> = {
  id: "rust",
  language: "rust",
  extensions: [".rs"],
  confidenceTier: "AST",
  capabilities: {
    declarations: true,
    imports: true,
    calls: true,
    tests: true,
    packageBoundaries: false,
  },
  createContext: createRustTreeSitterParserContext,
  parseFile: parseRustTreeSitterFile,
};
