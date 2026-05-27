/**
 * Parser adapter contracts and language dispatch.
 *
 * TypeScript remains default parser. Other languages are gated behind explicit
 * config flags so future Tree-sitter/WebAssembly parsers can coexist without
 * changing indexing callers.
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
  parseFile(source: RepoSourceFile): Promise<ParsedSourceFile>;
}

/** Create parser registry from repo config. */
export async function createParserRegistry(
  repoRoot: string,
  config: CrgConfig,
): Promise<ParserRegistry> {
  const adapters = getEnabledParserAdapters(config);
  const contexts = new Map<string, unknown>();

  for (const adapter of adapters) {
    contexts.set(adapter.id, await adapter.createContext(repoRoot));
  }

  return {
    adapters,
    parseFile(source) {
      const adapter = adapters.find((candidate) =>
        candidate.extensions.some((extension) => source.relativePath.endsWith(extension)),
      );
      if (!adapter) {
        throw new Error(`No CRG parser adapter for ${source.relativePath}.`);
      }
      return adapter.parseFile(source, contexts.get(adapter.id));
    },
  };
}

/** Return enabled parser adapters. TS/JS always enabled; Python/Go/Rust are opt-in. */
export function getEnabledParserAdapters(config: CrgConfig): ParserAdapter[] {
  const adapters: ParserAdapter[] = [typescriptAdapter];
  const experimental = config.experimentalLanguages ?? [];

  for (const language of experimental) {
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

  return adapters;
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
