/** Local-only feedback store for CRG review finding actions. */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** User action recorded for one review finding. */
export interface ReviewFeedbackEntry {
  findingId: string;
  action: "useful" | "false-positive" | "queue-fix";
  severity?: string;
  type?: string;
  file?: string;
  title?: string;
  createdAt: string;
}

/** Summary grouped by finding type/action for quality review. */
export interface ReviewFeedbackReport {
  total: number;
  byAction: Record<string, number>;
  byType: Record<string, number>;
  bySeverity: Record<string, number>;
}

/** Append one local feedback entry under repo `.pi`; never sends telemetry. */
export async function appendReviewFeedback(
  repoRoot: string,
  entry: ReviewFeedbackEntry,
): Promise<void> {
  const path = getFeedbackPath(repoRoot);
  await mkdir(dirname(path), { recursive: true });
  const previous = await readFile(path, "utf8").catch(() => "");
  await writeFile(path, `${previous}${JSON.stringify(entry)}\n`);
}

/** Read feedback entries from local JSONL store, skipping corrupt lines. */
export async function readReviewFeedback(repoRoot: string): Promise<ReviewFeedbackEntry[]> {
  const path = getFeedbackPath(repoRoot);
  const content = await readFile(path, "utf8").catch(() => "");
  return content
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as ReviewFeedbackEntry];
      } catch {
        return [];
      }
    });
}

/** Summarize feedback signals without changing future prompts automatically. */
export function summarizeReviewFeedback(entries: ReviewFeedbackEntry[]): ReviewFeedbackReport {
  const report: ReviewFeedbackReport = {
    total: entries.length,
    byAction: {},
    byType: {},
    bySeverity: {},
  };
  for (const entry of entries) {
    increment(report.byAction, entry.action);
    increment(report.byType, entry.type ?? "unknown");
    increment(report.bySeverity, entry.severity ?? "unknown");
  }
  return report;
}

function getFeedbackPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "code-review-graph", "review-feedback.jsonl");
}

function increment(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}
