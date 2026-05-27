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
  const handlers = new Map<string, (event: unknown, ctx: { ui: MockUI }) => void | Promise<void>>();

  await expect(
    extension({
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    }),
  ).resolves.toBeUndefined();

  expect(commands.has("crg-status")).toBe(true);
  expect(handlers.has("session_start")).toBe(true);
});

test("/crg-status reports repo not enabled in phase 0", async () => {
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

  await commands.get("crg-status")?.handler("", {
    cwd: "/repo/demo",
    ui: {
      notify: (message, level) => {
        notices.push({ message, level });
      },
      setStatus: (key, value) => {
        statuses.push({ key, value });
      },
    },
  });

  expect(notices).toEqual([
    {
      message: "crg: not enabled for /repo/demo. Run /crg-enable after phase 1.",
      level: "info",
    },
  ]);
  expect(statuses).toEqual([{ key: "crg", value: "crg: disabled" }]);
});

type MockUI = {
  notify(message: string, level: "info" | "error" | "warn" | "success"): void;
  setStatus?(key: string, value: string): void;
};
