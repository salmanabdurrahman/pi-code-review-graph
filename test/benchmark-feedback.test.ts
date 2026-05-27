/** Tests for benchmark harness and local review feedback loop. */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBenchmarks } from "../src/benchmark/harness";
import {
  appendReviewFeedback,
  readReviewFeedback,
  summarizeReviewFeedback,
} from "../src/review/feedback";

describe("benchmark harness", () => {
  test("emits stable JSON metrics for generated small fixture", async () => {
    const [result] = await runBenchmarks(["small"]);
    expect(result).toBeDefined();
    if (!result) throw new Error("benchmark result missing");

    expect(result.size).toBe("small");
    expect(result.files).toBe(8);
    expect(result.fullBuildDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.incrementalDurationMs).toBeGreaterThanOrEqual(0);
    expect(result.dbSizeBytes).toBeGreaterThan(0);
    expect(result.contextChars).toBeGreaterThan(0);
    expect(result.nodes).toBeGreaterThan(0);
    expect(result.edges).toBeGreaterThan(0);
  });
});

describe("review feedback", () => {
  test("stores local-only feedback and summarizes recurring finding types", async () => {
    const repoRoot = await mkdtemp(join(tmpdir(), "crg-feedback-"));
    try {
      await appendReviewFeedback(repoRoot, {
        findingId: "f1",
        action: "useful",
        severity: "P1",
        type: "security",
        file: "src/auth.ts",
        title: "Token check bypass",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await appendReviewFeedback(repoRoot, {
        findingId: "f2",
        action: "false-positive",
        severity: "P3",
        type: "docs",
        file: "README.md",
        title: "Missing docs",
        createdAt: "2026-01-01T00:00:01.000Z",
      });

      const report = summarizeReviewFeedback(await readReviewFeedback(repoRoot));

      expect(report).toEqual({
        total: 2,
        byAction: { useful: 1, "false-positive": 1 },
        byType: { security: 1, docs: 1 },
        bySeverity: { P1: 1, P3: 1 },
      });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
});
