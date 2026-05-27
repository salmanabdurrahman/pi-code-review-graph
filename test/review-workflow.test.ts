/** Tests for review workflow diff, impact, risk, and review context workflow. */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { captureReviewOutput, registerReviewCommands } from "../src/commands/review";
import { buildReviewContext, buildReviewPrompt } from "../src/context/reviewContext";
import { getImpactRadius, mapChangedRangesToNodes } from "../src/graph/impact";
import { scoreRisks } from "../src/graph/risk";
import { initializeGraphSchema } from "../src/graph/schema";
import { type GraphEdgeRecord, type GraphNodeRecord, GraphStore } from "../src/graph/store";
import { DEFAULT_CONFIG } from "../src/repo/config";
import { parseUnifiedDiff, resolveReviewScope } from "../src/repo/diff";
import { openSqliteAdapter } from "../src/sqlite/adapter";

const now = Date.now();

test("parseUnifiedDiff maps add/delete/rename hunks", () => {
  const changes = parseUnifiedDiff(`diff --git a/src/a.ts b/src/a.ts
@@ -1,0 +2,2 @@
+one
+two
diff --git a/src/b.ts b/src/c.ts
similarity index 90%
rename from src/b.ts
rename to src/c.ts
@@ -3 +3 @@
-old
+new
diff --git a/src/d.ts b/src/d.ts
deleted file mode 100644
@@ -5,2 +0,0 @@
-old
`);

  expect(changes).toEqual([
    {
      oldPath: "src/a.ts",
      path: "src/a.ts",
      status: "modified",
      ranges: [{ start: 2, end: 3 }],
      scope: "unstaged",
    },
    {
      oldPath: "src/b.ts",
      path: "src/c.ts",
      status: "renamed",
      ranges: [{ start: 3, end: 3 }],
      scope: "unstaged",
    },
    {
      oldPath: "src/d.ts",
      path: "src/d.ts",
      status: "deleted",
      ranges: [{ start: 0, end: 0 }],
      scope: "unstaged",
    },
  ]);
});

test("review scope resolver prioritizes unstaged, staged, branch, explicit, and untracked changes", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "crg-scope-"));
  await $`git init -b main`.cwd(repoRoot).quiet();
  await mkdir(join(repoRoot, "src/space dir"), { recursive: true });
  await writeFile(join(repoRoot, "src/a.ts"), "export const a = 1;\n");
  await $`git add src/a.ts`.cwd(repoRoot).quiet();
  await $`git -c user.email=a@b.test -c user.name=test commit -m init`.cwd(repoRoot).quiet();
  await $`git checkout -b feature`.cwd(repoRoot).quiet();
  await writeFile(join(repoRoot, "src/a.ts"), "export const a = 2;\n");
  let scope = await resolveReviewScope(repoRoot);
  expect(scope.source).toBe("unstaged");
  expect(scope.changes[0]?.path).toBe("src/a.ts");

  await $`git add src/a.ts`.cwd(repoRoot).quiet();
  scope = await resolveReviewScope(repoRoot);
  expect(scope.source).toBe("staged");

  await $`git -c user.email=a@b.test -c user.name=test commit -m staged`.cwd(repoRoot).quiet();
  scope = await resolveReviewScope(repoRoot, { baseRef: "main" });
  expect(scope.source).toBe("branch");

  await writeFile(join(repoRoot, "src/space dir/new file.ts"), "export const spaced = true;\n");
  scope = await resolveReviewScope(repoRoot);
  expect(scope.source).toBe("unstaged");
  expect(scope.changes.some((change) => change.path === "src/space dir/new file.ts")).toBe(true);

  scope = await resolveReviewScope(repoRoot, { paths: ["src/space dir/new file.ts"] });
  expect(scope.source).toBe("explicit");
  expect(scope.changes[0]?.ranges).toEqual([]);
});

test("review scope preserves rename and delete paths", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "crg-scope-rename-"));
  await $`git init -b main`.cwd(repoRoot).quiet();
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(join(repoRoot, "src/old.ts"), "export const value = 1;\n");
  await writeFile(join(repoRoot, "src/delete.ts"), "export const gone = 1;\n");
  await $`git add src/old.ts src/delete.ts`.cwd(repoRoot).quiet();
  await $`git -c user.email=a@b.test -c user.name=test commit -m init`.cwd(repoRoot).quiet();
  await rename(join(repoRoot, "src/old.ts"), join(repoRoot, "src/new.ts"));
  await rm(join(repoRoot, "src/delete.ts"));
  await $`git add -A`.cwd(repoRoot).quiet();
  const scope = await resolveReviewScope(repoRoot);

  expect(scope.source).toBe("staged");
  expect(
    scope.changes.some(
      (change) =>
        change.status === "renamed" &&
        change.oldPath === "src/old.ts" &&
        change.path === "src/new.ts",
    ),
  ).toBe(true);
  expect(
    scope.changes.some((change) => change.status === "deleted" && change.path === "src/delete.ts"),
  ).toBe(true);
});

