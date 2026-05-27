/** Build bounded graph-aware review context and prompt. */

import { stat } from "node:fs/promises";
import { getImpactRadius, type ImpactResult, mapChangedRangesToNodes } from "../graph/impact";
import { type RiskScore, scoreRisks } from "../graph/risk";
import type { GraphStore } from "../graph/store";
import type { CrgConfig } from "../repo/config";
import { type DiffFileChange, getGitDiffChanges } from "../repo/diff";
import {
  estimateTokenSavings,
  formatTokenSavings,
  type TokenSavingsEstimate,
} from "./tokenSavings";

/** Complete review context payload. */
export interface ReviewContext {
  diff: DiffFileChange[];
  impact: ImpactResult;
  risks: RiskScore[];
  savings: TokenSavingsEstimate;
  warnings: string[];
  text: string;
  truncated: boolean;
}

/** Build bounded review context from current git diff or explicit focus paths. */
export async function buildReviewContext(args: {
  repoRoot: string;
  store: GraphStore;
  config: CrgConfig;
  focusPaths?: string[];
}): Promise<ReviewContext> {
  const diff = await getGitDiffChanges(args.repoRoot, { paths: args.focusPaths });
  const focusedDiff =
    args.focusPaths?.length && diff.length === 0
      ? args.focusPaths.map((path) => ({ path, status: "modified" as const, ranges: [] }))
      : diff;
  const changedNodes = mapChangedRangesToNodes(args.store, focusedDiff);
  const impact = getImpactRadius(args.store, changedNodes, {
    maxDepth: args.config.maxImpactDepth,
    maxNodes: args.config.maxImpactNodes,
  });
  const risks = scoreRisks(args.store, impact.impactedNodes).slice(0, 25);
  const baselineChars = await estimateBaselineChars(
    args.repoRoot,
    focusedDiff.map((change) => change.path),
  );

  const warnings: string[] = [];
  if (focusedDiff.length === 0) warnings.push("No git diff or focus path changes found.");
  if (changedNodes.length === 0)
    warnings.push("No changed graph nodes found. Graph may be stale; run /crg-build.");
  if (impact.truncated) warnings.push("Impact radius truncated by maxImpactNodes.");

  const raw = renderReviewContext({ diff: focusedDiff, impact, risks, warnings, savingsLine: "" });
  const savings = estimateTokenSavings(baselineChars, raw.length);
  const full = renderReviewContext({
    diff: focusedDiff,
    impact,
    risks,
    warnings,
    savingsLine: formatTokenSavings(savings),
  });
  const truncatedText =
    full.length > args.config.maxContextChars
      ? `${full.slice(0, args.config.maxContextChars)}\n[truncated]`
      : full;

  return {
    diff: focusedDiff,
    impact,
    risks,
    savings,
    warnings,
    text: truncatedText,
    truncated: truncatedText.length !== full.length,
  };
}

/** Build strict senior-review prompt with JSON marker contract. */
export function buildReviewPrompt(context: ReviewContext, focus = ""): string {
  return [
    "You are running /crg-review.",
    "Act as strict senior pre-merge reviewer. Do not edit files in this pass.",
    focus ? `Focus: ${focus}` : "Focus: changed files.",
    "Review changed files with graph context below.",
    "Check correctness, security, tests, maintainability, performance, docs.",
    "Prioritize concrete issues with file/line evidence. Avoid style-only noise.",
    "",
    context.text,
    "",
    "Finish with JSON between exact markers:",
    "<!-- pi-code-review-graph-json -->",
    '{"findings":[],"readinessScore":0}',
    "<!-- /pi-code-review-graph-json -->",
  ].join("\n");
}

function renderReviewContext(args: {
  diff: DiffFileChange[];
  impact: ImpactResult;
  risks: RiskScore[];
  warnings: string[];
  savingsLine: string;
}): string {
  return [
    "# pi-code-review-graph context",
    args.savingsLine ? `- ${args.savingsLine}` : undefined,
    args.warnings.length ? `- warnings: ${args.warnings.join("; ")}` : undefined,
    `- changedFiles: ${args.diff.map((change) => change.path).join(", ") || "none"}`,
    `- changedNodes: ${args.impact.changedNodes.map((node) => node.qualifiedName).join(", ") || "none"}`,
    `- impactedFiles: ${args.impact.impactedFiles.join(", ") || "none"}`,
    `- testFiles: ${args.impact.testFiles.join(", ") || "none"}`,
    "## top risks",
    ...args.risks
      .slice(0, 10)
      .map(
        (risk) =>
          `- ${risk.severity} ${risk.score.toFixed(2)} ${risk.node.qualifiedName}: ${risk.reasons.join(", ") || "low signal"}`,
      ),
    "## connecting edges",
    ...args.impact.connectingEdges
      .slice(0, 40)
      .map((edge) => `- ${edge.kind} ${edge.sourceQualified} -> ${edge.targetQualified}`),
  ]
    .filter(Boolean)
    .join("\n");
}

async function estimateBaselineChars(repoRoot: string, paths: string[]): Promise<number> {
  let total = 0;
  for (const path of new Set(paths)) {
    const fileStat = await stat(`${repoRoot}/${path}`).catch(() => undefined);
    total += Number(fileStat?.size ?? 0);
  }
  return total;
}
