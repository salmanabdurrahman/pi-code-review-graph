/**
 * Tree-sitter WebAssembly runtime spike notes and feature gate.
 *
 * Official docs require `Parser.init()`, loading a language `.wasm`, assigning
 * it with `parser.setLanguage(language)`, then parsing source. The npm docs also
 * state grammar wasm files are generated separately, typically via
 * `tree-sitter build --wasm`, which adds packaging and size decisions. For that
 * reason CRG keeps Tree-sitter disabled until grammar wasm packaging is accepted.
 */

/** Measured/known Tree-sitter runtime decision for current package. */
export interface TreeSitterRuntimeDecision {
  accepted: boolean;
  reason: string;
  officialDocs: string[];
  featureFlag: string;
}

/** Current Tree-sitter decision documented for non-TS language expansion. */
export const TREE_SITTER_RUNTIME_DECISION: TreeSitterRuntimeDecision = {
  accepted: false,
  reason:
    "Deferred: web-tree-sitter works via wasm, but grammar wasm packaging/package-size/install behavior must be accepted before adding runtime dependency.",
  officialDocs: [
    "https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md",
    "https://tree-sitter.github.io/tree-sitter/using-parsers/",
    "https://www.npmjs.com/package/web-tree-sitter",
  ],
  featureFlag: "experimentalLanguages",
};
