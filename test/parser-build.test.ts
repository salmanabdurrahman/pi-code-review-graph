/** Parser and build integration tests cover source filtering, TS graph extraction, and incremental updates. */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import extension from "../index";
import { initializeGraphSchema } from "../src/graph/schema";
import { GraphStore } from "../src/graph/store";
import { createTypeScriptParserContext, parseTypeScriptFile } from "../src/parser/typescriptParser";
import { DEFAULT_CONFIG } from "../src/repo/config";
import { collectRepoSourceFiles } from "../src/repo/files";
import { openSqliteAdapter } from "../src/sqlite/adapter";

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
}

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function writeRepoFile(root: string, path: string, content: string): Promise<void> {
  const absolutePath = join(root, path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, content, "utf8");
}

test("collectRepoSourceFiles filters unsupported, oversized, excluded, and secret files", async () => {
  const root = await makeTempDir("crg-files-");

  try {
    await writeRepoFile(root, "src/keep.ts", "export const keep = 1;\n");
    await writeRepoFile(root, "src/skip.txt", "nope\n");
    await writeRepoFile(root, "dist/out.ts", "export const out = 1;\n");
    await writeRepoFile(root, ".env", "SECRET=1\n");
    await writeRepoFile(root, "keys/id_rsa", "-----BEGIN PRIVATE KEY-----\nabc\n");
    await writeRepoFile(root, "src/huge.ts", `${"x".repeat(400_000)}\n`);

    const files = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
    expect(files.map((file) => file.relativePath)).toEqual(["src/keep.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TypeScript parser extracts declarations, imports, calls, exports, tests, and tested_by edges", async () => {
  const root = await makeTempDir("crg-parser-");

  try {
    await writeRepoFile(
      root,
      "src/util.ts",
      [
        "export interface Payload { value: string }",
        "export function helper(value: string): string {",
        "  return value.toUpperCase();",
        "}",
        "export const arrow = (input: string) => helper(input);",
        "export class Greeter {",
        "  greet(name: string): string {",
        "    return helper(name);",
        "  }",
        "}",
        "export type Alias = Payload;",
      ].join("\n"),
    );
    await writeRepoFile(
      root,
      "src/feature.ts",
      [
        'import { helper, Greeter } from "./util";',
        "export function run(name: string): string {",
        "  const greeter = new Greeter();",
        "  return helper(greeter.greet(name));",
        "}",
      ].join("\n"),
    );
    await writeRepoFile(
      root,
      "src/feature.test.ts",
      ['import { run } from "./feature";', 'test("run works", () => {', '  run("pi");', "});"].join(
        "\n",
      ),
    );

    const parserContext = await createTypeScriptParserContext(root);
    const files = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
    const parsedFiles = await Promise.all(
      files.map((file) => parseTypeScriptFile(file, parserContext)),
    );
    const nodes = parsedFiles.flatMap((file) => file.nodes);
    const edges = parsedFiles.flatMap((file) => file.edges);

    expect(nodes.some((node) => node.qualifiedName === "src/util.ts::helper")).toBe(true);
    expect(nodes.some((node) => node.qualifiedName === "src/util.ts::Greeter.greet")).toBe(true);
    expect(
      nodes.some((node) => node.kind === "Type" && node.qualifiedName === "src/util.ts::Alias"),
    ).toBe(true);
    expect(
      nodes.some((node) => node.kind === "Test" && node.filePath === "src/feature.test.ts"),
    ).toBe(true);

    expect(
      edges.some(
        (edge) =>
          edge.kind === "IMPORTS_FROM" &&
          edge.sourceQualified === "src/feature.ts" &&
          edge.targetQualified === "src/util.ts",
      ),
    ).toBe(true);
    expect(
      edges.some(
        (edge) =>
          edge.kind === "EXPORTS" &&
          edge.sourceQualified === "src/util.ts" &&
          edge.targetQualified === "src/util.ts::helper",
      ),
    ).toBe(true);
    expect(
      edges.some(
        (edge) =>
          edge.kind === "CALLS" &&
          edge.sourceQualified === "src/feature.ts::run" &&
          edge.targetQualified === "src/util.ts::helper",
      ),
    ).toBe(true);
    expect(
      edges.some(
        (edge) =>
          edge.kind === "TESTED_BY" &&
          edge.sourceQualified === "src/feature.ts::run" &&
          edge.targetQualified.startsWith("src/feature.test.ts::test:"),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TypeScript parser labels JS variants and extracts inheritance plus cross-file targets", async () => {
  const root = await makeTempDir("crg-parser-hardening-");

  try {
    await writeRepoFile(
      root,
      "src/base.ts",
      "export class Base {}\nexport interface Contract {}\n",
    );
    await writeRepoFile(root, "src/index.ts", 'export { Base, Contract } from "./base";\n');
    await writeRepoFile(
      root,
      "src/impl.jsx",
      [
        'import { Base, Contract } from "./index";',
        "export class Impl extends Base implements Contract {",
        "  run() { return new Base(); }",
        "}",
      ].join("\n"),
    );
    await writeRepoFile(
      root,
      "src/impl.test.mjs",
      ['import { Impl } from "./impl.jsx";', 'test("impl", () => {', "  Impl();", "});"].join("\n"),
    );

    const parserContext = await createTypeScriptParserContext(root);
    const files = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
    const parsedFiles = await Promise.all(
      files.map((file) => parseTypeScriptFile(file, parserContext)),
    );
    const nodes = parsedFiles.flatMap((file) => file.nodes);
    const edges = parsedFiles.flatMap((file) => file.edges);

    expect(
      nodes.find((node) => node.filePath === "src/impl.jsx" && node.kind === "File")?.language,
    ).toBe("jsx");
    expect(
      nodes.find((node) => node.filePath === "src/impl.test.mjs" && node.kind === "File")?.language,
    ).toBe("mjs");
    expect(
      edges.some(
        (edge) =>
          edge.kind === "INHERITS" &&
          edge.sourceQualified === "src/impl.jsx::Impl" &&
          edge.targetQualified === "src/index.ts::Base",
      ),
    ).toBe(true);
    expect(
      edges.some(
        (edge) =>
          edge.kind === "IMPLEMENTS" &&
          edge.sourceQualified === "src/impl.jsx::Impl" &&
          edge.targetQualified === "src/index.ts::Contract",
      ),
    ).toBe(true);
    expect(
      edges.some(
        (edge) =>
          edge.kind === "TESTED_BY" &&
          edge.sourceQualified === "src/impl.jsx::Impl" &&
          edge.targetQualified.startsWith("src/impl.test.mjs::test:"),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TypeScript parser bounds pathological nesting", async () => {
  const root = await makeTempDir("crg-parser-depth-");

  try {
    await writeRepoFile(root, "src/deep.ts", `${"(".repeat(320)}value${")".repeat(320)};\n`);
    const parserContext = await createTypeScriptParserContext(root);
    const [file] = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
    if (!file) {
      throw new Error("Expected deep fixture source file.");
    }
    const parsed = await parseTypeScriptFile(file, parserContext);

    expect(parsed.nodes.some((node) => node.qualifiedName === "src/deep.ts")).toBe(true);
    expect(parsed.edges.some((edge) => edge.targetQualified === "parser-warning::max-depth")).toBe(
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("build and update commands index repo and refresh dependents", async () => {
  const root = await makeTempDir("crg-build-");
  const commands = new Map<
    string,
    { description: string; handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void> }
  >();

  type MockUI = {
    notify(message: string, level: "info" | "error" | "warning"): void;
    setStatus?(key: string, value: string): void;
  };

  try {
    git(root, ["init"]);
    git(root, ["config", "user.email", "pi@example.com"]);
    git(root, ["config", "user.name", "Pi"]);

    await writeRepoFile(
      root,
      "src/util.ts",
      "export function helper(value: string) { return value; }\n",
    );
    await writeRepoFile(
      root,
      "src/feature.ts",
      'import { helper } from "./util";\nexport function run() { return helper("x"); }\n',
    );

    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    await extension({
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
    });

    const notices: Array<{ message: string; level: string }> = [];
    const ui: MockUI = {
      notify: (message, level) => notices.push({ message, level }),
      setStatus: () => {},
    };

    await commands.get("crg-enable")?.handler("", { cwd: root, ui });
    await commands.get("crg-build")?.handler("", { cwd: root, ui });
    expect(notices.at(-1)?.message).toContain("filesParsed: 2");

    const adapter = await openSqliteAdapter(join(root, ".pi", "code-review-graph", "graph.db"));
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    expect(store.getStats().nodeCount).toBeGreaterThan(0);
    adapter.close();

    await writeRepoFile(
      root,
      "src/util.ts",
      "export function helper(value: string) { return value.toUpperCase(); }\n",
    );
    await commands.get("crg-update")?.handler("", { cwd: root, ui });
    expect(notices.at(-1)?.message).toContain("mode: incremental");
    expect(notices.at(-1)?.message).toContain("dependentsReparsed: 1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("full build removes graph data for files no longer eligible", async () => {
  const root = await makeTempDir("crg-build-cleanup-");
  const commands = new Map<
    string,
    { description: string; handler(args: string, ctx: { cwd: string; ui: MockUI }): Promise<void> }
  >();

  type MockUI = {
    notify(message: string, level: "info" | "error" | "warning"): void;
    setStatus?(key: string, value: string): void;
  };

  try {
    git(root, ["init"]);
    git(root, ["config", "user.email", "pi@example.com"]);
    git(root, ["config", "user.name", "Pi"]);

    await writeRepoFile(root, "src/keep.ts", "export const keep = 1;\n");
    await writeRepoFile(root, "src/remove.ts", "export const remove = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    await extension({
      registerCommand: (name, command) => {
        commands.set(name, command);
      },
    });

    const ui: MockUI = {
      notify: () => {},
      setStatus: () => {},
    };

    await commands.get("crg-enable")?.handler("", { cwd: root, ui });
    await commands.get("crg-build")?.handler("", { cwd: root, ui });
    await rm(join(root, "src", "remove.ts"), { force: true });
    git(root, ["add", "-A"]);
    await commands.get("crg-build")?.handler("", { cwd: root, ui });

    const adapter = await openSqliteAdapter(join(root, ".pi", "code-review-graph", "graph.db"));
    initializeGraphSchema(adapter);
    const store = new GraphStore(adapter);
    expect(store.getNodesByFile("src/keep.ts").length).toBeGreaterThan(0);
    expect(store.getNodesByFile("src/remove.ts")).toHaveLength(0);
    expect(store.listIndexedFilePaths()).toEqual(["src/keep.ts"]);
    adapter.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
