/**
 * Command-level smoke for Pi review flow without requiring interactive Pi UI.
 *
 * The script creates a temporary Git repo, seeds graph storage, runs
 * `/crg-review`, verifies `sendUserMessage`, captures assistant JSON, and
 * opens `/crg-review-panel` through the supported editor fallback.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { captureReviewOutput, registerReviewCommands } from "../src/commands/review";
import { initializeGraphSchema } from "../src/graph/schema";
import { GraphStore } from "../src/graph/store";
import { DEFAULT_CONFIG } from "../src/repo/config";
import { openSqliteAdapter } from "../src/sqlite/adapter";

const repoRoot = await mkdtemp(join(tmpdir(), "crg-review-flow-smoke-"));
await $`git init -b main`.cwd(repoRoot).quiet();
await mkdir(join(repoRoot, ".pi/code-review-graph"), { recursive: true });
await mkdir(join(repoRoot, "src"), { recursive: true });
await writeFile(
  join(repoRoot, ".pi/code-review-graph.json"),
  JSON.stringify({ ...DEFAULT_CONFIG, enabled: true }),
);
await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return true;\n}\n");
await $`git add src/auth.ts`.cwd(repoRoot).quiet();
await $`git -c user.email=smoke@example.test -c user.name=smoke commit -m init`
  .cwd(repoRoot)
  .quiet();
await writeFile(join(repoRoot, "src/auth.ts"), "export function login() {\n  return false;\n}\n");

const adapter = await openSqliteAdapter(join(repoRoot, ".pi/code-review-graph/graph.db"));
initializeGraphSchema(adapter);
const store = new GraphStore(adapter);
store.storeFileBatch(
  "src/auth.ts",
  [
    {
      kind: "Function",
      name: "login",
      qualifiedName: "src/auth.ts::login",
      filePath: "src/auth.ts",
      lineStart: 1,
      lineEnd: 3,
      language: "ts",
      parentName: null,
      params: null,
      returnType: null,
      isTest: false,
      fileHash: "smoke",
      extraJson: "{}",
      updatedAt: Date.now(),
    },
  ],
  [],
);
adapter.close();

const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
registerReviewCommands({ registerCommand: (name, command) => commands.set(name, command) });
const sent: string[] = [];
const editors: string[] = [];
const notices: string[] = [];

await commands.get("crg-review")?.handler("", {
  cwd: repoRoot,
  hasUI: false,
  waitForIdle: async () => undefined,
  isIdle: () => true,
  sendUserMessage: async (message: string) => sent.push(message),
  ui: { notify: (message: string) => notices.push(message) },
});

if (!sent[0]?.includes("You are running /crg-review.")) {
  throw new Error("/crg-review did not queue expected sendUserMessage prompt.");
}
if (!sent[0]?.includes("<!-- pi-code-review-graph-json -->")) {
  throw new Error("/crg-review prompt missing JSON marker contract.");
}

captureReviewOutput(
  'assistant body\n<!-- pi-code-review-graph-json -->\n{"findings":[],"readinessScore":95}\n<!-- /pi-code-review-graph-json -->',
);
await commands.get("crg-review-panel")?.handler("", {
  cwd: repoRoot,
  hasUI: true,
  ui: {
    notify: (message: string) => notices.push(message),
    editor: async (_title: string, content: string) => editors.push(content),
  },
});

if (!editors[0]?.includes("readinessScore: 95")) {
  throw new Error("/crg-review-panel did not render captured assistant review JSON.");
}

console.log(
  JSON.stringify(
    {
      ok: true,
      repoRoot,
      queuedPromptChars: sent[0].length,
      panelChars: editors[0].length,
      notices: notices.length,
    },
    null,
    2,
  ),
);
