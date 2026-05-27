/** Tests for parser adapter design and opt-in language expansion. */

import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createParserRegistry, getEnabledParserAdapters } from "../src/parser/adapter";
import { DEFAULT_CONFIG } from "../src/repo/config";
import { collectRepoSourceFiles } from "../src/repo/files";

async function tempRepo(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "crg-parser-adapter-"));
}

test("parser registry enables TS parser by default only", () => {
  const adapters = getEnabledParserAdapters(DEFAULT_CONFIG);
  expect(adapters.map((adapter) => adapter.id)).toEqual(["typescript"]);
  expect(adapters[0]?.capabilities.calls).toBe(true);
});

test("experimental language files are collected only when enabled", async () => {
  const root = await tempRepo();
  await writeFile(join(root, "main.py"), "def run():\n    return 1\n", "utf8");
  await writeFile(join(root, "index.ts"), "export const run = () => 1;\n", "utf8");

  const defaultFiles = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
  expect(defaultFiles.map((file) => file.relativePath)).toEqual(["index.ts"]);

  const pythonFiles = await collectRepoSourceFiles(root, {
    ...DEFAULT_CONFIG,
    experimentalLanguages: ["python"],
  });
  expect(pythonFiles.map((file) => file.relativePath)).toEqual(["index.ts", "main.py"]);
});

test("python parser produces heuristic nodes and imports behind feature flag", async () => {
  const root = await tempRepo();
  const filePath = join(root, "app.py");
  await writeFile(
    filePath,
    "import os\n\nclass Service:\n    pass\n\ndef handle():\n    return os.getcwd()\n",
    "utf8",
  );

  const registry = await createParserRegistry(root, {
    ...DEFAULT_CONFIG,
    experimentalLanguages: ["python"],
  });
  const parsed = await registry.parseFile({
    absolutePath: filePath,
    relativePath: "app.py",
    sizeBytes: 80,
  });

  expect(parsed.nodes.some((node) => node.qualifiedName === "app.py#Service")).toBe(true);
  expect(parsed.nodes.some((node) => node.qualifiedName === "app.py#handle")).toBe(true);
  expect(
    parsed.edges.some((edge) => edge.kind === "IMPORTS_FROM" && edge.targetQualified === "os"),
  ).toBe(true);
  expect(parsed.edges.every((edge) => edge.confidenceTier === "HEURISTIC")).toBe(true);
});

test("go and rust parsers produce heuristic graph data behind feature flag", async () => {
  const root = await tempRepo();
  const goPath = join(root, "main.go");
  const rustPath = join(root, "lib.rs");
  await writeFile(
    goPath,
    'package main\n\nimport "fmt"\n\nfunc Run() { fmt.Println(1) }\n',
    "utf8",
  );
  await writeFile(rustPath, "use std::fmt;\n\npub struct Service;\n\npub fn run() {}\n", "utf8");

  const registry = await createParserRegistry(root, {
    ...DEFAULT_CONFIG,
    experimentalLanguages: ["go", "rust"],
  });

  const parsedGo = await registry.parseFile({
    absolutePath: goPath,
    relativePath: "main.go",
    sizeBytes: 80,
  });
  const parsedRust = await registry.parseFile({
    absolutePath: rustPath,
    relativePath: "lib.rs",
    sizeBytes: 80,
  });

  expect(parsedGo.nodes.some((node) => node.qualifiedName === "main.go#Run")).toBe(true);
  expect(parsedGo.edges.some((edge) => edge.targetQualified === "fmt")).toBe(true);
  expect(parsedRust.nodes.some((node) => node.qualifiedName === "lib.rs#Service")).toBe(true);
  expect(parsedRust.nodes.some((node) => node.qualifiedName === "lib.rs#run")).toBe(true);
  expect(parsedRust.edges.some((edge) => edge.targetQualified === "std::fmt")).toBe(true);
});
