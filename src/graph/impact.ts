/** Impact radius analysis over graph edges. */

import type { GraphEdgeRecord, GraphNodeRecord, GraphStore } from "./store";

/** Bounded impact traversal options. */
export interface ImpactOptions {
  maxDepth: number;
  maxNodes: number;
}

/** Graph impact result consumed by review context and commands. */
export interface ImpactResult {
  changedNodes: GraphNodeRecord[];
  impactedNodes: GraphNodeRecord[];
  impactedFiles: string[];
  testFiles: string[];
  connectingEdges: GraphEdgeRecord[];
  truncated: boolean;
}

/** Map diff line ranges to graph nodes, with file-level fallback. */
export function mapChangedRangesToNodes(
  store: GraphStore,
  changes: Array<{ path: string; ranges: Array<{ start: number; end: number }> }>,
): GraphNodeRecord[] {
  const byQualified = new Map<string, GraphNodeRecord>();
  for (const change of changes) {
    const nodes = store.getNodesByFile(change.path);
    const matched = nodes.filter((node) =>
      change.ranges.some((range) => overlaps(node.lineStart, node.lineEnd, range.start, range.end)),
    );
    const symbolMatches = matched.filter((node) => node.kind !== "File");
    for (const node of symbolMatches.length > 0
      ? symbolMatches
      : matched.length > 0
        ? matched
        : nodes) {
      byQualified.set(node.qualifiedName, node);
    }
  }
  return [...byQualified.values()].sort((left, right) =>
    left.qualifiedName.localeCompare(right.qualifiedName),
  );
}

/** Traverse incoming and outgoing edges from changed nodes using bounded BFS. */
export function getImpactRadius(
  store: GraphStore,
  changedNodes: GraphNodeRecord[],
  options: ImpactOptions,
): ImpactResult {
  const visited = new Set<string>();
  const impacted = new Map<string, GraphNodeRecord>();
  const edges = new Map<string, GraphEdgeRecord>();
  const queue = changedNodes.map((node) => ({ qn: node.qualifiedName, depth: 0 }));
  let truncated = false;

  for (const node of changedNodes) {
    visited.add(node.qualifiedName);
    impacted.set(node.qualifiedName, node);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= options.maxDepth) {
      continue;
    }

    const neighbors = [
      ...store.getEdgesBySource(current.qn).map((edge) => ({ edge, next: edge.targetQualified })),
      ...store.getEdgesByTarget(current.qn).map((edge) => ({ edge, next: edge.sourceQualified })),
    ];

    for (const neighbor of neighbors) {
      edges.set(edgeKey(neighbor.edge), neighbor.edge);
      if (visited.has(neighbor.next)) {
        continue;
      }
      if (visited.size >= options.maxNodes) {
        truncated = true;
        continue;
      }
      const nextNode = store.getNodeByQualifiedName(neighbor.next);
      if (!nextNode) {
        continue;
      }
      visited.add(neighbor.next);
      impacted.set(neighbor.next, nextNode);
      queue.push({ qn: neighbor.next, depth: current.depth + 1 });
    }
  }

  const impactedNodes = [...impacted.values()].sort((left, right) =>
    left.qualifiedName.localeCompare(right.qualifiedName),
  );
  const impactedFiles = [...new Set(impactedNodes.map((node) => node.filePath))].sort();
  const testFiles = [
    ...new Set(
      impactedNodes
        .filter((node) => node.isTest || node.kind === "Test")
        .map((node) => node.filePath),
    ),
  ].sort();

  return {
    changedNodes,
    impactedNodes,
    impactedFiles,
    testFiles,
    connectingEdges: [...edges.values()],
    truncated,
  };
}

function overlaps(
  lineStart: number | null,
  lineEnd: number | null,
  start: number,
  end: number,
): boolean {
  if (lineStart === null || lineEnd === null) {
    return false;
  }
  return lineStart <= end && lineEnd >= start;
}

function edgeKey(edge: GraphEdgeRecord): string {
  return `${edge.kind}\u0000${edge.sourceQualified}\u0000${edge.targetQualified}\u0000${edge.line}`;
}
