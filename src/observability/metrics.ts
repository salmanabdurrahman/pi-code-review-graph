/**
 * Local-only JSONL metrics for debugging graph performance without telemetry.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Operation names recorded by local CRG observability. */
export type CrgMetricOperation = "build" | "update" | "review" | "tool";

/** Privacy-preserving metric event stored under repo-local .pi directory. */
export interface CrgMetricEvent {
  timestamp: string;
  operation: CrgMetricOperation;
  status: "success" | "error";
  durationMs: number;
  filesParsed?: number;
  filesSkipped?: number;
  nodes?: number;
  edges?: number;
  contextChars?: number;
  truncationCount?: number;
  error?: string;
}

/** Return repo-local metrics JSONL path. */
export function getMetricsPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "code-review-graph", "metrics.jsonl");
}

/** Append one local metric event. Network and external exporters are never used. */
export async function recordMetric(
  repoRoot: string,
  event: Omit<CrgMetricEvent, "timestamp">,
): Promise<void> {
  const metric: CrgMetricEvent = sanitizeMetric({ timestamp: new Date().toISOString(), ...event });
  const path = getMetricsPath(repoRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(metric)}\n`, { flag: "a" });
}

/** Read recent local metric events, ignoring malformed partial lines. */
export async function readRecentMetrics(repoRoot: string, limit = 20): Promise<CrgMetricEvent[]> {
  const path = getMetricsPath(repoRoot);
  try {
    await stat(path);
  } catch {
    return [];
  }

  const lines = (await readFile(path, "utf8")).trim().split("\n").filter(Boolean);
  return lines
    .slice(Math.max(0, lines.length - Math.max(1, limit)))
    .map((line) => parseMetricLine(line))
    .filter((event): event is CrgMetricEvent => event !== undefined);
}

/** Build compact metrics report for /crg-status --metrics. */
export function summarizeMetrics(events: CrgMetricEvent[]): string[] {
  if (events.length === 0) return ["metrics: none"];
  const totals = new Map<string, { count: number; errors: number; durationMs: number }>();
  for (const event of events) {
    const current = totals.get(event.operation) ?? { count: 0, errors: 0, durationMs: 0 };
    current.count += 1;
    current.durationMs += event.durationMs;
    if (event.status === "error") current.errors += 1;
    totals.set(event.operation, current);
  }

  return [
    `metrics: last ${events.length}`,
    ...[...totals.entries()].map(
      ([operation, value]) =>
        `${operation}: count=${value.count} errors=${value.errors} avgDurationMs=${Math.round(value.durationMs / value.count)}`,
    ),
    "recent:",
    ...events
      .slice(-5)
      .map(
        (event) =>
          `${event.timestamp} ${event.operation} ${event.status} durationMs=${event.durationMs} filesParsed=${event.filesParsed ?? 0} filesSkipped=${event.filesSkipped ?? 0} nodes=${event.nodes ?? 0} edges=${event.edges ?? 0} contextChars=${event.contextChars ?? 0} truncations=${event.truncationCount ?? 0}${event.error ? ` error=${event.error}` : ""}`,
      ),
  ];
}

function sanitizeMetric(metric: CrgMetricEvent): CrgMetricEvent {
  if (!metric.error) return metric;
  return {
    ...metric,
    error: metric.error
      .replace(/(?:[A-Za-z]:)?(?:\.\.?\/|\/)[^\s"']+/gu, "[path]")
      .replace(/(SECRET|TOKEN|KEY|PASSWORD)=\S+/giu, "$1=[redacted]")
      .slice(0, 500),
  };
}

function parseMetricLine(line: string): CrgMetricEvent | undefined {
  try {
    const value = JSON.parse(line) as CrgMetricEvent;
    return typeof value.timestamp === "string" && typeof value.operation === "string"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}
