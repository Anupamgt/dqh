import { describe, expect, it } from "vitest";
import { analyzeCoverage, parseAddedLines } from "./coverage.js";
import { buildReport, formatReport } from "./findings.js";

const components = {
  components: {
    Button: { import: "@/ui/button", replaces: ["button"] },
    Input: { import: "@/ui/input", replaces: ["input", "textarea"] },
  },
};

describe("parseAddedLines", () => {
  const diff = [
    "diff --git a/src/A.tsx b/src/A.tsx",
    "--- a/src/A.tsx",
    "+++ b/src/A.tsx",
    "@@ -3,0 +4,2 @@",
    "+<Button/>",
    "+<button/>",
    "@@ -10 +12 @@",
    "-old",
    "+new",
    "@@ -20,2 +21,0 @@",
    "-gone",
    "diff --git a/src/Gone.tsx b/src/Gone.tsx",
    "--- a/src/Gone.tsx",
    "+++ /dev/null",
    "@@ -1,3 +0,0 @@",
  ].join("\n");

  it("lists added line numbers per file and ignores deletions", () => {
    const added = parseAddedLines(diff);
    expect([...added.get("src/A.tsx")!]).toEqual([4, 5, 12]);
    expect(added.has("src/Gone.tsx")).toBe(false);
  });
});

describe("analyzeCoverage", () => {
  const source = [
    "export function Page() {",
    "  return (",
    "    <div>",
    "      <Button>Save</Button>", // 4 design system
    "      <button>Cancel</button>", // 5 hand-built
    "      <input />", // 6 hand-built
    "      <span>hello</span>", // 7 neither
    "      <Card.Header />", // 8 neither (not in map)
    "      <Button.Group />", // 9 design system (member of Button)
    "    </div>",
    "  );",
    "}",
  ].join("\n");

  const run = (added: number[], threshold = 0.9, path = "src/Page.tsx") =>
    analyzeCoverage({
      files: [{ path, text: source }],
      added: new Map([[path, new Set(added)]]),
      components,
      threshold,
    });

  it("counts design-system and hand-built elements on added lines only", () => {
    const { summary, findings } = run([4, 5, 6, 7, 8, 9]);
    expect(summary).toMatchObject({ designSystem: 2, native: 2, ratio: 0.5, status: "fail" });
    expect(findings.map((f) => f.line)).toEqual([5, 6]);
    expect(findings[0]!.message).toContain("<Button>");
    expect(findings[1]!.message).toContain("<Input>");
    expect(findings.every((f) => f.severity === "error")).toBe(true);
  });

  it("ignores code the author did not add", () => {
    const { summary } = run([4]);
    expect(summary).toMatchObject({ designSystem: 1, native: 0, ratio: 1, status: "pass" });
  });

  it("is not applicable when nothing relevant was added", () => {
    const { summary, findings } = run([7, 8]);
    expect(summary.status).toBe("not-applicable");
    expect(summary.ratio).toBeUndefined();
    expect(findings).toHaveLength(0);
  });

  it("reports hand-built elements as warnings while the share still passes", () => {
    const { summary, findings } = run([4, 5, 9], 0.6);
    expect(summary.status).toBe("pass");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.severity).toBe("warning");
  });

  it("skips files that are not JSX", () => {
    const { summary } = run([4, 5], 0.9, "src/page.ts");
    expect(summary.status).toBe("not-applicable");
  });
});

describe("report", () => {
  it("fails on a blocking finding even when another part was neutral", () => {
    const report = buildReport({
      findings: [{ rule: "contrast", severity: "error", message: "x" }],
      measured: [],
      neutralReason: "browser missing",
    });
    expect(report.status).toBe("fail");
  });

  it("is neutral when nothing blocking was found but the run was incomplete", () => {
    expect(buildReport({ findings: [], measured: [], neutralReason: "browser missing" }).status).toBe("neutral");
  });

  it("is a pass with only warnings", () => {
    const report = buildReport({ findings: [{ rule: "axe", severity: "warning", message: "minor" }], measured: ["a@b"] });
    expect(report.status).toBe("pass");
    expect(formatReport(report)).toContain("Warnings (1)");
  });
});
