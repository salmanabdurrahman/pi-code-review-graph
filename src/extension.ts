/**
 * Pi extension bootstrap.
 *
 * Current behavior:
 * - exposes `/crg-enable`, `/crg-disable`, `/crg-status`
 * - sets footer status on session start
 * - keeps repo config and SQLite storage local to repo
 */

import { registerGraphBuildCommands } from "./commands/build";
import { captureReviewOutput, registerReviewCommands } from "./commands/review";
import { registerRepoCommands } from "./commands/status";

/** Minimal Pi extension contract required by current implementation. */
interface ExtensionAPI {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: { cwd: string; ui: StatusUI }): Promise<void>;
    },
  ): void;
  on?(
    event: string,
    handler: (event: unknown, ctx: { cwd: string; ui: StatusUI }) => void | Promise<void>,
  ): void;
}

/** Minimal status UI contract used by current command and lifecycle hooks. */
interface StatusUI {
  notify(message: string, level: "info" | "error" | "warn" | "success"): void;
  setStatus?(key: string, value: string): void;
}

/** Register Pi extension commands and lifecycle hooks. */
export default async function codeReviewGraphExtension(pi: ExtensionAPI): Promise<void> {
  registerRepoCommands(pi);
  registerGraphBuildCommands(pi);
  registerReviewCommands(pi);

  pi.on?.("assistant_message", async (event) => {
    const message =
      typeof event === "string"
        ? event
        : ((event as { message?: string; content?: string })?.message ??
          (event as { content?: string })?.content);
    if (typeof message === "string" && message.includes("pi-code-review-graph-json")) {
      captureReviewOutput(message);
    }
  });

  pi.on?.("session_start", async (_event, ctx) => {
    ctx.ui.setStatus?.("crg", "crg: ready");
    ctx.ui.notify("pi-code-review-graph loaded. Use /crg-enable or /crg-status.", "info");
  });
}
