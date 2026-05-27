/**
 * Python AST parser using local Python stdlib `ast` module.
 *
 * This path avoids npm native parser dependencies and relies on Python's
 * official parser when a Python executable is available on PATH.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { GraphEdgeRecord, GraphNodeRecord } from "../graph/store";
import type { RepoSourceFile } from "../repo/files";
import type { ParsedSourceFile } from "./adapter";

/** Context for Python AST parsing. */
export interface PythonAstParserContext {
  repoRoot: string;
  executable: string;
}

interface PythonAstPayload {
  declarations: Array<{
    kind: "Function" | "Class" | "Test";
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

/** Create Python AST parser context and verify executable availability. */
export async function createPythonAstParserContext(
  repoRoot: string,
): Promise<PythonAstParserContext> {
  const executable = await resolvePythonExecutable();
  return { repoRoot, executable };
}

/** Parse Python source with Python stdlib AST and convert output to graph records. */
export async function parsePythonAstFile(
  source: RepoSourceFile,
  context: PythonAstParserContext,
): Promise<ParsedSourceFile> {
  const content = await readFile(source.absolutePath, "utf8");
  const fileHash = createHash("sha256").update(content).digest("hex");
  const lines = content.split(/\r?\n/u);
  const payload = await runPythonAst(context.executable, source.absolutePath);
  const now = Date.now();
  const isFileTest = isPythonTestPath(source.relativePath);
  const nodes: GraphNodeRecord[] = [
    {
      kind: "File",
      name: source.relativePath.split("/").at(-1) ?? source.relativePath,
      qualifiedName: source.relativePath,
      filePath: source.relativePath,
      lineStart: 1,
      lineEnd: Math.max(lines.length, 1),
      language: "python",
      parentName: null,
      params: null,
      returnType: null,
      isTest: isFileTest,
      fileHash,
      extraJson: JSON.stringify({
        parser: "python-ast",
        docs: "https://docs.python.org/3/library/ast.html",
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
      language: "python",
      parentName: declaration.parentName
        ? `${source.relativePath}#${declaration.parentName}`
        : source.relativePath,
      params: declaration.params,
      returnType: null,
      isTest: isFileTest || declaration.kind === "Test" || declaration.name.startsWith("test_"),
      fileHash,
      extraJson: JSON.stringify({ parser: "python-ast" }),
      updatedAt: now,
    });
    edges.push(
      edge(
        "CONTAINS",
        declaration.parentName
          ? `${source.relativePath}#${declaration.parentName}`
          : source.relativePath,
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
        { unresolved: true },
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
        { parser: "python-ast" },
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
        { parser: "python-ast" },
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

async function resolvePythonExecutable(): Promise<string> {
  if (process.env.CRG_DISABLE_PYTHON_AST === "1") {
    throw new Error(
      "Python AST parser disabled by CRG_DISABLE_PYTHON_AST. Keep Python feature flag disabled or install Python 3.",
    );
  }
  for (const executable of ["python3", "python"]) {
    if (await canRunPython(executable)) return executable;
  }
  throw new Error(
    "Python AST parser requires `python3` or `python` on PATH. Keep Python feature flag disabled or install Python 3.",
  );
}

function canRunPython(executable: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(executable, ["-c", "import ast, json; print('ok')"], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5_000,
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
  });
}

function runPythonAst(executable: string, filePath: string): Promise<PythonAstPayload> {
  const script = `
import ast, json, sys
path = sys.argv[1]
with open(path, 'r', encoding='utf-8') as f:
    source = f.read()
tree = ast.parse(source, filename=path)
decls, imports, calls, tested_by = [], [], [], []
stack = []
known = set()
for node in ast.walk(tree):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        known.add(node.name)

def call_name(func):
    if isinstance(func, ast.Name): return func.id
    if isinstance(func, ast.Attribute): return func.attr
    return None

class Visitor(ast.NodeVisitor):
    def visit_FunctionDef(self, node): self._fn(node)
    def visit_AsyncFunctionDef(self, node): self._fn(node)
    def _fn(self, node):
        parent = stack[-1] if stack else None
        kind = 'Test' if node.name.startswith('test_') else 'Function'
        params = ','.join([a.arg for a in node.args.args])
        decls.append({'kind': kind, 'name': node.name, 'line': node.lineno, 'endLine': getattr(node, 'end_lineno', node.lineno), 'parentName': parent, 'params': params})
        stack.append(node.name); self.generic_visit(node); stack.pop()
    def visit_ClassDef(self, node):
        parent = stack[-1] if stack else None
        decls.append({'kind': 'Class', 'name': node.name, 'line': node.lineno, 'endLine': getattr(node, 'end_lineno', node.lineno), 'parentName': parent, 'params': None})
        stack.append(node.name); self.generic_visit(node); stack.pop()
    def visit_Import(self, node):
        for alias in node.names: imports.append({'target': alias.name, 'line': node.lineno})
    def visit_ImportFrom(self, node):
        dots = '.' * int(node.level or 0)
        base = dots + (node.module or '')
        for alias in node.names: imports.append({'target': base + ('.' + alias.name if base and alias.name != '*' else alias.name), 'line': node.lineno})
    def visit_Call(self, node):
        name = call_name(node.func)
        if name:
            current = stack[-1] if stack else None
            calls.append({'source': current, 'target': name, 'line': node.lineno, 'resolved': name in known})
            if current and current.startswith('test_') and name in known:
                tested_by.append({'source': current, 'target': name, 'line': node.lineno})
        self.generic_visit(node)
Visitor().visit(tree)
print(json.dumps({'declarations': decls, 'imports': imports, 'calls': calls, 'testedBy': tested_by}))
`;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-c", script, filePath], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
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
      if (code !== 0) reject(new Error(`Python AST parser failed: ${stderr.trim()}`));
      else resolve(JSON.parse(stdout) as PythonAstPayload);
    });
  });
}

function isPythonTestPath(path: string): boolean {
  return /(^|\/)(tests?|__tests__)(\/|$)|(^|\/)test_[^/]+\.py$|_test\.py$/u.test(path);
}
