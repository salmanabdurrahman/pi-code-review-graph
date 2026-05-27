/** MVP risk scoring heuristics for graph-aware review. */

import type { GraphNodeRecord, GraphStore } from "./store";

/** Risk score with severity label and evidence. */
export interface RiskScore {
  node: GraphNodeRecord;
  score: number;
  severity: "low" | "medium" | "high";
  reasons: string[];
}

const SECURITY_PATTERN =
  /auth|token|password|secret|crypto|permission|session|jwt|oauth|security/iu;
const ROUTE_PATTERN = /route|api|server|controller|middleware|handler|endpoint/iu;

/** Score changed/impacted nodes using bounded, explainable MVP heuristics. */
export function scoreRisks(store: GraphStore, nodes: GraphNodeRecord[]): RiskScore[] {
  return nodes
    .map((node) => scoreNodeRisk(store, node))
    .sort(
      (left, right) =>
        right.score - left.score || left.node.qualifiedName.localeCompare(right.node.qualifiedName),
    );
}

/** Score one graph node by coverage, fan-in, sensitive path/name, and package crossing. */
export function scoreNodeRisk(store: GraphStore, node: GraphNodeRecord): RiskScore {
  let score = 0;
  const reasons: string[] = [];
  const incoming = store.getEdgesByTarget(node.qualifiedName);
  const testedBy = incoming.filter((edge) => edge.kind === "TESTED_BY");
  const callers = incoming.filter((edge) => edge.kind === "CALLS");
  const importers = store
    .getEdgesByTarget(node.filePath)
    .filter((edge) => edge.kind === "IMPORTS_FROM");

  if (!node.isTest && testedBy.length === 0) {
    score += 0.3;
    reasons.push("no test coverage edge");
  }
  if (callers.length > 0) {
    score += Math.min(0.15, callers.length * 0.03);
    reasons.push(`caller fan-in ${callers.length}`);
  }
  if (importers.length > 0) {
    score += Math.min(0.15, importers.length * 0.03);
    reasons.push(`import fan-in ${importers.length}`);
  }
  if (SECURITY_PATTERN.test(`${node.filePath} ${node.name}`)) {
    score += 0.2;
    reasons.push("security-sensitive keyword");
  }
  if (ROUTE_PATTERN.test(`${node.filePath} ${node.name}`)) {
    score += 0.15;
    reasons.push("route/API entrypoint keyword");
  }
  if (isPublicPackageEntrypoint(store, node)) {
    score += 0.25;
    reasons.push("public package entrypoint");
  }
  if (
    hasCrossPackageRelationship(
      node.filePath,
      [...incoming, ...store.getEdgesBySource(node.qualifiedName)].map((edge) => edge.filePath),
    )
  ) {
    score += 0.1;
    reasons.push("cross-package relationship");
  }

  const capped = Math.min(1, Number(score.toFixed(2)));
  return {
    node,
    score: capped,
    severity: capped >= 0.8 ? "high" : capped >= 0.5 ? "medium" : "low",
    reasons,
  };
}

function isPublicPackageEntrypoint(store: GraphStore, node: GraphNodeRecord): boolean {
  return store
    .getEdgesByTarget(node.filePath)
    .some((edge) => edge.kind === "EXPORTS" && edge.sourceQualified.startsWith("package:"));
}

function hasCrossPackageRelationship(filePath: string, relatedFiles: string[]): boolean {
  const rootPackage = packageSegment(filePath);
  return relatedFiles.some((related) => packageSegment(related) !== rootPackage);
}

function packageSegment(path: string): string {
  const parts = path.split("/");
  const packageIndex = parts.findIndex((part) => part === "packages" || part === "apps");
  return packageIndex >= 0 ? parts.slice(0, packageIndex + 2).join("/") : (parts[0] ?? "");
}
