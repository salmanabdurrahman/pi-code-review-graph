/** Impact and review workflow commands. */

import { access } from "node:fs/promises";
import { buildReviewContext, buildReviewPrompt } from "../context/reviewContext";
import { initializeGraphSchema } from "../graph/schema";
import { GraphStore } from "../graph/store";
import { recordMetric } from "../observability/metrics";
import { loadRepoConfig } from "../repo/config";
import { identifyRepo } from "../repo/identify";
import { readReviewFeedback, summarizeReviewFeedback } from "../review/feedback";
import { openSqliteAdapter } from "../sqlite/adapter";
import { openReviewActionsUi } from "../ui/reviewActions";
import type { CrgCommandContext } from "./status";
import { getDatabasePath } from "./status";

const JSON_START = "<!-- pi-code-review-graph-json -->";
const JSON_END = "<!-- /pi-code-review-graph-json -->";
let latestReviewMarkdown: string | undefined;
let latestReviewJson: unknown;

interface ReviewCommandContext extends CrgCommandContext {
  sendUserMessage?(
    message: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): void | Promise<void>;
}

/** Register impact and review commands. */
export function registerReviewCommands(pi: {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: ReviewCommandContext): Promise<void>;
    },
  ): void;
  sendUserMessage?(
    message: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): void | Promise<void>;
}): void {
  pi.registerCommand("crg-impact", {
    description: "Show graph impact radius for changed or provided paths.",
    handler: async (args, ctx) => {
      const result = await withStore(ctx, async ({ repoRoot, config, store }) =>
        buildReviewContext({ repoRoot, config, store, focusPaths: parseArgs(args) }),
      );
      ctx.ui.notify(result.text, "info");
    },
  });

  pi.registerCommand("crg-review", {
    description: "Queue graph-aware code review prompt for current changes.",
    handler: async (args, ctx) => {
      const startedAt = Date.now();
      const identity = await identifyRepo(ctx.cwd);
      try {
        const focusPaths = parseArgs(args);
        const result = await withStore(ctx, async ({ repoRoot, config, store }) =>
          buildReviewContext({ repoRoot, config, store, focusPaths }),
        );
        const prompt = buildReviewPrompt(result, args.trim());
        latestReviewMarkdown = prompt;
        await deliverReviewPrompt(pi, ctx, prompt);
        await recordMetric(identity.repoRoot, {
          operation: "review",
          status: "success",
          durationMs: Date.now() - startedAt,
          contextChars: result.text.length,
          truncationCount: result.truncated ? 1 : 0,
        });
        ctx.ui.notify(
          "CRG review prompt queued. Assistant response should include JSON markers.",
          "info",
        );
      } catch (error) {
        await recordMetric(identity.repoRoot, {
          operation: "review",
          status: "error",
          durationMs: Date.now() - startedAt,
          error: (error as Error).message,
        }).catch(() => undefined);
        throw error;
      }
    },
  });

  pi.registerCommand("crg-review-actions", {
    description: "Open interactive actions for latest CRG review findings.",
    handler: async (_args, ctx) => {
      const findings = Array.isArray(
        (latestReviewJson as { findings?: unknown[] } | undefined)?.findings,
      )
        ? ((latestReviewJson as { findings: unknown[] }).findings as Array<{
            id?: string;
            severity?: string;
            title?: string;
            file?: string;
          }>)
        : [];
      await openReviewActionsUi(ctx, findings);
    },
  });

  pi.registerCommand("crg-review-feedback", {
    description: "Show local CRG review feedback summary.",
    handler: async (_args, ctx) => {
      const identity = await identifyRepo(ctx.cwd);
      const report = summarizeReviewFeedback(await readReviewFeedback(identity.repoRoot));
      ctx.ui.notify(
        [
          "CRG review feedback summary",
          `total: ${report.total}`,
          `byAction: ${JSON.stringify(report.byAction)}`,
          `byType: ${JSON.stringify(report.byType)}`,
          `bySeverity: ${JSON.stringify(report.bySeverity)}`,
          "note: feedback is local-only and not injected into prompts automatically.",
        ].join("\n"),
        "info",
      );
    },
  });

  pi.registerCommand("crg-review-panel", {
    description: "Open latest graph-aware review report.",
    handler: async (_args, ctx) => {
      const content = latestReviewMarkdown ?? "No latest CRG review. Run /crg-review first.";
      const panel = renderPanel(content);
      if (ctx.hasUI !== false && typeof ctx.ui.editor === "function") {
        await ctx.ui.editor("pi-code-review-graph review", panel);
        return;
      }
      ctx.ui.notify(panel, "info");
    },
  });
}

