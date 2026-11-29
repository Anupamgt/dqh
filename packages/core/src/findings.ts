export type Rule = "tap-target" | "overflow" | "text-clipped" | "contrast" | "axe" | "system-coverage";
export type Severity = "error" | "warning";

/** One measured problem. Every finding comes from code, never from a model's opinion. */
export interface Finding {
  rule: Rule;
  /** `error` findings block. `warning` findings are reported only. */
  severity: Severity;
  message: string;
  screen?: string;
  viewport?: string;
  selector?: string;
  file?: string;
  line?: number;
  measured?: number;
  threshold?: number;
}

/**
 * pass: nothing blocking. fail: at least one blocking finding.
 * neutral: the tool could not complete, so nothing is claimed either way.
 */
export type Status = "pass" | "fail" | "neutral";

export interface CoverageSummary {
  status: "pass" | "fail" | "not-applicable";
  /** Added elements that come from the design system. */
  designSystem: number;
  /** Added native elements that a design-system component should replace. */
  native: number;
  /** designSystem / (designSystem + native), or undefined when nothing was added. */
  ratio?: number;
  threshold: number;
}

export interface Report {
  status: Status;
  findings: Finding[];
  coverage?: CoverageSummary;
  /** Why the result is neutral, when it is. */
  neutralReason?: string;
  /** Pages and viewports that were measured, e.g. "home@phone". */
  measured: string[];
}

export function buildReport(input: { findings: Finding[]; coverage?: CoverageSummary; neutralReason?: string; measured: string[] }): Report {
  const blocking = input.findings.some((f) => f.severity === "error");
  // A failure that was actually measured stands even if another part of the run could not complete.
  const status: Status = blocking ? "fail" : input.neutralReason ? "neutral" : "pass";
  return { status, findings: input.findings, coverage: input.coverage, neutralReason: input.neutralReason, measured: input.measured };
}

/** Markdown for a PR comment or terminal. Errors first, repeated selectors folded together. */
export function formatReport(report: Report): string {
  const lines: string[] = [];
  const verdict = { pass: "Pass", fail: "Fail", neutral: "Neutral (check could not complete)" }[report.status];
  lines.push(`**Design check: ${verdict}**`);
  if (report.neutralReason) lines.push("", report.neutralReason);

  if (report.coverage) {
    const c = report.coverage;
    const pct = c.ratio === undefined ? "n/a" : `${Math.round(c.ratio * 100)}%`;
    lines.push("", `Design-system coverage: ${pct} of ${c.designSystem + c.native} added elements (needs ${Math.round(c.threshold * 100)}%), ${c.status}.`);
  }

  const errors = report.findings.filter((f) => f.severity === "error");
  const warnings = report.findings.filter((f) => f.severity === "warning");
  const render = (title: string, list: Finding[]): void => {
    if (list.length === 0) return;
    lines.push("", `${title} (${list.length})`);
    for (const f of list) {
      const where = [f.screen, f.viewport].filter(Boolean).join("@");
      const at = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.selector;
      lines.push(`- [${f.rule}]${where ? ` ${where}` : ""} ${f.message}${at ? ` (${at})` : ""}`);
    }
  };
  render("Blocking", errors);
  render("Warnings", warnings);
  if (report.measured.length) lines.push("", `Measured: ${report.measured.join(", ")}`);
  return lines.join("\n") + "\n";
}
