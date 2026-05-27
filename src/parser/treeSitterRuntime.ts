/**
 * Tree-sitter WebAssembly runtime spike notes and feature gate.
 *
 * Official docs require `Parser.init()`, loading a language `.wasm`, assigning
 * it with `parser.setLanguage(language)`, then parsing source. The npm docs also
 * state grammar wasm files are generated separately or shipped by language
 * packages. CRG accepts this path only for Rust by bundling one Rust grammar
 * asset and keeps broader Tree-sitter language expansion deferred.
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
  accepted: true,
  reason:
    "Accepted for Rust only: bundle one tree-sitter-rust.wasm asset with web-tree-sitter; broader multi-language WASM expansion remains deferred pending package-size/install review.",
  officialDocs: [
    "https://github.com/tree-sitter/tree-sitter/blob/master/lib/binding_web/README.md",
    "https://tree-sitter.github.io/tree-sitter/using-parsers/",
    "https://www.npmjs.com/package/web-tree-sitter",
  ],
  featureFlag: "experimentalLanguages",
};