test("impact radius is deterministic and bounded", async () => {
  const store = await createStore();
  store.storeFileBatch(
    "src/auth.ts",
    [
      node("src/auth.ts", "File", "src/auth.ts", 1, 20),
      node("src/auth.ts::login", "Function", "src/auth.ts", 2, 8),
    ],
    [edge("CALLS", "src/auth.ts::login", "src/db.ts::save", "src/auth.ts")],
  );
  store.storeFileBatch(
    "src/db.ts",
    [
      node("src/db.ts", "File", "src/db.ts", 1, 20),
      node("src/db.ts::save", "Function", "src/db.ts", 2, 8),
    ],
    [],
  );
  store.storeFileBatch(
    "src/db.test.ts",
    [node("src/db.test.ts::test save", "Test", "src/db.test.ts", 1, 3, true)],
    [edge("TESTED_BY", "src/db.ts::save", "src/db.test.ts::test save", "src/db.test.ts")],
  );

  const changed = mapChangedRangesToNodes(store, [
    { path: "src/auth.ts", ranges: [{ start: 3, end: 3 }] },
  ]);
  expect(changed.map((item) => item.qualifiedName)).toEqual(["src/auth.ts::login"]);

  const impact = getImpactRadius(store, changed, { maxDepth: 2, maxNodes: 10 });
  expect(impact.impactedFiles).toEqual(["src/auth.ts", "src/db.test.ts", "src/db.ts"]);
  expect(impact.testFiles).toEqual(["src/db.test.ts"]);
  expect(impact.truncated).toBe(false);
});

test("risk scoring ranks sensitive untested node above low-risk test node", async () => {
  const store = await createStore();
  const sensitive = node("src/auth-api.ts::login", "Function", "src/auth-api.ts", 1, 5);
  const low = node("src/auth-api.test.ts::test login", "Test", "src/auth-api.test.ts", 1, 5, true);
  store.storeFileBatch("src/auth-api.ts", [sensitive], []);
  store.storeFileBatch("src/auth-api.test.ts", [low], []);

  const risks = scoreRisks(store, [low, sensitive]);
  expect(risks[0]?.node.qualifiedName).toBe(sensitive.qualifiedName);
  expect(risks[0]?.score).toBeGreaterThan(risks[1]?.score ?? 0);
});

test("review context stays bounded and prompt contains JSON contract", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "crg-review-"));
  await $`git init`.cwd(repoRoot).quiet();
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return true;\n}\n");
  await $`git add src/auth.ts`.cwd(repoRoot).quiet();
  await $`git -c user.email=a@b.test -c user.name=test commit -m init`.cwd(repoRoot).quiet();
  await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return false;\n}\n");

  const store = await createStore();
  store.storeFileBatch(
    "src/auth.ts",
    [
      node("src/auth.ts", "File", "src/auth.ts", 1, 3),
      node("src/auth.ts::login", "Function", "src/auth.ts", 1, 3),
    ],
    [],
  );
  const context = await buildReviewContext({
    repoRoot,
    store,
    config: { ...DEFAULT_CONFIG, maxContextChars: 800 },
  });
  const prompt = buildReviewPrompt(context);

  expect(context.text.length).toBeLessThanOrEqual(812);
  expect(prompt).toContain("<!-- pi-code-review-graph-json -->");
  expect(prompt).toContain("Do not edit files");
  expect(context.text).toContain("- reviewScope: unstaged");
});

test("review command queues prompt through Pi sendUserMessage and opens panel editor", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "crg-review-command-"));
  await $`git init`.cwd(repoRoot).quiet();
  await mkdir(join(repoRoot, ".pi/code-review-graph"), { recursive: true });
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await writeFile(
    join(repoRoot, ".pi/code-review-graph.json"),
    JSON.stringify({ ...DEFAULT_CONFIG, enabled: true }),
  );
  await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return true;\n}\n");
  await $`git add src/auth.ts`.cwd(repoRoot).quiet();
  await $`git -c user.email=a@b.test -c user.name=test commit -m init`.cwd(repoRoot).quiet();
  await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return false;\n}\n");

  const adapter = await openSqliteAdapter(join(repoRoot, ".pi/code-review-graph/graph.db"));
  initializeGraphSchema(adapter);
  const store = new GraphStore(adapter);
  store.storeFileBatch(
    "src/auth.ts",
    [node("src/auth.ts::login", "Function", "src/auth.ts", 1, 3)],
    [],
  );
  adapter.close();

  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  const sent: Array<{ message: string; options?: unknown }> = [];
  registerReviewCommands({
    registerCommand: (name, command) => commands.set(name, command),
    sendUserMessage: async (message: string, options?: unknown) => {
      sent.push({ message, options });
    },
  });
  const editors: string[] = [];
  const levels: string[] = [];

  await commands.get("crg-review")?.handler("", {
    cwd: repoRoot,
    hasUI: true,
    waitForIdle: async () => undefined,
    isIdle: () => true,
    ui: { notify: (_message: string, level: string) => levels.push(level) },
  });
  expect(sent[0]?.message).toContain("You are running /crg-review.");
  expect(sent[0]?.options).toBeUndefined();
  expect(levels.every((level) => ["info", "warning", "error"].includes(level))).toBe(true);

  captureReviewOutput(
    'assistant body\n<!-- pi-code-review-graph-json -->\n{"findings":[],"readinessScore":91}\n<!-- /pi-code-review-graph-json -->',
  );
  await commands.get("crg-review-panel")?.handler("", {
    cwd: repoRoot,
    hasUI: true,
    ui: {
      notify: (_message: string, level: string) => levels.push(level),
      editor: async (_title: string, content: string) => editors.push(content),
    },
  });
  expect(editors[0]).toContain("readinessScore: 91");
});

