import type { RatingSummary } from "./rubric.js";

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

export interface WaivedFinding {
  finding: Finding;
  reason: string;
  by?: string;
}

export interface Report {
  status: Status;
  /** Findings that count. Waived ones are listed separately. */
  findings: Finding[];
  /** Findings turned off by an override, with the recorded reason. */
  waived?: WaivedFinding[];
  /** Housekeeping, e.g. expired or unused overrides. */
  notes?: string[];
  /** Model ratings. Advisory only: they never change `status`. */
  ratings?: RatingSummary;
  /** Why there are no ratings, or why some were skipped. */
  ratingsNote?: string;
  cost?: { spentUsd: number; capUsd: number };
  coverage?: CoverageSummary;
  /** Why the result is neutral, when it is. */
  neutralReason?: string;
  /** Pages and viewports that were measured, e.g. "home@phone". */
  measured: string[];
}

export interface ReportInput {
  findings: Finding[];
  waived?: WaivedFinding[];
  notes?: string[];
  ratings?: RatingSummary;
  ratingsNote?: string;
  cost?: { spentUsd: number; capUsd: number };
  coverage?: CoverageSummary;
  neutralReason?: string;
  measured: string[];
}

/** The status comes only from measured findings. Ratings and cost are never inputs to it. */
export function buildReport(input: ReportInput): Report {
  const blocking = input.findings.some((f) => f.severity === "error");
  // A failure that was actually measured stands even if another part of the run could not complete.
  const status: Status = blocking ? "fail" : input.neutralReason ? "neutral" : "pass";
  return {
    status,
    findings: input.findings,
    waived: input.waived?.length ? input.waived : undefined,
    notes: input.notes?.length ? input.notes : undefined,
    ratings: input.ratings,
    ratingsNote: input.ratingsNote,
    cost: input.cost,
    coverage: input.coverage,
    neutralReason: input.neutralReason,
    measured: input.measured,
  };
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

  if (report.waived?.length) {
    lines.push("", `Waived by override (${report.waived.length})`);
    for (const w of report.waived) {
      const where = [w.finding.screen, w.finding.viewport].filter(Boolean).join("@");
      lines.push(`- [${w.finding.rule}]${where ? ` ${where}` : ""} ${w.finding.message}: ${w.reason}${w.by ? ` (${w.by})` : ""}`);
    }
  }

  if (report.ratings) {
    const r = report.ratings;
    lines.push("", `Ratings (advisory, never block): ${r.average}/100 across ${r.screens.length} screen view${r.screens.length === 1 ? "" : "s"}, rated by ${r.model}`);
    for (const d of r.rubric) lines.push(`- ${d.name}: ${r.perDimension[d.id]}/5`);
    for (const s of r.screens) lines.push(`- ${s.screen}@${s.viewport}: ${s.total}/100`);
    for (const s of r.skipped) lines.push(`- not rated ${s.screen}@${s.viewport}: ${s.reason}`);
  }
  if (report.ratingsNote) lines.push("", report.ratingsNote);
  if (report.cost) lines.push("", `Model cost: $${report.cost.spentUsd.toFixed(4)} of $${report.cost.capUsd.toFixed(2)} cap`);
  for (const note of report.notes ?? []) lines.push("", `Note: ${note}`);
  if (report.measured.length) lines.push("", `Measured: ${report.measured.join(", ")}`);
  return lines.join("\n") + "\n";
}
