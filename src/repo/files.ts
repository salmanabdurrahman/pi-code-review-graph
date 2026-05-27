/**
 * File collection and filtering for graph indexing.
 *
 * Current indexer indexes source files for configured languages. Python and Go
 * may still be skipped later when local runtimes are unavailable.
 */

import { spawnSync } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { CrgConfig } from "./config";

const LANGUAGE_SOURCE_PATTERNS = {
  typescript: /\.[cm]?tsx?$/u,
  javascript: /\.[cm]?jsx?$/u,
  python: /\.py$/u,
  go: /\.go$/u,
  rust: /\.rs$/u,
} as const;
const DEFAULT_SECRET_PATTERNS = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.crt",
  "**/*.cer",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa",
  "**/id_dsa",
  "**/id_ed25519",
] as const;

/** Eligible source file returned to parser/indexer layers. */
export interface RepoSourceFile {
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
}

/** Collect eligible repo source files from git when possible, else filesystem. */
export async function collectRepoSourceFiles(
  repoRoot: string,
  config: CrgConfig,
): Promise<RepoSourceFile[]> {
  const normalizedRoot = resolve(repoRoot);
  const candidates = listGitFiles(normalizedRoot) ?? (await walkFiles(normalizedRoot));
  const results: RepoSourceFile[] = [];

  for (const candidate of candidates) {
    const absolutePath = resolve(normalizedRoot, candidate);
    const relativePath = normalizeRelativePath(relative(normalizedRoot, absolutePath));

    if (relativePath.startsWith("../")) {
      continue;
    }
    if (!isSupportedSourcePath(relativePath, config)) {
      continue;
    }
    if (!matchesAny(relativePath, config.include)) {
      continue;
    }
    if (matchesAny(relativePath, [...config.exclude, ...DEFAULT_SECRET_PATTERNS])) {
      continue;
    }

    const fileStat = await safeStat(absolutePath);
    if (!fileStat?.isFile()) {
      continue;
    }
    if (fileStat.size > config.maxFileBytes) {
      continue;
    }

    if (await looksLikeSecretTextFile(absolutePath, relativePath)) {
      continue;
    }

    results.push({
      absolutePath,
      relativePath,
      sizeBytes: Number(fileStat.size),
    });
  }

  return results.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

/** Detect changed tracked/untracked files for incremental rebuilds. */
export async function collectChangedRepoFiles(repoRoot: string): Promise<string[]> {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });

  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    return [];
  }

  const changed = new Set<string>();
  const entries = result.stdout.toString("utf8").split("\0").filter(Boolean);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? "";
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = normalizeRelativePath(entry.slice(3));
    if (path) changed.add(path);
    if ((code.startsWith("R") || code.endsWith("R")) && entries[index + 1]) {
      changed.add(normalizeRelativePath(entries[index + 1] ?? ""));
      index += 1;
    }
  }

  return [...changed].sort((left, right) => left.localeCompare(right));
}

function isSupportedSourcePath(path: string, config: CrgConfig): boolean {
  return (config.enabledLanguages ?? []).some((language) =>
    LANGUAGE_SOURCE_PATTERNS[language].test(path),
  );
}

function listGitFiles(repoRoot: string): string[] | undefined {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });

  if (result.error || result.status !== 0) {
    return undefined;
  }

  return result.stdout
    .split(/\r?\n/u)
    .map((line) => normalizeRelativePath(line.trim()))
    .filter((line) => line.length > 0);
}

async function walkFiles(root: string, current = root): Promise<string[]> {
  const results: string[] = [];

  for (const entry of await readdir(current, { withFileTypes: true })) {
    const absolutePath = join(current, entry.name);

    if (entry.isDirectory()) {
      results.push(...(await walkFiles(root, absolutePath)));
      continue;
    }

    if (entry.isFile()) {
      results.push(relative(root, absolutePath));
    }
  }

  return results;
}

function matchesAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

const globCache = new Map<string, RegExp>();

function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) {
    return cached;
  }

  const normalized = normalizeRelativePath(pattern);
  let source = "^";

  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? "";

    if (character === "*") {
      const nextCharacter = normalized[index + 1];
      if (nextCharacter === "*") {
        const afterNext = normalized[index + 2];
        if (afterNext === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
        continue;
      }

      source += "[^/]*";
      continue;
    }

    if (character === "?") {
      source += "[^/]";
      continue;
    }

    source += escapeRegExp(character);
  }

  source += "$";
  const expression = new RegExp(source, "u");
  globCache.set(pattern, expression);
  return expression;
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/gu, "\\$&");
}

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

async function safeStat(path: string): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

async function looksLikeSecretTextFile(
  absolutePath: string,
  relativePath: string,
): Promise<boolean> {
  if (/^\.env(?:\..+)?$/u.test(relativePath.split("/").at(-1) ?? "")) {
    return true;
  }

  if (!/\.(?:txt|env|local|example|sample|[cm]?[jt]sx?)$/u.test(relativePath)) {
    return false;
  }

  const preview = await readFile(absolutePath, { encoding: "utf8" }).catch(() => undefined);
  if (!preview) {
    return false;
  }

  return /^-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/mu.test(preview);
}
