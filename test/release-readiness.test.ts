/**
 * Release-readiness tests keep CI, publish, and public docs wired to the
 * safety requirements captured in project planning docs.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const readText = (path: string) => readFileSync(path, "utf8");

test("CI workflow runs Bun and Node release-readiness checks", () => {
  const workflow = readText(".github/workflows/ci.yml");

  expect(workflow).toContain("oven-sh/setup-bun@v2");
  expect(workflow).toContain("node-version: '22.14.0'");
  expect(workflow).toContain("bun run typecheck");
  expect(workflow).toContain("bun run lint");
  expect(workflow).toContain("bun test ./test");
  expect(workflow).toContain("bun run build");
  expect(workflow).toContain("node scripts/smoke-node-sqlite.mjs");
  expect(workflow).toContain("npm pack --dry-run --ignore-scripts");
  expect(workflow).toContain("actions/upload-artifact@v4");
});

test("publish workflow uses npm trusted publishing prerequisites", () => {
  const workflow = readText(".github/workflows/publish.yml");

  expect(workflow).toContain("id-token: write");
  expect(workflow).toContain("node-version: '22.14.0'");
  expect(workflow).toContain("npm install -g npm@latest");
  expect(workflow).toContain("bun run check");
  expect(workflow).toContain("bun run smoke:node-sqlite");
  expect(workflow).toContain("npm publish");
});

test("public docs cover usage, privacy, language support, and release safety", () => {
  const readme = readText("README.md");
  const release = readText("docs/release.md");
  const privacy = readText("docs/privacy-security.md");
  const languages = readText("docs/language-support.md");

  expect(readme).toContain("/crg-build");
  expect(readme).toContain("/crg-impact");
  expect(readme).toContain("/crg-review");
  expect(readme).toContain("docs/privacy-security.md");
  expect(readme).toContain("docs/language-support.md");
  expect(release).toContain("https://docs.npmjs.com/trusted-publishers/");
  expect(release).toContain("https://bun.com/docs/guides/runtime/cicd");
  expect(privacy).toContain("does not send telemetry");
  expect(languages).toContain(".tsx");
});
