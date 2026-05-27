/**
 * Repository identity helpers for graph storage and config resolution.
 *
 * Repo detection needs stable repo detection that works in git repos and plain
 * directories. Repo keys are derived from normalized location plus remote when
 * available so local storage remains stable across sessions.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

/** Stable identity for current working repo or fallback directory. */
export interface RepoIdentity {
  cwd: string;
  gitRoot: string;
  repoRoot: string;
  repoKey: string;
  isGitRepo: boolean;
  originUrl?: string;
}

/** Discover repo identity from cwd using git when available, else cwd fallback. */
export async function identifyRepo(cwd: string): Promise<RepoIdentity> {
  const normalizedCwd = resolve(cwd);
  const gitRoot = runGitCommand(normalizedCwd, ["rev-parse", "--show-toplevel"]);
  const isGitRepo = Boolean(gitRoot);
  const repoRoot = resolve(gitRoot ?? normalizedCwd);
  const originUrl = runGitCommand(repoRoot, ["remote", "get-url", "origin"]) ?? undefined;
  const repoKey = deriveRepoKey(repoRoot, originUrl);

  return {
    cwd: normalizedCwd,
    gitRoot: repoRoot,
    repoRoot,
    repoKey,
    isGitRepo,
    originUrl,
  };
}

/** Derive stable repo key from repo root plus remote origin when present. */
export function deriveRepoKey(repoRoot: string, originUrl?: string): string {
  const normalizedRoot = resolve(repoRoot);
  const normalizedOrigin = normalizeOriginUrl(originUrl);
  const digest = createHash("sha256")
    .update(`${normalizedRoot}\n${normalizedOrigin ?? ""}`)
    .digest("hex");

  return digest;
}

function normalizeOriginUrl(originUrl?: string): string | undefined {
  const trimmed = originUrl?.trim();
  if (!trimmed) {
    return undefined;
  }

  return trimmed.replace(/\.git$/u, "");
}

function runGitCommand(cwd: string, args: string[]): string | undefined {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });

  if (result.error || result.status !== 0) {
    return undefined;
  }

  const value = result.stdout.trim();
  return value.length > 0 ? value : undefined;
}
