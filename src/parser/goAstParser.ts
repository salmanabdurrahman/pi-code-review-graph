/**
 * Go AST parser using local Go stdlib `go/parser` package.
 *
 * This parser promotes Go beyond heuristic indexing without adding npm native
 * dependencies. It requires a local `go` executable and runs a small helper that
 * emits JSON graph facts from Go's official AST.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { RepoSourceFile } from "../repo/files";
import type { ParsedSourceFile } from "./adapter";

/** Context for Go AST parsing. */
export interface GoAstParserContext {
  repoRoot: string;
  executable: string;
}

interface GoAstPayload {
  packageName: string;
  declarations: Array<{
    kind: "Function" | "Method" | "Test" | "Type";
    name: string;
    line: number;
    endLine: number;
    parentName: string | null;
    params: string | null;
  }>;
  imports: Array<{ target: string; line: number }>;
  calls: Array<{ source: string | null; target: string; line: number; resolved: boolean }>;
  testedBy: Array<{ source: string; target: string; line: number }>;
}

/** Create Go AST parser context and verify executable availability. */
export async function createGoAstParserContext(repoRoot: string): Promise<GoAstParserContext> {
  const executable = await resolveGoExecutable();
  return { repoRoot, executable };
}

/** Parse Go source with Go stdlib AST and convert output to graph records. */
export async function parseGoAstFile(
  source: RepoSourceFile,
  context: GoAstParserContext,
): Promise<ParsedSourceFile> {
  const content = await readFile(source.absolutePath, "utf8");
  const fileHash = createHash("sha256").update(content).digest("hex");
  const lines = content.split(/\r?\n/u);
  const payload = await runGoAst(context.executable, source.absolutePath);
  const now = Date.now();
  const isFileTest = source.relativePath.endsWith("_test.go");
  const nodes: GraphNodeRecord[] = [
    {
      kind: "File",
      name: source.relativePath.split("/").at(-1) ?? source.relativePath,
      qualifiedName: source.relativePath,
      filePath: source.relativePath,
      lineStart: 1,
      lineEnd: Math.max(lines.length, 1),
      language: "go",
      parentName: null,
      params: null,
      returnType: null,
      isTest: isFileTest,
      fileHash,
      extraJson: JSON.stringify({
        parser: "go-ast",
        docs: "https://pkg.go.dev/go/parser",
        packageName: payload.packageName,
      }),
      updatedAt: now,
    },
  ];
  const edges: GraphEdgeRecord[] = [];
  const declarations = new Set<string>();

  for (const declaration of payload.declarations) {
    const qualifiedName = `${source.relativePath}#${declaration.name}`;
    declarations.add(declaration.name);
    nodes.push({
      kind: declaration.kind,
      name: declaration.name,
      qualifiedName,
      filePath: source.relativePath,
      lineStart: declaration.line,
      lineEnd: declaration.endLine,
      language: "go",
      parentName: declaration.parentName
        ? `${source.relativePath}#${declaration.parentName}`
        : source.relativePath,
      params: declaration.params,
      returnType: null,
      isTest: isFileTest || declaration.kind === "Test",
      fileHash,
      extraJson: JSON.stringify({ parser: "go-ast" }),
      updatedAt: now,
    });
    edges.push(
      edge(
        "CONTAINS",
        source.relativePath,
        qualifiedName,
        source.relativePath,
        declaration.line,
        1,
        "AST",
        {},
      ),
    );
  }

  for (const imported of payload.imports) {
    edges.push(
      edge(
        "IMPORTS_FROM",
        source.relativePath,
        imported.target,
        source.relativePath,
        imported.line,
        1,
        "AST",
        { parser: "go-ast" },
      ),
    );
  }

  for (const call of payload.calls) {
    const sourceQualified = call.source
      ? `${source.relativePath}#${call.source}`
      : source.relativePath;
    const targetQualified =
      call.resolved || declarations.has(call.target)
        ? `${source.relativePath}#${call.target}`
        : call.target;
    edges.push(
      edge(
        "CALLS",
        sourceQualified,
        targetQualified,
        source.relativePath,
        call.line,
        call.resolved ? 0.95 : 0.8,
        call.resolved ? "AST" : "HEURISTIC",
        { parser: "go-ast" },
      ),
    );
  }

  for (const tested of payload.testedBy) {
    edges.push(
      edge(
        "TESTED_BY",
        `${source.relativePath}#${tested.target}`,
        `${source.relativePath}#${tested.source}`,
        source.relativePath,
        tested.line,
        0.75,
        "HEURISTIC",
        { parser: "go-ast" },
      ),
    );
  }

  return {
    filePath: source.relativePath,
    fileHash,
    nodes,
    edges,
    exportedNames: [...declarations],
  };
}

function edge(
  kind: string,
  sourceQualified: string,
  targetQualified: string,
  filePath: string,
  line: number,
  confidence: number,
  confidenceTier: "AST" | "HEURISTIC",
  extra: unknown,
): GraphEdgeRecord {
  return {
    kind,
    sourceQualified,
    targetQualified,
    filePath,
    line,
    confidence,
    confidenceTier,
    extraJson: JSON.stringify(extra),
    updatedAt: Date.now(),
  };
}

