# Language support

## Supported now

Default parser support covers TypeScript, JavaScript, Python, Go, and Rust source files:

| Extension | Language            | Status                 |
| --------- | ------------------- | ---------------------- |
| `.ts`     | TypeScript          | default                |
| `.tsx`    | TypeScript/React    | default                |
| `.js`     | JavaScript          | default                |
| `.jsx`    | JavaScript/React    | default                |
| `.mts`    | TypeScript ESM      | default                |
| `.cts`    | TypeScript CommonJS | default                |
| `.mjs`    | JavaScript ESM      | default                |
| `.cjs`    | JavaScript CommonJS | default                |
| `.py`     | Python              | default, runtime-gated |
| `.go`     | Go                  | default, runtime-gated |
| `.rs`     | Rust                | default                |

## Extracted graph data

Current parsers extract:

- exact file language labels for default TS/JS extensions (`ts`, `tsx`, `js`, `jsx`, `mts`, `cts`, `mjs`, `cjs`)
- file, function, class/type, method, interface/type, and test nodes where supported by language syntax
- static imports, dynamic imports best-effort, exports/re-exports where supported
- TS/JS `INHERITS` and `IMPLEMENTS` edges for class/interface heritage clauses
- direct calls, same-file call targets, and TS/JS named/default import targets best-effort
- test blocks and best-effort `TESTED_BY` edges

## Exact vs best-effort support

TS/JS nodes use one qualified-name format: `repo/relative/path.ext` for file nodes and `repo/relative/path.ext::Symbol` for symbols. Methods use parent-qualified symbol suffixes such as `src/service.ts::Service.run`. Python, Go, and Rust already use the same file/symbol separator for graph consistency.

Exact support means parser output is derived directly from language AST syntax available in one file. Best-effort support means no full type checker or package graph is loaded, so edge targets may point at inferred `path::name` candidates or unresolved placeholders with lower confidence.

| Capability                                                 | Exact                                                                        | Best-effort                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| TS/JS declarations, exports, inheritance/interface clauses | AST node ranges, names, language labels                                      | type-only alias semantics and complex computed names                                          |
| TS/JS imports/re-exports                                   | static specifiers resolved through TypeScript module resolver where possible | barrel/index re-export symbol identity, default export aliases, dynamic imports               |
| TS/JS calls/tests                                          | same-file calls, imported named/default call candidates, test block nodes    | constructor/property-chain calls, framework-specific test helpers, full type-aware call graph |
| Python/Go/Rust                                             | declarations/imports/calls/tests from AST/runtime parser                     | cross-file calls, package/type resolution, macro/generated code                               |

## Python, Go, and Rust default support

Python, Go, and Rust are default-enabled for next release because fallback behavior now avoids fragile local runtime failures. Python and Go still need local executables for AST parsing; missing runtimes warn and skip matching files instead of failing `/crg-build` for mixed repos.

| Language | Runtime requirement                                   | Missing runtime behavior                       | Current accuracy gap                                                                                                       |
| -------- | ----------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Python   | local `python3` or `python` executable                | warn and skip `.py`                            | AST declarations/imports/calls/tests exist, but cross-file call resolution and impact accuracy remain best-effort.         |
| Go       | local `go` executable                                 | warn and skip `.go`                            | AST declarations/imports/calls/tests exist, but package-aware call resolution and impact accuracy remain best-effort.      |
| Rust     | bundled `tree-sitter-rust.wasm` via `web-tree-sitter` | build fails only if packaged asset cannot load | AST declarations/imports/calls/tests exist, but macro expansion, trait resolution, and impact accuracy remain best-effort. |

Default language config:

```json
{
  "enabledLanguages": ["typescript", "javascript", "python", "go", "rust"]
}
```

Legacy configs using `experimentalLanguages` still work. Values from `experimentalLanguages` are merged into `enabledLanguages` during config load.

Python uses Python's official stdlib `ast` module through a local executable, so no grammar `.wasm` or native npm parser asset is packaged. Go uses Go's official stdlib `go/parser` package through a local executable, so no grammar `.wasm` or native npm parser asset is packaged. Rust uses `web-tree-sitter` plus the bundled `tree-sitter-rust.wasm` grammar asset, avoiding native Node bindings and local Rust toolchain requirements.

Python extraction covers file, function, class, test nodes, imports, calls, and best-effort `TESTED_BY` edges. Go extraction covers file, function, method, type, test nodes, imports, calls, and best-effort `TESTED_BY` edges. Rust extraction covers file, function, method best-effort, struct/enum/trait type nodes, `use`/`mod` imports, calls, `#[test]` tests, and best-effort `TESTED_BY` edges. AST-derived non-TS parser data uses `AST` confidence where syntax-derived and `HEURISTIC` for inferred fallbacks; unresolved cross-file call/test links stay marked best-effort in review output.

Tree-sitter WebAssembly is accepted only for Rust support at this time. Full multi-language Tree-sitter expansion remains deferred until per-language grammar assets, package size, and Pi install behavior are accepted.

## Benchmark gate

Default support gate uses generated smoke fixtures for each default language plus local benchmark output. Acceptable overhead for generated fixtures before release:

- small fixture full build: under 2 seconds on CI runner
- small fixture incremental update: under 1 second on CI runner
- Python/Go missing runtime path: zero build failure, warning emitted, matching files skipped
- Rust parser: bundled WASM loads under Bun and package build includes `dist/src/parser/assets/tree-sitter-rust.wasm`

Run local benchmark:

```bash
bun run benchmark small
```

## Not supported yet

Deep parsing for Vue/Svelte/Astro SFCs, notebooks, SQL, shell, and native/mobile languages is deferred. Future language support requires official docs research, runtime/package-size checks, fixtures, and accuracy smoke tests before default support.

## Fallback behavior

Unsupported or disabled files are ignored by graph build. Runtime-gated files are skipped with warnings when their parser cannot initialize. They can still appear in git diff output, but impact and symbol-level context are limited to indexed graph data.

## Official docs checked

- Python `ast`: https://docs.python.org/3/library/ast.html
- Go `go/parser`: https://pkg.go.dev/go/parser
- TypeScript Compiler API: https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API
- Tree-sitter WebAssembly bindings: https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md
- GitHub Actions matrix strategy: https://docs.github.com/actions/using-jobs/using-a-matrix-for-your-jobs
