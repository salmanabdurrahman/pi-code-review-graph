/** Extension smoke tests verify registration works in minimal Pi-like hosts. */

import { expect, test } from "bun:test";
import extension from "../index";

test("extension factory registers /crg-status and session status hook", async () => {
  const commands = new Map<
    string,
    {
      description: string;
      handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void>;
    }
  >();
  const handlers = new Map<
    string,
    (event: unknown, ctx: { cwd: string; ui: MockUI }) => void | Promise<void>
  >();
  const tools: string[] = [];

  await expect(
    extension({
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
      on: (event, handler) => {
        handlers.set(event, handler);
      },
      registerTool: (tool: { name: string }) => {
        tools.push(tool.name);
      },
    }),
  ).resolves.toBeUndefined();

  expect(commands.has("crg-status")).toBe(true);
  expect(handlers.has("session_start")).toBe(true);
  expect(handlers.has("before_agent_start")).toBe(true);
  expect(handlers.has("tool_result")).toBe(true);
  expect(tools).toEqual([
    "crg_build_or_update_graph",
    "crg_get_minimal_context",
    "crg_detect_changes",
    "crg_get_impact_radius",
    "crg_query_graph",
    "crg_search_symbols",
    "crg_get_review_context",
    "crg_stats",
  ]);
});

test("message_end assistant hook captures structured review output", async () => {
  const handlers = new Map<string, (event: unknown, ctx: any) => void | Promise<void>>();
  await extension({
    registerCommand: () => undefined,
    registerTool: () => undefined,
    on: (event, handler) => handlers.set(event, handler),
  });

  const notices: Array<{ message: string; level: string }> = [];
  await handlers.get("message_end")?.(
    {
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '<!-- pi-code-review-graph-json -->\n{"findings":[],"readinessScore":100}\n<!-- /pi-code-review-graph-json -->',
          },
        ],
      },
    },
    {
      hasUI: true,
      ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
    },
  );

  expect(notices).toEqual([
    { message: "CRG structured review captured. Run /crg-review-panel to inspect.", level: "info" },
  ]);
});

test("/crg-status reports disabled repo when config missing", async () => {
  const commands = new Map<
    string,
    {
      description: string;
      handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void>;
    }
  >();
  await extension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
  });

  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string }> = [];

  const repoRoot = await Bun.$`mktemp -d`.text();

  await commands.get("crg-status")?.handler("", {
    cwd: repoRoot.trim(),
    ui: {
      notify: (message, level) => {
        notices.push({ message, level });
      },
      setStatus: (key, value) => {
        statuses.push({ key, value });
      },
    },
  });

  expect(notices[0]?.message).toContain("crg: disabled");
  expect(notices[0]?.message).toContain("dbExists: false");
  expect(statuses).toEqual([{ key: "crg", value: "crg: disabled" }]);

  await Bun.$`rm -rf ${repoRoot.trim()}`;
});

type MockUI = {
  notify(message: string, level: "info" | "error" | "warning"): void;
  setStatus?(key: string, value: string): void;
};