test("review panel handles malformed assistant JSON without throwing", async () => {
  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  registerReviewCommands({ registerCommand: (name, command) => commands.set(name, command) });
  const notices: string[] = [];

  captureReviewOutput(
    `body\n<!-- pi-code-review-graph-json -->\n{bad json\n<!-- /pi-code-review-graph-json -->`,
  );
  await commands.get("crg-review-panel")?.handler("", {
    cwd: process.cwd(),
    ui: { notify: (message: string) => notices.push(message) },
    pi: { openEditor: async (_title: string, content: string) => notices.push(content) },
  });

  expect(notices.join("\n")).toContain("findings: unknown");
});

test("review context golden snapshot stays stable", async () => {
  const store = await createStore();
  store.storeFileBatch(
    "src/auth-api.ts",
    [
      node("src/auth-api.ts", "File", "src/auth-api.ts", 1, 8),
      node("src/auth-api.ts::login", "Function", "src/auth-api.ts", 2, 7),
    ],
    [edge("CALLS", "src/auth-api.ts::login", "src/db.ts::save", "src/auth-api.ts")],
  );
  const changedNode = store
    .getNodesByFile("src/auth-api.ts")
    .find((item) => item.qualifiedName.endsWith("::login"));
  if (!changedNode) throw new Error("fixture changed node missing");
  const impact = getImpactRadius(store, [changedNode], {
    maxDepth: 1,
    maxNodes: 10,
  });
  const risks = scoreRisks(store, impact.impactedNodes);
  const prompt = buildReviewPrompt({
    diff: [
      {
        path: "src/auth-api.ts",
        status: "modified",
        ranges: [{ start: 3, end: 3 }],
        scope: "unstaged",
      },
    ],
    impact,
    risks,
    packages: [],
    savings: {
      baselineChars: 400,
      contextChars: 120,
      baselineTokens: 100,
      contextTokens: 30,
      savedTokens: 70,
      savedPercent: 70,
    },
    warnings: ["fixture warning"],
    text: [
      "# pi-code-review-graph context",
      "- tokenSavings: baseline≈100 tokens, context≈30 tokens, saved≈70 tokens (70%)",
      "- warnings: fixture warning",
      "- changedFiles: src/auth-api.ts",
      "- changedNodes: src/auth-api.ts::login",
      "- impactedFiles: src/auth-api.ts, src/db.ts",
      "- testFiles: none",
      "- affectedPackages: none",
      "## top risks",
      "- medium 0.65 src/auth-api.ts::login: no direct test coverage, security/API surface",
      "## package fan-in/out",
      "## connecting edges",
      "- CALLS src/auth-api.ts::login -> src/db.ts::save",
    ].join("\n"),
    truncated: false,
  });

  expect(prompt).toMatchSnapshot();
});

async function createStore(): Promise<GraphStore> {
  const adapter = await openSqliteAdapter(":memory:");
  initializeGraphSchema(adapter);
  return new GraphStore(adapter);
}

function node(
  qualifiedName: string,
  kind: string,
  filePath: string,
  lineStart: number,
  lineEnd: number,
  isTest = false,
): GraphNodeRecord {
  return {
    kind,
    name: qualifiedName.split("::").at(-1) ?? qualifiedName,
    qualifiedName,
    filePath,
    lineStart,
    lineEnd,
    language: "ts",
    parentName: null,
    params: null,
    returnType: null,
    isTest,
    fileHash: "hash",
    extraJson: "{}",
    updatedAt: now,
  };
}

function edge(
  kind: string,
  sourceQualified: string,
  targetQualified: string,
  filePath: string,
): GraphEdgeRecord {
  return {
    kind,
    sourceQualified,
    targetQualified,
    filePath,
    line: 1,
    confidence: 1,
    confidenceTier: "EXTRACTED",
    extraJson: "{}",
    updatedAt: now,
  };
}
