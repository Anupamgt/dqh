import ts from "typescript";
import type { Components } from "./design-system.js";
import type { CoverageSummary, Finding } from "./findings.js";

/** Added line numbers per file, from `git diff -U0` output. */
export function parseAddedLines(diff: string): Map<string, Set<number>> {
  const added = new Map<string, Set<number>>();
  let file: string | undefined;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      file = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      if (file && !added.has(file)) added.set(file, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && file) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      const set = added.get(file)!;
      for (let n = start; n < start + count; n++) set.add(n);
    }
  }
  return added;
}

export interface SourceFile {
  path: string;
  text: string;
}

const JSX_FILE = /\.(tsx|jsx)$/i;

export interface CoverageResult {
  summary: CoverageSummary;
  /** One finding per hand-built element, naming the component to use instead. */
  findings: Finding[];
}

/**
 * Count UI elements on added lines. An element is design-system when its tag is
 * a component in the map, hand-built when it is a native tag some component
 * replaces. Everything else (div, span, other components) is neither.
 * Only elements whose opening tag starts on an added line are counted, so code
 * the author did not write never counts against them.
 */
export function analyzeCoverage(input: {
  files: SourceFile[];
  added: Map<string, Set<number>>;
  components: Components;
  threshold: number;
}): CoverageResult {
  const dsNames = new Set(Object.keys(input.components.components));
  const replacement = new Map<string, string>();
  for (const [name, def] of Object.entries(input.components.components)) {
    for (const tag of def.replaces) if (!replacement.has(tag)) replacement.set(tag, name);
  }

  let designSystem = 0;
  const findings: Finding[] = [];

  for (const file of input.files) {
    if (!JSX_FILE.test(file.path)) continue;
    const addedLines = input.added.get(file.path);
    if (!addedLines || addedLines.size === 0) continue;

    const kind = /\.jsx$/i.test(file.path) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
    const source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true, kind);

    const visit = (node: ts.Node): void => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(source);
        const root = tag.split(".")[0]!;
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        if (addedLines.has(line)) {
          if (dsNames.has(root)) {
            designSystem++;
          } else if (replacement.has(tag)) {
            findings.push({
              rule: "system-coverage",
              severity: "error",
              message: `<${tag}> is hand-built; use <${replacement.get(tag)}> from the design system`,
              file: file.path,
              line,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const native = findings.length;
  const total = designSystem + native;
  const ratio = total === 0 ? undefined : designSystem / total;
  const status = ratio === undefined ? "not-applicable" : ratio >= input.threshold ? "pass" : "fail";
  // Individual offenders only block when the overall share is below the threshold.
  const reported = status === "fail" ? findings : findings.map((f) => ({ ...f, severity: "warning" as const }));
  return { summary: { status, designSystem, native, ratio, threshold: input.threshold }, findings: reported };
}
