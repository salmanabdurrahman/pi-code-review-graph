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
  notify(message: string, level: "info" | "error" | "warn" | "success"): void;
  setStatus?(key: string, value: string): void;
};
