/** Git diff and status helpers for deterministic review scope resolution. */

import { spawnSync } from "node:child_process";

const SAFE_GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,200}$/u;

/** Changed line range in new file coordinates. */
export interface ChangedLineRange {
  start: number;
  end: number;
}

/** Source used to select current review scope. */
export type ReviewScopeSource = "explicit" | "unstaged" | "staged" | "branch";

/** Per-file changed ranges parsed from unified diff. */
export interface DiffFileChange {
  oldPath?: string;
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  ranges: ChangedLineRange[];
  scope: ReviewScopeSource;
}

/** Resolved review scope with selected changes and user-facing warnings. */
export interface ReviewScope {
  source: ReviewScopeSource;
  changes: DiffFileChange[];
  warnings: string[];
}

/** Validate user-controlled git ref before passing it to git. */
export function validateGitRef(ref: string): string {
  if (ref === "@{upstream}") return ref;
  if (!SAFE_GIT_REF.test(ref) || ref.includes("..") || ref.startsWith("-")) {
    throw new Error(`Unsafe git ref: ${ref}`);
  }
  return ref;
}

/** Resolve product review scope: explicit paths, unstaged, staged, then branch/base diff. */
export async function resolveReviewScope(
  repoRoot: string,
  options: { baseRef?: string; paths?: string[] } = {},
): Promise<ReviewScope> {
  if (options.paths?.length) {
    const changes = await diffChanges(repoRoot, { paths: options.paths, scope: "explicit" });
    return {
      source: "explicit",
      changes:
        changes.length > 0
          ? changes
          : options.paths.map((path) => fileLevelChange(path, "explicit", "modified")),
      warnings:
        changes.length > 0
          ? []
          : ["Explicit review paths have no git diff; using file-level ranges."],
    };
  }

  const unstaged = await diffChanges(repoRoot, { scope: "unstaged" });
  const untracked = await getUntrackedFileChanges(repoRoot);
  if (unstaged.length > 0 || untracked.length > 0) {
    return {
      source: "unstaged",
      changes: combineChanges([...unstaged, ...untracked]),
      warnings: [],
    };
  }

  const staged = await diffChanges(repoRoot, { cached: true, scope: "staged" });
  if (staged.length > 0) return { source: "staged", changes: combineChanges(staged), warnings: [] };

  const baseRef = options.baseRef ?? (await findDefaultBaseRef(repoRoot));
  if (baseRef) {
    const branch = await diffChanges(repoRoot, { baseRef, scope: "branch" });
    if (branch.length > 0)
      return { source: "branch", changes: combineChanges(branch), warnings: [] };
  }

  return {
    source: "unstaged",
    changes: [],
    warnings: ["No git diff or eligible untracked files found."],
  };
}

/** Run `git diff --unified=0` safely and parse changed line ranges. */
export async function getGitDiffChanges(
  repoRoot: string,
  options: { baseRef?: string; paths?: string[]; cached?: boolean } = {},
): Promise<DiffFileChange[]> {
  if (options.cached) {
    return diffChanges(repoRoot, { cached: true, paths: options.paths, scope: "staged" });
  }
  return (await resolveReviewScope(repoRoot, options)).changes;
}

/** Parse unified diff patch text into file-level changed ranges. */
export function parseUnifiedDiff(
  diffText: string,
  scope: ReviewScopeSource = "unstaged",
): DiffFileChange[] {
  const changes: DiffFileChange[] = [];
  let current: DiffFileChange | undefined;

  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      if (current) changes.push(current);
      const match = /^diff --git a\/(.+) b\/(.+)$/u.exec(line);
      current = match
        ? {
            oldPath: normalizeRelativePath(match[1] ?? ""),
            path: normalizeRelativePath(match[2] ?? ""),
            status: "modified",
            ranges: [],
            scope,
          }
        : undefined;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("new file mode")) current.status = "added";
    if (line.startsWith("deleted file mode")) current.status = "deleted";
    if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldPath = normalizeRelativePath(line.slice("rename from ".length));
    }
    if (line.startsWith("rename to ")) {
      current.status = "renamed";
      current.path = normalizeRelativePath(line.slice("rename to ".length));
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (!hunk) continue;
    const newStart = Number(hunk[3]);
    const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
    current.ranges.push(
      newCount === 0
        ? { start: newStart, end: newStart }
        : { start: newStart, end: newStart + newCount - 1 },
    );
  }
  if (current) changes.push(current);
  return combineChanges(changes.filter((change) => change.path.length > 0));
}

function diffChanges(
  repoRoot: string,
  options: { cached?: boolean; baseRef?: string; paths?: string[]; scope: ReviewScopeSource },
): Promise<DiffFileChange[]> {
  const args = ["diff", "--unified=0", "--no-color", "--no-ext-diff", "--find-renames"];
  if (options.cached) args.push("--cached");
  if (options.baseRef) args.push(`${validateGitRef(options.baseRef)}...HEAD`);
  if (options.paths?.length) args.push("--", ...options.paths.map(normalizeRelativePath));
  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  return Promise.resolve(
    result.error || result.status !== 0 ? [] : parseUnifiedDiff(result.stdout, options.scope),
  );
}

async function getUntrackedFileChanges(repoRoot: string): Promise<DiffFileChange[]> {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) return [];
  const entries = result.stdout.toString("utf8").split("\0").filter(Boolean);
  const changes: DiffFileChange[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";
    const code = entry.slice(0, 2);
    const path = normalizeRelativePath(entry.slice(3));
    if (code === "??" && path) changes.push(fileLevelChange(path, "unstaged", "added"));
    if ((code.startsWith("R") || code.endsWith("R")) && entries[index + 1]) index += 1;
  }
  return changes;
}

async function findDefaultBaseRef(repoRoot: string): Promise<string | undefined> {
  for (const ref of ["@{upstream}", "origin/main", "origin/master", "main", "master"]) {
    if (ref !== "@{upstream}" && !SAFE_GIT_REF.test(ref)) continue;
    const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    if (!result.error && result.status === 0) return ref;
  }
  return undefined;
}

function combineChanges(changes: DiffFileChange[]): DiffFileChange[] {
  const byPath = new Map<string, DiffFileChange>();
  for (const change of changes) {
    const existing = byPath.get(change.path);
    if (!existing) {
      byPath.set(change.path, { ...change, ranges: dedupeRanges(change.ranges) });
      continue;
    }
    existing.ranges = dedupeRanges([...existing.ranges, ...change.ranges]);
    existing.oldPath ??= change.oldPath;
    if (existing.status === "modified") existing.status = change.status;
  }
  return [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
}

function dedupeRanges(ranges: ChangedLineRange[]): ChangedLineRange[] {
  const seen = new Set<string>();
  return ranges.filter((range) => {
    const key = `${range.start}:${range.end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function fileLevelChange(
  path: string,
  scope: ReviewScopeSource,
  status: DiffFileChange["status"],
): DiffFileChange {
  return { path: normalizeRelativePath(path), status, ranges: [], scope };
}

function normalizeRelativePath(path: string): string {
  return path
    .replace(/\\/gu, "/")
    .replace(/^\.?\//u, "")
    .replace(/^a\//u, "")
    .replace(/^b\//u, "");
}
