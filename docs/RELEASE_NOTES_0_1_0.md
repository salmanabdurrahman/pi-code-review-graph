# Release notes draft — 0.1.0

First public publish draft for `pi-code-review-graph`.

## Install

```bash
pi install npm:pi-code-review-graph
/reload
/crg-enable
/crg-build
```

## Included support

- TypeScript and JavaScript indexing are default and use the TypeScript Compiler API.
- Python indexing is default when `python3` or `python` is available; missing runtime warns and skips `.py` files.
- Go indexing is default when `go` is available; missing runtime warns and skips `.go` files.
- Rust indexing is default through bundled `tree-sitter-rust.wasm`; no local Rust toolchain is required.
- Cross-file calls and non-TS test links remain best-effort. See `docs/LANGUAGE_SUPPORT.md` for confidence tiers and gaps.

## Privacy stance

- Local-first runtime.
- No telemetry.
- No default network calls.
- Graph DB and metrics stay under `.pi/code-review-graph/`.
- Review commands are read-only and include no-edit instructions.

## Resolved release blockers

- Pi API compatibility fixed for `sendUserMessage`, assistant `message_end` parsing, review panel editor fallback, notification levels, and non-UI contexts.
- Review scope now handles explicit paths, unstaged, staged, branch diff, untracked files, rename/delete, and paths with spaces.
- Graph rebuild/update cleanup purges deleted and renamed files from nodes, edges, FTS, and package-boundary data.
- Parser accuracy hardening covers JS/TS language labels, bounded walkers, inheritance/interface edges, cross-file import/test resolution, and confidence tiers.
- Command-level review smoke now verifies `/crg-review` prompt dispatch and `/crg-review-panel` rendering.

## Accepted limitations

- Local interactive Pi smoke must still be recorded by maintainer before tag push because CI cannot prove local TUI behavior end-to-end.
- Non-TS cross-file calls and test links remain best-effort and confidence-tagged.

## Publish guardrails

Before tagging release:

```bash
bun run check
bun run smoke:node-sqlite
bun run smoke:review-flow
bun run benchmark small
bun run pack:dry-run
bun run prepublish:audit
```

Maintainer must confirm npm trusted publishing settings on npmjs.com before pushing `v0.1.0`.

## Rollback

If package is published with a critical issue, deprecate affected version and publish a patch:

```bash
npm deprecate pi-code-review-graph@0.1.0 "Deprecated: use newer fixed version"
```
