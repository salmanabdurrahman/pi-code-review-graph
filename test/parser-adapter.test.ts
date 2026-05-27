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

test("parser registry enables configured default language parsers", () => {
  const adapters = getEnabledParserAdapters(DEFAULT_CONFIG);
  expect(adapters.map((adapter) => adapter.id)).toEqual(["typescript", "python", "go", "rust"]);
  expect(adapters[0]?.capabilities.calls).toBe(true);
});

test("language files are collected only when enabled", async () => {
  const root = await tempRepo();
  await writeFile(join(root, "main.py"), "def run():\n    return 1\n", "utf8");
  await writeFile(join(root, "index.ts"), "export const run = () => 1;\n", "utf8");

  const defaultFiles = await collectRepoSourceFiles(root, DEFAULT_CONFIG);
  expect(defaultFiles.map((file) => file.relativePath)).toEqual(["index.ts", "main.py"]);

  const tsOnlyFiles = await collectRepoSourceFiles(root, {
    ...DEFAULT_CONFIG,
    enabledLanguages: ["typescript"],
  });
  expect(tsOnlyFiles.map((file) => file.relativePath)).toEqual(["index.ts"]);
});

test("python parser produces AST nodes, imports, calls, and tests behind feature flag", async () => {
  const root = await tempRepo();
  const filePath = join(root, "app.py");
  await writeFile(
    filePath,
    "import os\n\nclass Service:\n    def run(self):\n        return handle()\n\ndef handle():\n    return os.getcwd()\n\ndef test_handle():\n    return handle()\n",
    "utf8",
  );

  const registry = await createParserRegistry(root, {
    ...DEFAULT_CONFIG,
    enabledLanguages: ["typescript", "python"],
  });
  const parsed = await registry.parseFile({
    absolutePath: filePath,
    relativePath: "app.py",
    sizeBytes: 80,
  });

  expect(parsed.nodes.some((node) => node.qualifiedName === "app.py#Service")).toBe(true);
  expect(parsed.nodes.some((node) => node.qualifiedName === "app.py#handle")).toBe(true);
  expect(
    parsed.nodes.some(
      (node) => node.kind === "Test" && node.qualifiedName === "app.py#test_handle",
    ),
  ).toBe(true);
  expect(
    parsed.edges.some((edge) => edge.kind === "IMPORTS_FROM" && edge.targetQualified === "os"),
  ).toBe(true);
  expect(
    parsed.edges.some(
      (edge) =>
        edge.kind === "CALLS" &&
        edge.sourceQualified === "app.py#test_handle" &&
        edge.targetQualified === "app.py#handle",
    ),
  ).toBe(true);
  expect(
    parsed.edges.some(
      (edge) =>
        edge.kind === "TESTED_BY" &&
        edge.sourceQualified === "app.py#handle" &&
        edge.targetQualified === "app.py#test_handle",
    ),
  ).toBe(true);
});

test("parser registry skips missing runtime-backed parsers with warnings", async () => {
  const originalDisablePython = process.env.CRG_DISABLE_PYTHON_AST;
  const originalDisableGo = process.env.CRG_DISABLE_GO_AST;
  const originalDisableRust = process.env.CRG_DISABLE_RUST_TREE_SITTER;
  process.env.CRG_DISABLE_PYTHON_AST = "1";
  process.env.CRG_DISABLE_GO_AST = "1";
  process.env.CRG_DISABLE_RUST_TREE_SITTER = "1";
  try {
    const registry = await createParserRegistry(await tempRepo(), {
      ...DEFAULT_CONFIG,
      enabledLanguages: ["typescript", "python", "go", "rust"],
    });
    expect(registry.adapters.map((adapter) => adapter.id)).toEqual(["typescript"]);
    for (const language of ["python", "go", "rust"]) {
      expect(
        registry.warnings.some((warning) => warning.includes(`${language} parser unavailable`)),
      ).toBe(true);
    }
  } finally {
    if (originalDisablePython === undefined) delete process.env.CRG_DISABLE_PYTHON_AST;
    else process.env.CRG_DISABLE_PYTHON_AST = originalDisablePython;
    if (originalDisableGo === undefined) delete process.env.CRG_DISABLE_GO_AST;
    else process.env.CRG_DISABLE_GO_AST = originalDisableGo;
    if (originalDisableRust === undefined) delete process.env.CRG_DISABLE_RUST_TREE_SITTER;
    else process.env.CRG_DISABLE_RUST_TREE_SITTER = originalDisableRust;
  }
});

test("go and rust parsers produce AST graph data behind feature flags", async () => {
  const root = await tempRepo();
  const goPath = join(root, "main.go");
  const rustPath = join(root, "lib.rs");
  await writeFile(
    goPath,
    'package main\n\nimport "fmt"\n\nfunc Run() { fmt.Println(1) }\n',
    "utf8",
  );
  await writeFile(
    rustPath,
    "use std::fmt;\n\npub struct Service;\n\npub fn run() { helper(); }\n\nfn helper() {}\n\n#[test]\nfn test_run() { run(); }\n",
    "utf8",
  );

  const registry = await createParserRegistry(root, {
    ...DEFAULT_CONFIG,
    enabledLanguages: ["go", "rust"],
  });

  const availableIds = registry.adapters.map((adapter) => adapter.id);
  if (!availableIds.includes("go") || !availableIds.includes("rust")) {
    expect(registry.warnings.length).toBeGreaterThan(0);
    return;
  }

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
  expect(
    parsedGo.edges.some((edge) => edge.kind === "CALLS" && edge.targetQualified === "Println"),
  ).toBe(true);
  expect(parsedRust.nodes.some((node) => node.qualifiedName === "lib.rs#Service")).toBe(true);
  expect(parsedRust.nodes.some((node) => node.qualifiedName === "lib.rs#run")).toBe(true);
  expect(parsedRust.nodes.some((node) => node.kind === "Test" && node.name === "test_run")).toBe(
    true,
  );
  expect(parsedRust.edges.some((edge) => edge.targetQualified === "std::fmt")).toBe(true);
  expect(
    parsedRust.edges.some(
      (edge) => edge.kind === "CALLS" && edge.targetQualified === "lib.rs#helper",
    ),
  ).toBe(true);
  expect(
    parsedRust.edges.some(
      (edge) => edge.kind === "TESTED_BY" && edge.sourceQualified === "lib.rs#run",
    ),
  ).toBe(true);
  expect(
    getEnabledParserAdapters({ ...DEFAULT_CONFIG, enabledLanguages: ["go"] })[0]?.confidenceTier,
  ).toBe("AST");
  expect(
    getEnabledParserAdapters({ ...DEFAULT_CONFIG, enabledLanguages: ["rust"] })[0]?.confidenceTier,
  ).toBe("AST");
}, 20_000);
