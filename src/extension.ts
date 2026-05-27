/**
 * Pi extension bootstrap.
 *
 * Registers CRG commands, LLM tools, automatic context injection, footer status,
 * and best-effort incremental updates after edit/write tool results.
 */

import { debounceIncrementalUpdate, registerGraphBuildCommands } from "./commands/build";
import { captureReviewOutput, registerReviewCommands } from "./commands/review";
import { getDatabasePath, registerRepoCommands } from "./commands/status";
import { buildReviewContext } from "./context/reviewContext";
import { computeFreshnessState } from "./graph/maintenance";
import { initializeGraphSchema } from "./graph/schema";
import { GraphStore } from "./graph/store";
import { loadRepoConfig } from "./repo/config";
import { identifyRepo } from "./repo/identify";
import { openSqliteAdapter } from "./sqlite/adapter";
import { registerCrgTools } from "./tools/register";

const CONTEXT_PROMPT_PATTERN =
  /\b(implement|debug|fix|review|refactor|test|bug|error|impact|risk|change|changes)\b/iu;

/** Minimal Pi extension contract required by current implementation. */
interface ExtensionAPI {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: { cwd: string; hasUI?: boolean; ui: StatusUI }): Promise<void>;
    },
  ): void;
  registerTool?(tool: unknown): void;
  sendUserMessage?(
    message: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ): void | Promise<void>;
  on?(event: string, handler: any): void;
}

/** Minimal status UI contract used by current command and lifecycle hooks. */
interface StatusUI {
  notify?(message: string, level: "info" | "warning" | "error"): void;
  setStatus?(key: string, value: string | undefined): void;
  editor?(title: string, content: string): void | Promise<void>;
}

/** Register Pi extension commands, tools, and lifecycle hooks. */
export default async function codeReviewGraphExtension(pi: ExtensionAPI): Promise<void> {
  registerRepoCommands(pi);
  registerGraphBuildCommands(pi);
  registerReviewCommands(pi);
  registerCrgTools(pi);

  pi.on?.("message_end", async (event: unknown, ctx: { hasUI?: boolean; ui?: StatusUI }) => {
    const data = asRecord(event);
    const message = asRecord(data?.message);
    if (message?.role !== "assistant") return;
    const text = extractMessageText(message);
    if (!text.includes("pi-code-review-graph-json")) return;
    captureReviewOutput(text);
    ctx.ui?.notify?.("CRG structured review captured. Run /crg-review-panel to inspect.", "info");
  });

  pi.on?.("before_agent_start", async (event: unknown, ctx: { cwd: string; ui?: StatusUI }) => {
    const data = asRecord(event);
    const prompt = typeof data?.prompt === "string" ? data.prompt : "";
    if (!CONTEXT_PROMPT_PATTERN.test(prompt)) return undefined;

    const context = await buildInjectedContext(ctx).catch((error) => {
      ctx.ui?.setStatus?.("crg", "crg: stale");
      return `# pi-code-review-graph\n- warning: graph context unavailable: ${(error as Error).message}`;
    });
    if (!context) return undefined;

    return {
      message: {
        customType: "pi-code-review-graph-context",
        content: context,
        display: false,
      },
    };
  });

  pi.on?.("tool_result", async (event: unknown, ctx: { cwd: string; ui?: StatusUI }) => {
    const data = asRecord(event);
    if (data?.toolName !== "edit" && data?.toolName !== "write") return undefined;
    if (data.isError === true) return undefined;

    const enabled = await isAutoUpdateEnabled(ctx.cwd).catch(() => false);
    if (!enabled) return undefined;

    const touchedPath = extractTouchedPath(data);
    ctx.ui?.setStatus?.("crg", touchedPath ? `crg: updating ${touchedPath}` : "crg: updating");
    debounceIncrementalUpdate({ cwd: ctx.cwd, ui: createCommandStatusUi(ctx.ui) }).catch(
      (error) => {
        ctx.ui?.setStatus?.("crg", "crg: stale");
        ctx.ui?.notify?.(`CRG auto-update warning: ${(error as Error).message}`, "warning");
      },
    );
    return undefined;
  });

  pi.on?.("session_start", async (_event: unknown, ctx: { cwd: string; ui?: StatusUI }) => {
    const status = await readFooterStatus(ctx.cwd).catch(() => "ready");
    ctx.ui?.setStatus?.("crg", `crg: ${status}`);
    ctx.ui?.notify?.("pi-code-review-graph loaded. Use /crg-enable or /crg-status.", "info");
  });
}

async function buildInjectedContext(ctx: {
  cwd: string;
  ui?: StatusUI;
}): Promise<string | undefined> {
  const identity = await identifyRepo(ctx.cwd);
  const loaded = await loadRepoConfig(identity.repoRoot);
  if (!loaded.config.enabled || !loaded.config.autoInjectContext) return undefined;

  const adapter = await openSqliteAdapter(getDatabasePath(identity.repoRoot));
  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const stats = store.getStats();
    const review = await buildReviewContext({
      repoRoot: identity.repoRoot,
      config: loaded.config,
      store,
    });
    const freshness = computeFreshnessState(identity.repoRoot, loaded.config, store);
    const staleWarning = freshness.stale
      ? `\n- freshness: stale; reasons: ${freshness.reasons.join(", ")}`
      : `\n- freshness: ${stats.lastUpdatedAt ? new Date(stats.lastUpdatedAt).toISOString() : "never built"}`;
    const text = [`# pi-code-review-graph hidden context`, staleWarning, review.text].join("\n");
    return text.length > loaded.config.maxContextChars
      ? `${text.slice(0, loaded.config.maxContextChars)}\n[truncated]`
      : text;
  } finally {
    adapter.close();
  }
}

async function isAutoUpdateEnabled(cwd: string): Promise<boolean> {
  const identity = await identifyRepo(cwd);
  const loaded = await loadRepoConfig(identity.repoRoot);
  return loaded.config.enabled && loaded.config.autoUpdateAfterEdit;
}

async function readFooterStatus(cwd: string): Promise<string> {
  const identity = await identifyRepo(cwd);
  const loaded = await loadRepoConfig(identity.repoRoot);
  if (!loaded.config.enabled) return "disabled";
  const adapter = await openSqliteAdapter(getDatabasePath(identity.repoRoot));
  try {
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    const freshness = computeFreshnessState(identity.repoRoot, loaded.config, store);
    return freshness.stale ? "stale" : "enabled";
  } finally {
    adapter.close();
  }
}

function createCommandStatusUi(ui: StatusUI | undefined): {
  notify(message: string, level: "info" | "warning" | "error"): void;
  setStatus?(key: string, value: string | undefined): void;
} {
  return {
    notify: ui?.notify ?? (() => undefined),
    setStatus: ui?.setStatus,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractMessageText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      const record = asRecord(part);
      return typeof record?.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractTouchedPath(event: Record<string, unknown>): string | undefined {
  const input = event.input as Record<string, unknown> | undefined;
  const direct = input?.path;
  if (typeof direct === "string") return direct;
  const edits = input?.edits;
  if (Array.isArray(edits)) {
    const path = (edits[0] as Record<string, unknown> | undefined)?.path;
    if (typeof path === "string") return path;
  }
  return undefined;
}
