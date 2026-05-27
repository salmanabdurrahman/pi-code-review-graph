/**
 * Phase 1 extension bootstrap.
 *
 * Current behavior:
 * - exposes `/crg-enable`, `/crg-disable`, `/crg-status`
 * - sets footer status on session start
 * - keeps repo config and SQLite storage local to repo
 */
import { registerGraphBuildCommands } from "./commands/build";
import { registerRepoCommands } from "./commands/status";

/** Minimal Pi extension contract required by current phase implementation. */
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

/** Register phase 1 Pi extension skeleton. */
export default async function codeReviewGraphExtension(pi: ExtensionAPI): Promise<void> {
  registerRepoCommands(pi);
  registerGraphBuildCommands(pi);

  pi.on?.("session_start", async (_event, ctx) => {
    ctx.ui.setStatus?.("crg", "crg: ready");
    ctx.ui.notify("pi-code-review-graph loaded. Use /crg-enable or /crg-status.", "info");
  });
}
