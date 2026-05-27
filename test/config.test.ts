/** Repo config tests verify default merge, persisted enablement, and legacy language compatibility. */

import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  enableRepoConfig,
  getConfigPath,
  loadRepoConfig,
} from "../src/repo/config";
import { identifyRepo } from "../src/repo/identify";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

test("loadRepoConfig returns defaults when config missing", async () => {
  const root = await makeTempDir("crg-config-default-");
  try {
    const result = await loadRepoConfig(root);
    expect(result.exists).toBe(false);
    expect(result.config).toEqual(DEFAULT_CONFIG);
    expect(result.path).toBe(getConfigPath(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("enableRepoConfig writes merged config", async () => {
  const root = await makeTempDir("crg-config-enable-");
  try {
    const identity = await identifyRepo(root);
    const result = await enableRepoConfig(identity);
    expect(result.config.enabled).toBe(true);
    const persisted = JSON.parse(await readFile(result.path, "utf8")) as { enabled: boolean };
    expect(persisted.enabled).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRepoConfig rejects invalid config shape", async () => {
  const root = await makeTempDir("crg-config-invalid-");
  const configPath = getConfigPath(root);
  await Bun.write(configPath, JSON.stringify({ enabled: "yes" }));

  try {
    await expect(loadRepoConfig(root)).rejects.toThrow("expected boolean");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRepoConfig merges partial config", async () => {
  const root = await makeTempDir("crg-config-merge-");
  const configPath = getConfigPath(root);
  await Bun.write(
    configPath,
    JSON.stringify({ enabled: false, review: { includeTestGaps: false } }),
  );

  try {
    const result = await loadRepoConfig(root);
    expect(result.config.enabled).toBe(false);
    expect(result.config.review.includeTestGaps).toBe(false);
    expect(result.config.review.includeAiSlopChecks).toBe(true);
    expect(result.config.enabledLanguages).toEqual([
      "typescript",
      "javascript",
      "python",
      "go",
      "rust",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadRepoConfig accepts legacy experimental language flags", async () => {
  const root = await makeTempDir("crg-config-legacy-languages-");
  const configPath = getConfigPath(root);
  await Bun.write(
    configPath,
    JSON.stringify({ enabledLanguages: ["typescript"], experimentalLanguages: ["python"] }),
  );

  try {
    const result = await loadRepoConfig(root);
    expect(result.config.enabledLanguages).toEqual(["typescript", "python"]);
    expect(result.config.experimentalLanguages).toEqual(["python"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
