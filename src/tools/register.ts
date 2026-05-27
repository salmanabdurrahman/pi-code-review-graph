/** LLM tool registration for graph-aware code review workflows. */

import { Type } from "typebox";
import { buildGraphForContext } from "../commands/build";
import type { CrgCommandContext } from "../commands/status";
import { getDatabasePath } from "../commands/status";
import { buildReviewContext } from "../context/reviewContext";
import { getImpactRadius } from "../graph/impact";
import { initializeGraphSchema } from "../graph/schema";
import { type GraphNodeRecord, GraphStore } from "../graph/store";
import { loadRepoConfig } from "../repo/config";
import { getGitDiffChanges } from "../repo/diff";
import { identifyRepo } from "../repo/identify";
import { openSqliteAdapter } from "../sqlite/adapter";

const MAX_TOOL_CHARS = 50_000;

interface ToolContext extends CrgCommandContext {}

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

interface ToolDefinition<TParams extends Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: unknown;
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((update: Partial<ToolResult>) => void) | undefined,
    ctx: ToolContext,
  ): Promise<ToolResult>;
}

/** Register all CRG LLM tools with bounded text results and TypeBox schemas. */
export function registerCrgTools(pi: {
  registerTool?<T extends Record<string, unknown>>(tool: ToolDefinition<T>): void;
}): void {
  if (!pi.registerTool) return;

  pi.registerTool({
    name: "crg_build_or_update_graph",
    label: "CRG Build/Update Graph",
    description: "Build or incrementally update local code review graph for current repo.",
    promptSnippet: "Build or update local code review graph before graph-aware analysis.",
    promptGuidelines: [
      "Use crg_build_or_update_graph before CRG analysis when graph is missing or stale.",
    ],
    parameters: Type.Object({
      mode: Type.Optional(Type.Union([Type.Literal("full"), Type.Literal("incremental")])),
    }),
    execute: async (_id, params, _signal, onUpdate, ctx) => {
      onUpdate?.({ content: [{ type: "text", text: "CRG indexing..." }] });
      return textResult(
        await buildGraphForContext(ctx, params.mode === "full" ? "full" : "incremental"),
      );
    },
  });

  pi.registerTool({
    name: "crg_get_minimal_context",
    label: "CRG Minimal Context",
    description: "Return compact graph context for current diff or focus paths.",
    promptSnippet: "Fetch compact graph context for changed files and nearby impact.",
    promptGuidelines: [
      "Use crg_get_minimal_context to avoid broad repo reads for implement/debug/review tasks.",
    ],
    parameters: Type.Object({ paths: Type.Optional(Type.Array(Type.String())) }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ repoRoot, config, store }) => {
        const context = await buildReviewContext({
          repoRoot,
          config,
          store,
          focusPaths: params.paths as string[] | undefined,
        });
        return textResult(context.text, { truncated: context.truncated, savings: context.savings });
      }),
  });

  pi.registerTool({
    name: "crg_detect_changes",
    label: "CRG Detect Changes",
    description: "Analyze git diff paths, changed ranges, risk, and graph impact.",
    promptSnippet: "Detect changed files/ranges plus graph risk summary.",
    promptGuidelines: ["Use crg_detect_changes when user asks what changed or what needs review."],
    parameters: Type.Object({ paths: Type.Optional(Type.Array(Type.String())) }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ repoRoot, config, store }) => {
        const diff = await getGitDiffChanges(repoRoot, {
          paths: params.paths as string[] | undefined,
        });
        const context = await buildReviewContext({
          repoRoot,
          config,
          store,
          focusPaths: params.paths as string[] | undefined,
        });
        return textResult({
          diff,
          risks: context.risks,
          impact: summarizeImpact(context.impact),
          warnings: context.warnings,
        });
      }),
  });

  pi.registerTool({
    name: "crg_get_impact_radius",
    label: "CRG Impact Radius",
    description: "Return bounded blast radius for qualified node names.",
    promptSnippet: "Find callers, callees, imports, tests, and impacted files for symbols.",
    promptGuidelines: [
      "Use crg_get_impact_radius before editing or reviewing symbols with unknown callers.",
    ],
    parameters: Type.Object({
      qualifiedNames: Type.Array(Type.String()),
      maxDepth: Type.Optional(Type.Number()),
      maxNodes: Type.Optional(Type.Number()),
    }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ config, store }) => {
        const nodes = (params.qualifiedNames as string[])
          .map((name) => store.getNodeByQualifiedName(name))
          .filter(Boolean) as GraphNodeRecord[];
        const impact = getImpactRadius(store, nodes, {
          maxDepth: Number(params.maxDepth ?? config.maxImpactDepth),
          maxNodes: Number(params.maxNodes ?? config.maxImpactNodes),
        });
        return textResult(summarizeImpact(impact));
      }),
  });

  pi.registerTool({
    name: "crg_query_graph",
    label: "CRG Query Graph",
    description: "Query nodes and immediate graph edges by qualified name or file path.",
    promptSnippet: "Query graph nodes and direct relationships.",
    promptGuidelines: ["Use crg_query_graph for direct callers/callees/imports/tests lookup."],
    parameters: Type.Object({
      qualifiedName: Type.Optional(Type.String()),
      filePath: Type.Optional(Type.String()),
    }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ store }) => {
        const node =
          typeof params.qualifiedName === "string"
            ? store.getNodeByQualifiedName(params.qualifiedName)
            : undefined;
        const nodes =
          typeof params.filePath === "string"
            ? store.getNodesByFile(params.filePath)
            : node
              ? [node]
              : [];
        const edges = nodes
          .flatMap((item) => [
            ...store.getEdgesBySource(item.qualifiedName),
            ...store.getEdgesByTarget(item.qualifiedName),
          ])
          .slice(0, 200);
        return textResult({ nodes, edges });
      }),
  });

  pi.registerTool({
    name: "crg_search_symbols",
    label: "CRG Search Symbols",
    description: "Search graph symbols by name, qualified name, or file path.",
    promptSnippet: "Search local code graph for symbols and files.",
    promptGuidelines: [
      "Use crg_search_symbols instead of broad grep when looking for known symbols.",
    ],
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number()) }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ store }) =>
        textResult(store.searchNodes(String(params.query), Number(params.limit ?? 25))),
      ),
  });

  pi.registerTool({
    name: "crg_get_review_context",
    label: "CRG Review Context",
    description: "Return full bounded review context for current diff or paths.",
    promptSnippet: "Build bounded senior-review context from graph impact and risk.",
    promptGuidelines: [
      "Use crg_get_review_context before producing graph-aware code review findings.",
    ],
    parameters: Type.Object({ paths: Type.Optional(Type.Array(Type.String())) }),
    execute: async (_id, params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ repoRoot, config, store }) =>
        textResult(
          await buildReviewContext({
            repoRoot,
            config,
            store,
            focusPaths: params.paths as string[] | undefined,
          }),
        ),
      ),
  });

  pi.registerTool({
    name: "crg_stats",
    label: "CRG Stats",
    description: "Return graph health, counts, freshness, config, and DB path.",
    promptSnippet: "Check CRG graph health and freshness.",
    promptGuidelines: ["Use crg_stats when graph availability or freshness is uncertain."],
    parameters: Type.Object({}),
    execute: async (_id, _params, _signal, _onUpdate, ctx) =>
      withStore(ctx, async ({ repoRoot, config, store }) =>
        textResult({
          repoRoot,
          dbPath: getDatabasePath(repoRoot),
          enabled: config.enabled,
          stats: store.getStats(),
        }),
      ),
  });
}

