/** Command execution context exposed to CRG commands by Pi runtime. */
export interface CrgCommandContext {
  cwd: string;
  /** UI helpers used for lightweight status and notification feedback. */
  ui: {
    notify(message: string, level: "info" | "error" | "warn" | "success"): void;
    setStatus?(key: string, value: string): void;
  };
}

/** Register `/crg-status` command for phase 0 skeleton. */
export function registerStatusCommand(pi: {
  registerCommand(
    name: string,
    command: {
      description: string;
      handler(args: string, ctx: CrgCommandContext): Promise<void>;
    },
  ): void;
}): void {
  pi.registerCommand("crg-status", {
    description: "Show code review graph status for current repo.",
    handler: async (_args, ctx) => {
      const message = `crg: not enabled for ${ctx.cwd}`;
      ctx.ui.setStatus?.("crg", "crg: disabled");
      ctx.ui.notify(`${message}. Run /crg-enable after phase 1.`, "info");
    },
  });
}