async function resolveGoExecutable(): Promise<string> {
  if (process.env.CRG_DISABLE_GO_AST === "1") {
    throw new Error(
      "Go AST parser disabled by CRG_DISABLE_GO_AST. Keep Go feature flag disabled or install Go.",
    );
  }
  if (await canRunGo("go")) return "go";
  throw new Error(
    "Go AST parser requires `go` on PATH. Keep Go feature flag disabled or install Go.",
  );
}

function canRunGo(executable: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(executable, ["version"], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5_000,
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

async function runGoAst(executable: string, filePath: string): Promise<GoAstPayload> {
  const dir = await mkdtemp(join(tmpdir(), "crg-go-ast-"));
  const helperPath = join(dir, "main.go");
  await writeFile(helperPath, GO_HELPER, "utf8");
  try {
    const output = await runProcess(executable, ["run", "main.go", "--", filePath], dir);
    return normalizeGoPayload(JSON.parse(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function normalizeGoPayload(raw: any): GoAstPayload {
  return {
    packageName: raw.PackageName ?? "",
    declarations: (raw.Declarations ?? []).map((item: any) => ({
      kind: item.Kind,
      name: item.Name,
      line: item.Line,
      endLine: item.EndLine,
      parentName: item.ParentName ?? null,
      params: item.Params ?? null,
    })),
    imports: (raw.Imports ?? []).map((item: any) => ({ target: item.Target, line: item.Line })),
    calls: (raw.Calls ?? []).map((item: any) => ({
      source: item.Source ?? null,
      target: item.Target,
      line: item.Line,
      resolved: Boolean(item.Resolved),
    })),
    testedBy: (raw.TestedBy ?? []).map((item: any) => ({
      source: item.Source,
      target: item.Target,
      line: item.Line,
    })),
  };
}

function runProcess(command: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Go AST parser failed: ${stderr.trim() || `exit ${code}`}`));
    });
  });
}

const GO_HELPER = String.raw`
package main

import (
  "encoding/json"
  "go/ast"
  "go/parser"
  "go/token"
  "os"
  "strings"
)

type decl struct { Kind, Name string; Line, EndLine int; ParentName *string; Params *string }
type imp struct { Target string; Line int }
type call struct { Source *string; Target string; Line int; Resolved bool }
type tested struct { Source, Target string; Line int }
type payload struct { PackageName string; Declarations []decl; Imports []imp; Calls []call; TestedBy []tested }

func main() {
  fset := token.NewFileSet()
  file, err := parser.ParseFile(fset, os.Args[2], nil, parser.ParseComments)
  if err != nil { panic(err) }
  out := payload{PackageName: file.Name.Name}
  known := map[string]bool{}
  for _, d := range file.Decls {
    if fn, ok := d.(*ast.FuncDecl); ok { known[declName(fn)] = true }
    if gd, ok := d.(*ast.GenDecl); ok && gd.Tok == token.TYPE {
      for _, spec := range gd.Specs { if ts, ok := spec.(*ast.TypeSpec); ok { known[ts.Name.Name] = true } }
    }
  }
  for _, spec := range file.Imports {
    target := strings.Trim(spec.Path.Value, "\"")
    out.Imports = append(out.Imports, imp{Target: target, Line: fset.Position(spec.Pos()).Line})
  }
  for _, d := range file.Decls {
    switch n := d.(type) {
    case *ast.FuncDecl:
      name := declName(n); kind := "Function"; if n.Recv != nil { kind = "Method" }; if strings.HasPrefix(name, "Test") { kind = "Test" }
      params := fieldNames(n.Type.Params)
      out.Declarations = append(out.Declarations, decl{Kind: kind, Name: name, Line: fset.Position(n.Pos()).Line, EndLine: fset.Position(n.End()).Line, Params: &params})
      current := name
      ast.Inspect(n.Body, func(node ast.Node) bool {
        ce, ok := node.(*ast.CallExpr); if !ok { return true }
        target := callName(ce.Fun); if target == "" { return true }
        resolved := known[target]
        out.Calls = append(out.Calls, call{Source: &current, Target: target, Line: fset.Position(ce.Pos()).Line, Resolved: resolved})
        if kind == "Test" && resolved { out.TestedBy = append(out.TestedBy, tested{Source: current, Target: target, Line: fset.Position(ce.Pos()).Line}) }
        return true
      })
    case *ast.GenDecl:
      if n.Tok == token.TYPE {
        for _, spec := range n.Specs { if ts, ok := spec.(*ast.TypeSpec); ok { out.Declarations = append(out.Declarations, decl{Kind: "Type", Name: ts.Name.Name, Line: fset.Position(ts.Pos()).Line, EndLine: fset.Position(ts.End()).Line}) } }
      }
    }
  }
  json.NewEncoder(os.Stdout).Encode(out)
}

func declName(fn *ast.FuncDecl) string { if fn.Recv == nil { return fn.Name.Name }; return fn.Name.Name }
func callName(expr ast.Expr) string { switch n := expr.(type) { case *ast.Ident: return n.Name; case *ast.SelectorExpr: return n.Sel.Name }; return "" }
func fieldNames(list *ast.FieldList) string { if list == nil { return "" }; names := []string{}; for _, field := range list.List { for _, name := range field.Names { names = append(names, name.Name) } }; return strings.Join(names, ",") }
`;
