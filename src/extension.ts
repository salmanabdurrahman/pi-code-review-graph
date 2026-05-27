/**
 * Phase 0 extension bootstrap.
 *
 * This file keeps Pi integration surface intentionally small until repo config,
 * graph storage, and richer commands land in later phases.
 */
import { registerStatusCommand } from "./commands/status";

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
    handler: (event: unknown, ctx: { ui: StatusUI }) => void | Promise<void>,
  ): void;
}

/** Minimal status UI contract used by current command and lifecycle hooks. */
interface StatusUI {
  notify(message: string, level: "info" | "error" | "warn" | "success"): void;
  setStatus?(key: string, value: string): void;
}

/**
 * Register phase 0 Pi extension skeleton.
 *
 * Current behavior stays intentionally small:
 * - exposes `/crg-status`
 * - sets footer status on session start
 * - reports repo as not enabled until phase 1 config lands
 */
export default async function codeReviewGraphExtension(pi: ExtensionAPI): Promise<void> {
  registerStatusCommand(pi);

  pi.on?.("session_start", async (_event, ctx) => {
    ctx.ui.setStatus?.("crg", "crg: ready");
    ctx.ui.notify("pi-code-review-graph loaded. Use /crg-status.", "info");
  });
}
