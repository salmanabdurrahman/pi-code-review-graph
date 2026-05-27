/** Build-output tests verify published dist contains runtime files only. */

import { expect, test } from "bun:test";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = process.cwd();
const distRoot = join(repoRoot, "dist");

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test("build script creates dist with runtime entrypoints only", async () => {
  await mkdir(join(repoRoot, "src", "fixtures"), { recursive: true });
  await writeFile(join(repoRoot, "src", "fixtures", "sample.ts"), "export const fixture = true;\n");
  await mkdir(distRoot, { recursive: true });
  await writeFile(join(distRoot, "stale.ts"), "export const stale = true;\n");

  try {
    const build = Bun.spawnSync(["bun", "scripts/build-package.ts"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(build.exitCode).toBe(0);
    expect(await exists(join(distRoot, "index.ts"))).toBe(true);
    expect(await exists(join(distRoot, "src", "extension.ts"))).toBe(true);
    expect(await exists(join(distRoot, "src", "commands", "status.ts"))).toBe(true);
    expect(await exists(join(distRoot, "stale.ts"))).toBe(false);
    expect(await exists(join(distRoot, "src", "fixtures", "sample.ts"))).toBe(false);

    const distModule = await import(pathToFileURL(join(distRoot, "index.ts")).href);
    expect(typeof distModule.default).toBe("function");
  } finally {
    await rm(join(repoRoot, "src", "fixtures"), {
      recursive: true,
      force: true,
    });
  }
});
