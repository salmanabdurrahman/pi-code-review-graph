/** Repo identity tests verify stable git and non-git root detection. */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identifyRepo } from "../src/repo/identify";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function git(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode).toBe(0);
}

test("identifyRepo resolves git root and stable repo key", async () => {
  const root = await makeTempDir("crg-identify-git-");
  const nested = join(root, "packages", "app");
  await mkdir(nested, { recursive: true });
  await writeFile(join(root, "README.md"), "# demo\n", "utf8");
  git(root, ["init"]);
  git(root, ["remote", "add", "origin", "git@github.com:demo/repo.git"]);

  try {
    const identity = await identifyRepo(nested);
    expect(identity.isGitRepo).toBe(true);
    expect(identity.gitRoot.endsWith(root)).toBe(true);
    expect(identity.repoRoot.endsWith(root)).toBe(true);
    expect(identity.originUrl).toBe("git@github.com:demo/repo.git");
    expect(identity.repoKey).toHaveLength(64);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("identifyRepo falls back to cwd for non-git directory", async () => {
  const root = await makeTempDir("crg-identify-fallback-");

  try {
    const identity = await identifyRepo(root);
    expect(identity.isGitRepo).toBe(false);
    expect(identity.gitRoot.endsWith(root)).toBe(true);
    expect(identity.repoRoot.endsWith(root)).toBe(true);
    expect(identity.originUrl).toBeUndefined();
    expect(identity.repoKey).toHaveLength(64);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