/** Deliver review prompt through Pi-supported user-message queue semantics. */
async function deliverReviewPrompt(
  pi: { sendUserMessage?: ReviewCommandContext["sendUserMessage"] },
  ctx: ReviewCommandContext,
  prompt: string,
): Promise<void> {
  if (typeof ctx.waitForIdle === "function") await ctx.waitForIdle();
  const sendUserMessage = pi.sendUserMessage ?? ctx.sendUserMessage;
  if (typeof sendUserMessage !== "function") {
    throw new Error("CRG review cannot queue prompt: Pi sendUserMessage API unavailable.");
  }
  const busy = typeof ctx.isIdle === "function" ? !ctx.isIdle() : false;
  await sendUserMessage(prompt, busy ? { deliverAs: "followUp" } : undefined);
}

/** Parse assistant text for review JSON markers and store latest report. */
export function captureReviewOutput(message: string): void {
  latestReviewMarkdown = message;
  const start = message.indexOf(JSON_START);
  const end = message.indexOf(JSON_END);
  if (start < 0 || end <= start) {
    latestReviewJson = undefined;
    return;
  }

  const raw = message.slice(start + JSON_START.length, end).trim();
  try {
    latestReviewJson = JSON.parse(raw);
  } catch {
    latestReviewJson = undefined;
  }
}

async function withStore<T>(
  ctx: CrgCommandContext,
  handler: (args: {
    repoRoot: string;
    config: Awaited<ReturnType<typeof loadRepoConfig>>["config"];
    store: GraphStore;
  }) => Promise<T>,
): Promise<T> {
  const identity = await identifyRepo(ctx.cwd);
  const loadedConfig = await loadRepoConfig(identity.repoRoot);
  if (!loadedConfig.config.enabled) {
    throw new Error("CRG disabled for this repo. Run /crg-enable first.");
  }
  const dbPath = getDatabasePath(identity.repoRoot);
  await access(dbPath).catch(() => {
    throw new Error("CRG DB missing. Run /crg-enable and /crg-build first.");
  });
  const adapter = await openSqliteAdapter(dbPath);
  try {
    initializeGraphSchema(adapter);
    return await handler({
      repoRoot: identity.repoRoot,
      config: loadedConfig.config,
      store: new GraphStore(adapter),
    });
  } finally {
    adapter.close();
  }
}

function parseArgs(args: string): string[] {
  return args
    .split(/\s+/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => !part.startsWith("-"))
    .map(normalizeFocusPath)
    .filter((part): part is string => part !== undefined);
}

function normalizeFocusPath(path: string): string | undefined {
  const normalized = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.includes("\0")
  ) {
    return undefined;
  }
  return normalized;
}

function renderPanel(content: string): string {
  const findings = Array.isArray(
    (latestReviewJson as { findings?: unknown[] } | undefined)?.findings,
  )
    ? (latestReviewJson as { findings: unknown[] }).findings.length
    : "unknown";
  const readiness =
    (latestReviewJson as { readinessScore?: unknown } | undefined)?.readinessScore ?? "unknown";
  return [
    `# CRG review panel`,
    `findings: ${findings}`,
    `readinessScore: ${readiness}`,
    "",
    content,
  ].join("\n");
}
