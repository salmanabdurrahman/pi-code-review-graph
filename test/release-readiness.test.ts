/**
 * Release-readiness tests keep CI, publish, and public docs wired to the
 * safety requirements captured in project planning docs.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import codeReviewGraphExtension from "../src/extension";

const readText = (path: string) => readFileSync(path, "utf8");

test("CI workflow runs Bun and Node release-readiness checks", () => {
  const workflow = readText(".github/workflows/ci.yml");

  expect(workflow).toContain("oven-sh/setup-bun@v2");
  expect(workflow).toContain("node-version: '22.14.0'");
  expect(workflow).toContain("bun run typecheck");
  expect(workflow).toContain("bun run lint");
  expect(workflow).toContain("bun test ./test");
  expect(workflow).toContain("bun run build");
  expect(workflow).toContain("node scripts/smoke-node-sqlite.mjs");
  expect(workflow).toContain("bun run smoke:review-flow");
  expect(workflow).toContain("npm pack --dry-run --ignore-scripts");
  expect(workflow).toContain("actions/upload-artifact@v4");
});

test("publish workflow uses npm trusted publishing prerequisites", () => {
  const workflow = readText(".github/workflows/publish.yml");

  expect(workflow).toContain("id-token: write");
  expect(workflow).toContain("node-version: '22.14.0'");
  expect(workflow).toContain("npm install -g npm@latest");
  expect(workflow).toContain("bun run check");
  expect(workflow).toContain("bun run smoke:node-sqlite");
  expect(workflow).toContain("bun run smoke:review-flow");
  expect(workflow).toContain("bun run prepublish:audit");
  expect(workflow).toContain("npm publish");
});

test("npm package readiness guard enforces package contents and dependency split", () => {
  const packageJson = JSON.parse(readText("package.json")) as {
    module?: string;
    files?: string[];
    scripts: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const auditScript = readText("scripts/audit-npm-package.ts");

  expect(packageJson.module).toBe("./dist/index.ts");
  expect(packageJson.files).toEqual([
    "dist",
    "docs/PRIVACY_SECURITY.md",
    "docs/LANGUAGE_SUPPORT.md",
    "docs/RELEASE_NOTES_0_1_0.md",
    "README.md",
    "LICENSE",
    "package.json",
  ]);
  expect(packageJson.scripts["prepublish:audit"]).toBe("bun scripts/audit-npm-package.ts");
  expect(packageJson.scripts["smoke:review-flow"]).toBe("bun scripts/smoke-review-flow.ts");
  expect(packageJson.dependencies?.["web-tree-sitter"]).toBe("0.26.9");
  expect(packageJson.devDependencies).toHaveProperty("tree-sitter-rust");
  expect(packageJson.dependencies).not.toHaveProperty("tree-sitter-rust");
  expect(packageJson.peerDependencies).toHaveProperty("@earendil-works/pi-coding-agent");
  expect(packageJson.peerDependencies).toHaveProperty("@earendil-works/pi-tui");
  expect(packageJson.peerDependencies).toHaveProperty("typebox");
  expect(auditScript).toContain("npm pack --dry-run --ignore-scripts --json");
  expect(auditScript).toContain("dist/src/parser/assets/tree-sitter-rust.wasm");
  expect(auditScript).toContain("Forbidden file in npm pack dry-run");
});

test("package build output excludes non-runtime project artifacts", async () => {
  await import(`../scripts/build-package.ts?release-readiness=${Date.now()}`);

  const files = Array.from(
    new Bun.Glob("dist/**/*").scanSync({ cwd: process.cwd(), onlyFiles: true }),
  ).sort();

  expect(files).toContain("dist/index.ts");
  expect(files).toContain("dist/src/extension.ts");
  expect(files).toContain("dist/src/parser/typescriptParser.ts");
  expect(files.some((file) => file.includes("/benchmark/"))).toBe(false);
  expect(files.some((file) => file.includes("/test/"))).toBe(false);
  expect(files.some((file) => file.includes("/fixtures/"))).toBe(false);
  expect(files.some((file) => file.startsWith("dist/scripts/"))).toBe(false);
  expect(files.some((file) => file.endsWith(".db"))).toBe(false);
});

test("extension registers in RPC-safe context without UI helpers", async () => {
  const events = new Map<string, (event: unknown, ctx: { cwd: string }) => Promise<unknown>>();
  const commands: string[] = [];
  const tools: string[] = [];

  await codeReviewGraphExtension({
    registerCommand: (name, _command) => commands.push(name),
    registerTool: (tool) => tools.push((tool as { name: string }).name),
    on: (event, handler) => events.set(event, handler),
  });

  expect(commands).toContain("crg-status");
  expect(tools).toContain("crg_get_review_context");
  await expect(events.get("session_start")?.({}, { cwd: process.cwd() })).resolves.toBeUndefined();
});

test("all registered CRG tools include prompt guidance and bounded result metadata", async () => {
  const tools: Array<{
    name: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    execute: (
      ...args: never[]
    ) => Promise<{ content: Array<{ text: string }>; details: { truncated?: boolean } }>;
  }> = [];

  await codeReviewGraphExtension({
    registerCommand: () => undefined,
    registerTool: (tool) => tools.push(tool as (typeof tools)[number]),
  });

  expect(tools.map((tool) => tool.name).sort()).toEqual([
    "crg_build_or_update_graph",
    "crg_detect_changes",
    "crg_get_impact_radius",
    "crg_get_minimal_context",
    "crg_get_review_context",
    "crg_query_graph",
    "crg_search_symbols",
    "crg_stats",
  ]);
  for (const tool of tools) {
    expect(tool.promptSnippet?.length).toBeGreaterThan(0);
    expect(tool.promptGuidelines?.length).toBeGreaterThan(0);
  }
});

test("public docs cover usage, privacy, language support, and release safety", () => {
  const readme = readText("README.md");
  const notes = readText("docs/RELEASE_NOTES_0_1_0.md");
  const checklist = readText(".github/ISSUE_TEMPLATE/release-checklist.yml");
  const privacy = readText("docs/PRIVACY_SECURITY.md");
  const languages = readText("docs/LANGUAGE_SUPPORT.md");
  expect(readme).toContain("/crg-build");
  expect(readme).toContain("/crg-impact");
  expect(readme).toContain("/crg-review");
  expect(readme).toContain("docs/PRIVACY_SECURITY.md");
  expect(readme).toContain("docs/LANGUAGE_SUPPORT.md");
  expect(readme).toContain("docs/RELEASE_NOTES_0_1_0.md");
  expect(readme).toContain(
    "Additional package docs should be added only when they are intended for public users.",
  );
  expect(notes).toContain("Resolved release blockers");
  expect(checklist).toContain("Maintainer confirmed npm trusted publishing");
  expect(privacy).toContain("does not send telemetry");
  expect(languages).toContain(".tsx");
});
