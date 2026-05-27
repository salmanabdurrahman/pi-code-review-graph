/**
 * Pre-publish guard for npm package contents and dependency metadata.
 *
 * The guard builds `dist`, runs npm's official dry-run pack inspection, and
 * fails when local runtime artifacts or dependency metadata drift into an
 * unsafe publish shape.
 */

import { readFile } from "node:fs/promises";
import { $ } from "bun";

interface PackEntry {
  files?: Array<{ path: string }>;
}

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
}

const REQUIRED_RUNTIME_DEPENDENCIES = new Set(["web-tree-sitter"]);
const REQUIRED_DEV_DEPENDENCIES = new Set(["tree-sitter-rust", "typescript", "@biomejs/biome"]);
const REQUIRED_PEER_DEPENDENCIES = new Set([
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
]);
const FORBIDDEN_PACK_PATTERNS = [
  /^\.pi\//u,
  /^references\//u,
  /^scripts\//u,
  /^test\//u,
  /^tasks\//u,
  /^node_modules\//u,
  /(^|\/)\.env/u,
  /\.db(?:-|$|\.)/u,
  /\.sqlite(?:3)?(?:-|$|\.)/u,
  /\.log$/u,
  /\.tgz$/u,
];

await $`bun run build`;

const packageJson = JSON.parse(await readFile("package.json", "utf8")) as PackageJson;
validateDependencyMetadata(packageJson);

const dryRun = await $`npm pack --dry-run --ignore-scripts --json`.text();
const [pack] = JSON.parse(dryRun) as PackEntry[];
if (!pack) {
  throw new Error("npm pack dry-run returned no package metadata.");
}
const files = pack.files?.map((file) => file.path).sort() ?? [];

if (files.length === 0) {
  throw new Error("npm pack dry-run returned no files.");
}

for (const path of files) {
  if (FORBIDDEN_PACK_PATTERNS.some((pattern) => pattern.test(path))) {
    throw new Error(`Forbidden file in npm pack dry-run: ${path}`);
  }
}

for (const required of ["package.json", "README.md", "LICENSE", "dist/index.ts"]) {
  if (!files.includes(required)) {
    throw new Error(`Required file missing from npm pack dry-run: ${required}`);
  }
}

if (!files.includes("dist/src/parser/assets/tree-sitter-rust.wasm")) {
  throw new Error("Rust parser asset missing from npm pack dry-run.");
}

console.log(`npm package audit passed: ${files.length} files`);

function validateDependencyMetadata(packageJson: PackageJson): void {
  const runtimeDeps = new Set(Object.keys(packageJson.dependencies ?? {}));
  const devDeps = new Set(Object.keys(packageJson.devDependencies ?? {}));
  const peerDeps = new Set(Object.keys(packageJson.peerDependencies ?? {}));

  for (const dependency of REQUIRED_RUNTIME_DEPENDENCIES) {
    if (!runtimeDeps.has(dependency)) {
      throw new Error(`Missing runtime dependency: ${dependency}`);
    }
  }

  for (const dependency of REQUIRED_DEV_DEPENDENCIES) {
    if (!devDeps.has(dependency)) {
      throw new Error(`Missing dev dependency: ${dependency}`);
    }
  }

  for (const dependency of REQUIRED_PEER_DEPENDENCIES) {
    if (!peerDeps.has(dependency)) {
      throw new Error(`Missing peer dependency: ${dependency}`);
    }
  }

  for (const dependency of ["tree-sitter-rust", "typescript", "@biomejs/biome"]) {
    if (runtimeDeps.has(dependency)) {
      throw new Error(`Dev-only dependency listed as runtime dependency: ${dependency}`);
    }
  }

  const extensions = packageJson.pi?.extensions ?? [];
  if (!extensions.includes("./dist/index.ts")) {
    throw new Error("package.json pi.extensions must include ./dist/index.ts.");
  }
}
