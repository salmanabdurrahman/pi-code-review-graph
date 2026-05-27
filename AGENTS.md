# AGENTS.md — Contributor and AI Agent Guide

This file defines project conventions for humans and AI agents working on `pi-code-review-graph`.

## Project summary

`pi-code-review-graph` is a Pi extension package for local graph-aware code review. It indexes repository structure, computes impact radius, builds bounded review context, and keeps runtime behavior local-first.

Primary goals:

- Keep package installable through Pi and npm.
- Keep runtime local-first, telemetry-free, and safe by default.
- Keep graph data bounded, deterministic, and explainable.
- Keep TypeScript code strict, maintainable, tested, and small.

## Operating principles

- Prefer simple, explicit code over clever abstractions.
- Make narrow, reviewable changes.
- Preserve existing behavior unless change is intentional and tested.
- Treat review commands as read-only unless user explicitly requests source edits.
- Avoid broad rewrites when targeted fixes are enough.
- Keep public docs accurate and avoid overclaiming language or runtime support.

## Runtime and tooling

Use Bun for project development:

- Use `bun install` for dependencies.
- Use `bun run <script>` for package scripts.
- Use `bun test` or `bun test ./test` for tests.
- Use `bun <file>` for TypeScript scripts when possible.
- Use `bun run build` for package build.

Node is used only where runtime compatibility must be verified, such as Node SQLite smoke tests.

Do not add alternate package managers or generated lockfiles.

## Architecture boundaries

Keep these boundaries clear:

- `src/commands/`: Pi command handlers and user-facing command flow.
- `src/tools/`: LLM tool registration and bounded tool output.
- `src/graph/`: graph schema, store, impact, risk, package-boundary logic.
- `src/parser/`: parser adapters and language-specific extraction.
- `src/repo/`: repo discovery, config, file collection, diff parsing.
- `src/context/`: minimal/review context and token savings.
- `src/sqlite/`: runtime SQLite adapters.
- `src/ui/`: Pi UI helpers and safe non-UI fallbacks.
- `scripts/`: development, smoke, benchmark, and publish-audit tooling.
- `test/`: Bun tests and fixtures.

Do not leak raw SQL outside graph/sqlite layers unless a module is explicitly designed as graph query infrastructure.

## Runtime compatibility

Extension runtime must work in Pi-supported environments:

- Bun runtime path may use Bun APIs where isolated to adapters/scripts.
- Node runtime path must stay compatible with supported Pi Node runtime.
- Runtime extension code should avoid Bun-only APIs unless guarded or isolated.
- SQLite access must go through existing adapter contracts.
- Keep subprocess usage safe: fixed argv arrays, bounded timeouts, safe cwd, no shell interpolation.

## Storage rules

Graph writes must stay local:

- Repo config: `.pi/code-review-graph.json`
- Repo storage: `.pi/code-review-graph/`
- Metrics: `.pi/code-review-graph/metrics.jsonl`

Never store secrets, prompts, full review results, or raw large source in local metrics.

Use prepared statements or adapter-safe SQL only. Avoid adding ORM/runtime database dependencies unless accepted through documented design review.

## Parser and language support

Current public support:

- TypeScript and JavaScript: default parser path through TypeScript Compiler API.
- Python and Go: default-enabled when local runtimes exist; missing runtime must warn and skip, not fail mixed repos.
- Rust: default-enabled through bundled WebAssembly grammar and `web-tree-sitter`.

Non-TS cross-file calls, package-aware resolution, macro/generated code, and some test links are best-effort. Keep confidence tiers honest in code and docs.

Before adding parser dependencies or new language support:

1. Check official documentation first.
2. Verify runtime/package-size impact.
3. Add fixtures and smoke tests.
4. Update public language support docs.
5. Keep fallback behavior safe when optional runtime is missing.

## Dependency policy

Before adding any dependency:

- Prefer standard library, existing dependency, or small local implementation.
- Check official docs and package metadata.
- Avoid native dependencies unless strongly justified.
- Keep runtime dependencies minimal and pinned when supply-chain posture requires it.
- Put build/test-only packages in `devDependencies`.
- Keep Pi host packages in `peerDependencies`.

Do not add Prisma, Express, Vite, Jest, Vitest, Webpack, or external DB clients unless project direction explicitly changes.

## Comment and documentation policy

Use English for code comments and technical docs.

Required comments:

- File-level comment for non-obvious files.
- Docstring for every exported function, class, interface, and public type.
- Focused block comment for complex algorithms or heuristics.

Avoid comments that restate obvious code.

File-level comment format:

```ts
/**
 * Short file purpose.
 */

import ...
```

Exactly one blank line must follow file-level comment before imports/code.

## Testing policy

Add or update tests for behavior changes.

Common verification:

```bash
bun run check
```

Useful targeted checks:

```bash
bun test ./test
bun run smoke:node-sqlite
bun run smoke:review-flow
bun run benchmark small
bun run prepublish:audit
bun run pack:dry-run
```

For docs-only changes, verify links, filenames, public wording, and package whitelist when relevant.

## Public package safety

Before release-related changes, verify:

- npm package whitelist includes only intended runtime files and selected public docs.
- No `.pi/`, DB files, logs, env files, tarballs, local references, or scratch artifacts are included.
- `package.json` Pi manifest points to packaged extension output.
- Tool outputs remain bounded and truncated.
- Review prompts remain read-only and include JSON marker contract.
- Public README/docs match actual runtime behavior.

Use publish audit tooling before package changes are considered ready:

```bash
bun run prepublish:audit
npm publish --dry-run --ignore-scripts
```

Do not publish, push release tags, or change npm trusted-publishing settings without maintainer approval.

## Security and privacy rules

- No telemetry.
- No default network calls from runtime.
- Do not read or index `.env`, private keys, certificates, or secret-like files.
- Do not inject raw large source into hidden context by default.
- Validate git refs before passing them to git.
- Keep destructive operations out of review commands.
- Treat malformed assistant JSON and missing UI helpers as recoverable states.

## Git and artifact hygiene

Keep commits focused. Do not commit generated or local-only artifacts:

- `.pi/`
- `dist/`
- `node_modules/`
- database files and SQLite sidecars
- logs and metrics output
- package tarballs
- local environment files
- scratch output

Before handoff, inspect staged files:

```bash
git diff --cached --name-status
git diff --cached --check
git status --short --ignored
```

## Handoff expectations

When finishing work, summarize:

- Files changed.
- Behavior changed.
- Tests or checks run.
- Any skipped checks and reason.
- Remaining maintainer-only gates, if any.

Keep summaries short and specific.
