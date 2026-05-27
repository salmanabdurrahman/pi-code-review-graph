/** Command integration tests cover repo enablement, status, build, and safe runtime fallback behavior. */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import extension from "../index";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeRepoFile(root: string, path: string, content: string): Promise<void> {
  const absolutePath = join(root, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content, "utf8");
}

type MockUI = {
  notify(message: string, level: "info" | "error" | "warn" | "success"): void;
  setStatus?(key: string, value: string): void;
};

test("extension registers repo commands", async () => {
  const commands = new Map<
    string,
    { description: string; handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void> }
  >();

  await extension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
  });

  expect(commands.has("crg-enable")).toBe(true);
  expect(commands.has("crg-disable")).toBe(true);
  expect(commands.has("crg-status")).toBe(true);
  expect(commands.has("crg-build")).toBe(true);
  expect(commands.has("crg-update")).toBe(true);
});

test("/crg-enable creates config and /crg-status reports stats", async () => {
  const root = await makeTempDir("crg-command-");
  const commands = new Map<
    string,
    { description: string; handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void> }
  >();

  await extension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
  });

  const notices: Array<{ message: string; level: string }> = [];
  const statuses: Array<{ key: string; value: string }> = [];
  const ui: MockUI = {
    notify: (message, level) => notices.push({ message, level }),
    setStatus: (key, value) => statuses.push({ key, value }),
  };

  try {
    await commands.get("crg-enable")?.handler("", { cwd: root, ui });
    const configText = await readFile(join(root, ".pi", "code-review-graph.json"), "utf8");
    expect(configText).toContain('"enabled": true');

    await commands.get("crg-status")?.handler("", { cwd: root, ui });
    expect(notices.at(-1)?.message).toContain("dbExists: true");
    expect(notices.at(-1)?.message).toContain("nodes: 0");
    expect(notices.at(-1)?.message).toContain("staleReasons: graph never built");
    expect(statuses.at(-1)).toEqual({ key: "crg", value: "crg: stale" });

    await commands.get("crg-disable")?.handler("", { cwd: root, ui });
    const disabledConfig = await readFile(join(root, ".pi", "code-review-graph.json"), "utf8");
    expect(disabledConfig).toContain('"enabled": false');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/crg-build skips missing language runtimes without failing mixed repos", async () => {
  const root = await makeTempDir("crg-runtime-fallback-");
  const originalPath = process.env.PATH;
  const commands = new Map<
    string,
    { description: string; handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void> }
  >();

  await extension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
  });

  const notices: Array<{ message: string; level: string }> = [];
  const ui: MockUI = {
    notify: (message, level) => notices.push({ message, level }),
    setStatus: () => undefined,
  };

  try {
    await writeRepoFile(root, "src/index.ts", "export const run = () => 1;\n");
    await writeRepoFile(root, "app.py", "def run():\n    return 1\n");
    await writeRepoFile(root, "main.go", "package main\n\nfunc Run() {}\n");

    await commands.get("crg-enable")?.handler("", { cwd: root, ui });
    process.env.PATH = "";
    await commands.get("crg-build")?.handler("", { cwd: root, ui });

    const message = notices.at(-1)?.message ?? "";
    expect(message).toContain("filesSeen: 3");
    expect(message).not.toContain("filesParsed: 3");
    expect(message).toContain("go parser unavailable");
  } finally {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});
