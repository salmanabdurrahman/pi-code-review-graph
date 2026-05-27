/** Git diff parsing helpers for review scope resolution. */

import { spawnSync } from "node:child_process";

const SAFE_GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,200}$/u;

/** Changed line range in new file coordinates. */
export interface ChangedLineRange {
  start: number;
  end: number;
}

/** Per-file changed ranges parsed from unified diff. */
export interface DiffFileChange {
  oldPath?: string;
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  ranges: ChangedLineRange[];
}

/** Validate user-controlled git ref before passing it to git. */
export function validateGitRef(ref: string): string {
  if (!SAFE_GIT_REF.test(ref) || ref.includes("..") || ref.startsWith("-")) {
    throw new Error(`Unsafe git ref: ${ref}`);
  }
  return ref;
}

/** Run `git diff --unified=0` safely and parse changed line ranges. */
export async function getGitDiffChanges(
  repoRoot: string,
  options: { baseRef?: string; paths?: string[] } = {},
): Promise<DiffFileChange[]> {
  const args = ["diff", "--unified=0", "--no-color", "--no-ext-diff"];
  if (options.baseRef) {
    args.push(validateGitRef(options.baseRef));
  }
  if (options.paths?.length) {
    args.push("--", ...options.paths.map(normalizeRelativePath));
  }

  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });

  if (result.error || result.status !== 0) {
    return [];
  }

  return parseUnifiedDiff(result.stdout);
}

/** Parse unified diff patch text into file-level changed ranges. */
export function parseUnifiedDiff(diffText: string): DiffFileChange[] {
  const changes: DiffFileChange[] = [];
  let current: DiffFileChange | undefined;

  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      if (current) {
        changes.push(current);
      }
      const match = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
      current = match
        ? {
            oldPath: normalizeRelativePath(match[1] ?? ""),
            path: normalizeRelativePath(match[2] ?? ""),
            status: "modified",
            ranges: [],
          }
        : undefined;
      continue;
    }

    if (!current) {
      continue;
    }

    if (line.startsWith("new file mode")) {
      current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldPath = normalizeRelativePath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.path = normalizeRelativePath(line.slice("rename to ".length));
      continue;
    }

    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (!hunk) {
      continue;
    }

    const newStart = Number(hunk[3]);
    const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
    if (newCount === 0) {
      current.ranges.push({ start: newStart, end: newStart });
    } else {
      current.ranges.push({ start: newStart, end: newStart + newCount - 1 });
    }
  }

  if (current) {
    changes.push(current);
  }

  return changes.filter((change) => change.path.length > 0);
}

function normalizeRelativePath(path: string): string {
  return path
    .replace(/\\/gu, "/")
    .replace(/^\.?\//u, "")
    .replace(/^a\//u, "")
    .replace(/^b\//u, "");
}
