/**
 * Repo-local config loader and writer for pi-code-review-graph.
 *
 * Config lives under `.pi/code-review-graph.json`. Loader merges defaults,
 * validates shape, and keeps extension behavior deterministic even when users
 * provide partial config.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RepoIdentity } from "./identify";

/** Review-specific config flags. */
export interface CrgReviewConfig {
  includeAiSlopChecks: boolean;
  includeTestGaps: boolean;
  readinessScore: boolean;
}

/** Repo-local CRG config shape. */
export type ExperimentalLanguage = "python" | "go" | "rust";

/** Language identifiers accepted by repo config. */
export type EnabledLanguage = "typescript" | "javascript" | "python" | "go" | "rust";

export interface CrgConfig {
  enabled: boolean;
  include: string[];
  exclude: string[];
  enabledLanguages: EnabledLanguage[];
  experimentalLanguages: ExperimentalLanguage[];
  maxFileBytes: number;
  maxImpactDepth: number;
  maxImpactNodes: number;
  maxContextChars: number;
  autoInjectContext: boolean;
  autoUpdateAfterEdit: boolean;
  review: CrgReviewConfig;
}

/** Default config used for new repos and partial config merging. */
export const DEFAULT_CONFIG: CrgConfig = {
  enabled: true,
  include: ["**/*"],
  enabledLanguages: ["typescript", "javascript", "python", "go", "rust"],
  experimentalLanguages: [],
  exclude: [
    ".git/**",
    "node_modules/**",
    "dist/**",
    "build/**",
    "coverage/**",
    ".next/**",
    "*.lock",
    "bun.lock",
    "package-lock.json",
  ],
  maxFileBytes: 300_000,
  maxImpactDepth: 2,
  maxImpactNodes: 500,
  maxContextChars: 50_000,
  autoInjectContext: true,
  autoUpdateAfterEdit: true,
  review: {
    includeAiSlopChecks: true,
    includeTestGaps: true,
    readinessScore: true,
  },
};

/** Return repo-local config file path. */
export function getConfigPath(repoRoot: string): string {
  return join(repoRoot, ".pi", "code-review-graph.json");
}

/** Load config from disk, merge defaults, validate, and expose path. */
export async function loadRepoConfig(
  repoRoot: string,
): Promise<{ path: string; config: CrgConfig; exists: boolean }> {
  const configPath = getConfigPath(repoRoot);
  const raw = await tryReadText(configPath);

  if (raw === undefined) {
    return { path: configPath, config: structuredClone(DEFAULT_CONFIG), exists: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid CRG config JSON at ${configPath}: ${(error as Error).message}`);
  }

  return {
    path: configPath,
    config: validateAndMergeConfig(parsed, configPath),
    exists: true,
  };
}

/** Enable repo config, creating default file when missing. */
export async function enableRepoConfig(
  identity: RepoIdentity,
): Promise<{ path: string; config: CrgConfig; created: boolean }> {
  const loaded = await loadRepoConfig(identity.repoRoot);
  const config = { ...loaded.config, enabled: true };
  await writeRepoConfig(identity.repoRoot, config);
  return { path: loaded.path, config, created: !loaded.exists };
}

/** Disable repo without deleting storage. */
export async function disableRepoConfig(
  identity: RepoIdentity,
): Promise<{ path: string; config: CrgConfig; created: boolean }> {
  const loaded = await loadRepoConfig(identity.repoRoot);
  const config = { ...loaded.config, enabled: false };
  await writeRepoConfig(identity.repoRoot, config);
  return { path: loaded.path, config, created: !loaded.exists };
}

/** Persist repo config as pretty JSON. */
export async function writeRepoConfig(repoRoot: string, config: CrgConfig): Promise<void> {
  const configPath = getConfigPath(repoRoot);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function validateAndMergeConfig(input: unknown, source: string): CrgConfig {
  const value = asRecord(input, source);
  const reviewValue =
    value.review === undefined ? undefined : asRecord(value.review, `${source}:review`);

  return {
    enabled: asBoolean(value.enabled, `${source}:enabled`, DEFAULT_CONFIG.enabled),
    include: asStringArray(value.include, `${source}:include`, DEFAULT_CONFIG.include),
    exclude: asStringArray(value.exclude, `${source}:exclude`, DEFAULT_CONFIG.exclude),
    enabledLanguages: resolveEnabledLanguages(value, source),
    experimentalLanguages: asExperimentalLanguages(
      value.experimentalLanguages,
      `${source}:experimentalLanguages`,
      DEFAULT_CONFIG.experimentalLanguages,
    ),
    maxFileBytes: asPositiveInteger(
      value.maxFileBytes,
      `${source}:maxFileBytes`,
      DEFAULT_CONFIG.maxFileBytes,
    ),
    maxImpactDepth: asPositiveInteger(
      value.maxImpactDepth,
      `${source}:maxImpactDepth`,
      DEFAULT_CONFIG.maxImpactDepth,
    ),
    maxImpactNodes: asPositiveInteger(
      value.maxImpactNodes,
      `${source}:maxImpactNodes`,
      DEFAULT_CONFIG.maxImpactNodes,
    ),
    maxContextChars: asPositiveInteger(
      value.maxContextChars,
      `${source}:maxContextChars`,
      DEFAULT_CONFIG.maxContextChars,
    ),
    autoInjectContext: asBoolean(
      value.autoInjectContext,
      `${source}:autoInjectContext`,
      DEFAULT_CONFIG.autoInjectContext,
    ),
    autoUpdateAfterEdit: asBoolean(
      value.autoUpdateAfterEdit,
      `${source}:autoUpdateAfterEdit`,
      DEFAULT_CONFIG.autoUpdateAfterEdit,
    ),
    review: {
      includeAiSlopChecks: asBoolean(
        reviewValue?.includeAiSlopChecks,
        `${source}:review.includeAiSlopChecks`,
        DEFAULT_CONFIG.review.includeAiSlopChecks,
      ),
      includeTestGaps: asBoolean(
        reviewValue?.includeTestGaps,
        `${source}:review.includeTestGaps`,
        DEFAULT_CONFIG.review.includeTestGaps,
      ),
      readinessScore: asBoolean(
        reviewValue?.readinessScore,
        `${source}:review.readinessScore`,
        DEFAULT_CONFIG.review.readinessScore,
      ),
    },
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid CRG config at ${label}: expected object.`);
  }

  return value as Record<string, unknown>;
}

function asBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "boolean") {
    throw new Error(`Invalid CRG config at ${label}: expected boolean.`);
  }
  return value;
}

function asStringArray(value: unknown, label: string, fallback: string[]): string[] {
  if (value === undefined) {
    return [...fallback];
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw new Error(`Invalid CRG config at ${label}: expected string array.`);
  }
  return [...value];
}

function resolveEnabledLanguages(
  value: Record<string, unknown>,
  source: string,
): EnabledLanguage[] {
  const enabled = asEnabledLanguages(
    value.enabledLanguages,
    `${source}:enabledLanguages`,
    DEFAULT_CONFIG.enabledLanguages,
  );
  const legacy = asExperimentalLanguages(
    value.experimentalLanguages,
    `${source}:experimentalLanguages`,
    DEFAULT_CONFIG.experimentalLanguages,
  );
  return uniqueLanguages([...enabled, ...legacy]);
}

function asExperimentalLanguages(
  value: unknown,
  label: string,
  fallback: ExperimentalLanguage[],
): ExperimentalLanguage[] {
  const languages = asStringArray(value, label, fallback);
  const allowed = new Set(["python", "go", "rust"]);
  for (const language of languages) {
    if (!allowed.has(language)) {
      throw new Error(`Invalid CRG config at ${label}: unsupported language ${language}.`);
    }
  }
  return languages as ExperimentalLanguage[];
}

function asEnabledLanguages(
  value: unknown,
  label: string,
  fallback: EnabledLanguage[],
): EnabledLanguage[] {
  const languages = asStringArray(value, label, fallback);
  const allowed = new Set(["typescript", "javascript", "python", "go", "rust"]);
  for (const language of languages) {
    if (!allowed.has(language)) {
      throw new Error(`Invalid CRG config at ${label}: unsupported language ${language}.`);
    }
  }
  return uniqueLanguages(languages as EnabledLanguage[]);
}

function uniqueLanguages(languages: EnabledLanguage[]): EnabledLanguage[] {
  return [...new Set(languages)];
}

function asPositiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid CRG config at ${label}: expected positive integer.`);
  }
  return value;
}

async function tryReadText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