async function withStore(
  ctx: ToolContext,
  handler: (args: {
    repoRoot: string;
    config: Awaited<ReturnType<typeof loadRepoConfig>>["config"];
    store: GraphStore;
  }) => Promise<ToolResult>,
): Promise<ToolResult> {
  const identity = await identifyRepo(ctx.cwd);
  const loaded = await loadRepoConfig(identity.repoRoot);
  if (!loaded.config.enabled) throw new Error("CRG disabled for this repo. Run /crg-enable first.");
  const adapter = await openSqliteAdapter(getDatabasePath(identity.repoRoot));
  try {
    initializeGraphSchema(adapter);
    return await handler({
      repoRoot: identity.repoRoot,
      config: loaded.config,
      store: new GraphStore(adapter),
    });
  } finally {
    adapter.close();
  }
}

function summarizeImpact(impact: {
  changedNodes: GraphNodeRecord[];
  impactedNodes: GraphNodeRecord[];
  impactedFiles: string[];
  testFiles: string[];
  connectingEdges: unknown[];
  truncated: boolean;
}): Record<string, unknown> {
  return {
    changedNodes: impact.changedNodes.map((node) => node.qualifiedName),
    impactedNodes: impact.impactedNodes.map((node) => node.qualifiedName),
    impactedFiles: impact.impactedFiles,
    testFiles: impact.testFiles,
    edgeCount: impact.connectingEdges.length,
    truncated: impact.truncated,
  };
}

function textResult(value: unknown, details: Record<string, unknown> = {}): ToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const truncated = text.length > MAX_TOOL_CHARS;
  return {
    content: [
      { type: "text", text: truncated ? `${text.slice(0, MAX_TOOL_CHARS)}\n[truncated]` : text },
    ],
    details: { ...details, truncated },
  };
}
