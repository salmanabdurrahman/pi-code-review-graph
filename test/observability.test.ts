/** Tests for local-only metrics privacy and status reporting. */

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index";
import { readRecentMetrics, recordMetric, summarizeMetrics } from "../src/observability/metrics";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("local metrics write JSONL and summarize without network exporters", async () => {
  const root = await makeTempDir("crg-metrics-");
  try {
    await recordMetric(root, {
      operation: "build",
      status: "success",
      durationMs: 12,
      filesParsed: 2,
      filesSkipped: 1,
      nodes: 4,
      edges: 3,
      truncationCount: 0,
    });
    await recordMetric(root, {
      operation: "review",
      status: "error",
      durationMs: 5,
      contextChars: 100,
      truncationCount: 1,
      error: "boom",
    });

    const events = await readRecentMetrics(root, 10);
    expect(events).toHaveLength(2);
    expect(events.at(0)?.operation).toBe("build");
    expect(events.at(1)?.error).toBe("boom");
    expect(summarizeMetrics(events).join("\n")).toContain("review: count=1 errors=1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("local metrics redact secret-like error values", async () => {
  const root = await makeTempDir("crg-metrics-redact-");
  try {
    await recordMetric(root, {
      operation: "tool",
      status: "error",
      durationMs: 1,
      error: "failed TOKEN=abc123 PASSWORD=hunter2",
    });

    const events = await readRecentMetrics(root, 10);
    expect(events.at(0)?.error).toContain("TOKEN=[redacted]");
    expect(events.at(0)?.error).toContain("PASSWORD=[redacted]");
    expect(events.at(0)?.error).not.toContain("abc123");
    expect(events.at(0)?.error).not.toContain("hunter2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/crg-status --metrics reports local metrics", async () => {
  const root = await makeTempDir("crg-status-metrics-");
  const commands = new Map<
    string,
    {
      description: string;
      handler(
        args: string,
        ctx: {
          cwd: string;
          ui: {
            notify(message: string, level: string): void;
            setStatus?(key: string, value: string): void;
          };
        },
      ): Promise<void>;
    }
  >();

  try {
    await extension({
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
    });
    await recordMetric(root, { operation: "update", status: "success", durationMs: 9 });

    const notices: string[] = [];
    const ui = { notify: (message: string) => notices.push(message), setStatus: () => undefined };
    await commands.get("crg-status")?.handler("--metrics", { cwd: root, ui });

    expect(notices.at(-1)).toContain("metrics: last 1");
    expect(notices.at(-1)).toContain("update: count=1 errors=0");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
