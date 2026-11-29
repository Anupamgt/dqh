import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { formatReport, type Finding, type Report } from "./findings.js";
import { ConfigError } from "./settings.js";

/**
 * The self-check loop. A coding agent (or a person) changes the code, `dqh loop`
 * measures it again, and the loop ends when one of these happens.
 * Only measured, blocking findings drive it. Ratings never do.
 */
export type LoopStop = "passed" | "iteration-cap" | "no-progress" | "oscillating" | "agent-failed";

export const LOOP_STOP_TEXT: Record<LoopStop, string> = {
  passed: "all blocking checks pass",
  "iteration-cap": "the fix attempts allowed by maxIterations are used up",
  "no-progress": "the last change did not fix or change any blocking finding",
  oscillating: "the findings are the same as two rounds ago, so fixes are undoing each other",
  "agent-failed": "the fix command failed",
};

const stateSchema = z
  .object({
    version: z.literal(1),
    /** Fixed when the loop starts, so flags passed later cannot raise them. */
    maxIterations: z.number().int().min(1).max(20),
    costCapUsd: z.number().positive(),
    spentUsd: z.number().min(0),
    rounds: z.array(z.object({ round: z.number().int().min(0), keys: z.array(z.string()) }).strict()),
    /** Fingerprints of the files that define what counts as passing, taken at the start. */
    guard: z.record(z.string(), z.string()),
    finished: z
      .object({ reason: z.enum(["passed", "iteration-cap", "no-progress", "oscillating", "agent-failed"]), round: z.number().int().min(0) })
      .strict()
      .optional(),
  })
  .strict();

export type LoopState = z.infer<typeof stateSchema>;

export function newLoopState(input: { maxIterations: number; costCapUsd: number; guard: Record<string, string> }): LoopState {
  return { version: 1, maxIterations: input.maxIterations, costCapUsd: input.costCapUsd, spentUsd: 0, rounds: [], guard: input.guard };
}

export async function loadLoopState(file: string): Promise<LoopState | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message}); delete it or use --restart`);
  }
  const parsed = stateSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(`${file}: not a loop state file (${parsed.error.issues[0]?.message ?? "invalid"}); delete it or use --restart`);
  }
  return parsed.data;
}

export async function saveLoopState(file: string, state: LoopState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state, null, 2) + "\n", "utf8");
}

/** Short hash of a file, or of the files directly inside a directory. A missing path hashes as "absent". */
export async function fingerprint(targets: Record<string, string>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [label, target] of Object.entries(targets)) {
    let info;
    try {
      info = await stat(target);
    } catch {
      out[label] = "absent";
      continue;
    }
    const hash = createHash("sha256");
    if (info.isDirectory()) {
      // preview.html is generated from the other files, so it is not part of the standard.
      const names = (await readdir(target)).filter((n) => n !== "preview.html").sort();
      for (const name of names) {
        const file = path.join(target, name);
        if (!(await stat(file)).isFile()) continue;
        hash.update(name + "\0");
        hash.update(await readFile(file));
        hash.update("\0");
      }
    } else {
      hash.update(await readFile(target));
    }
    out[label] = hash.digest("hex").slice(0, 16);
  }
  return out;
}

/**
 * Identity of a blocking finding across rounds. Line numbers and measured values are left out so a
 * finding that moved or changed size is still the same finding. Repeats get a counter, so the
 * number of findings is kept.
 */
export function findingKeys(findings: Finding[]): string[] {
  const seen = new Map<string, number>();
  const keys: string[] = [];
  for (const f of findings) {
    if (f.severity !== "error") continue;
    const where = f.selector ?? f.file ?? "";
    const base = [f.rule, f.screen ?? "", f.viewport ?? "", where, where ? "" : f.message].join("|");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    keys.push(n === 1 ? base : `${base}#${n}`);
  }
  return keys.sort();
}

export interface LoopDecision {
  /**
   * done: passed. continue: fix and check again. stop: still failing, the loop ended.
   * retry: the check could not complete, nothing was claimed and no fix attempt was used.
   */
  action: "done" | "continue" | "stop" | "retry";
  reason?: LoopStop;
  /** This round's index, 0 being the check before any fix. */
  round: number;
  fixAttemptsUsed: number;
  maxIterations: number;
  blocking: number;
  /** Blocking findings from the previous round that are gone, and ones that are new. */
  fixed: number;
  introduced: number;
  /** Which of the files that define the standard changed since the loop started. */
  guardChanged: string[];
}

const sameSet = (a: string[], b: string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i]);

/** Record one check and decide what happens next. Pure: the caller saves the returned state. */
export function advance(state: LoopState, report: Report, guardNow: Record<string, string>): { state: LoopState; decision: LoopDecision } {
  const guardChanged = Object.keys({ ...state.guard, ...guardNow }).filter((k) => state.guard[k] !== guardNow[k]);
  const keys = findingKeys(report.findings);
  const round = state.rounds.length;
  const prev = state.rounds[round - 1];
  const prev2 = state.rounds[round - 2];
  const base = {
    round,
    fixAttemptsUsed: Math.max(0, round),
    maxIterations: state.maxIterations,
    blocking: keys.length,
    fixed: prev ? prev.keys.filter((k) => !keys.includes(k)).length : 0,
    introduced: prev ? keys.filter((k) => !prev.keys.includes(k)).length : 0,
    guardChanged,
  };

  if (report.status === "neutral") {
    return { state, decision: { ...base, fixAttemptsUsed: Math.max(0, round - 1), action: "retry" } };
  }

  const next: LoopState = { ...state, rounds: [...state.rounds, { round, keys }] };
  const finish = (action: "done" | "stop", reason: LoopStop) => {
    next.finished = { reason, round };
    return { state: next, decision: { ...base, action, reason } };
  };

  if (report.status === "pass") return finish("done", "passed");
  if (prev && sameSet(keys, prev.keys)) return finish("stop", "no-progress");
  if (prev2 && sameSet(keys, prev2.keys)) return finish("stop", "oscillating");
  if (base.fixAttemptsUsed >= state.maxIterations) return finish("stop", "iteration-cap");
  return { state: next, decision: { ...base, action: "continue" } };
}

const HINTS: Record<Finding["rule"], string> = {
  "tap-target": "make the touch target larger (padding, min-height, min-width) without shrinking its label",
  overflow: "content is wider than the screen: allow wrapping, set max-width, or fix the fixed widths",
  "text-clipped": "text is cut off: let it wrap or give its container room",
  contrast: "use a colour pair from the design-system tokens that reaches the contrast threshold",
  axe: "fix the accessibility issue named in the message",
  "system-coverage": "use the design-system component named in the message instead of the native element",
};

function listBlocking(report: Report): string[] {
  const lines: string[] = [];
  report.findings
    .filter((f) => f.severity === "error")
    .forEach((f, i) => {
      const where = [f.screen, f.viewport].filter(Boolean).join("@");
      const at = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.selector;
      lines.push(`${i + 1}. [${f.rule}]${where ? ` ${where}` : ""} ${f.message}${at ? ` (${at})` : ""}`);
      lines.push(`   how: ${HINTS[f.rule]}`);
    });
  return lines;
}

/**
 * What the loop prints for the agent or person after each check. While the loop goes on it is a short
 * fix list. When it ends it is the full report, so ratings and cost are not lost.
 */
export function formatLoopBrief(report: Report, state: LoopState, decision: LoopDecision, opts: { driven?: boolean } = {}): string {
  const lines: string[] = [];
  const spend = `model spend $${state.spentUsd.toFixed(4)} of $${state.costCapUsd.toFixed(2)}`;
  lines.push(`dqh loop: check ${decision.round + 1}, fix attempts used ${decision.fixAttemptsUsed} of ${decision.maxIterations}, ${spend}`);

  const trend = decision.round > 0 && decision.action !== "retry" ? ` (${decision.fixed} fixed, ${decision.introduced} new since the last check)` : "";
  if (decision.action === "retry") {
    lines.push(
      "Result: COULD NOT CHECK",
      report.neutralReason ?? "The check did not complete.",
      "Nothing is claimed either way and no fix attempt was used. Fix the cause (is the preview running at the URL?), then run `dqh loop` again.",
    );
  } else if (decision.action === "continue") {
    lines.push(`Result: FAIL, ${decision.blocking} blocking finding${decision.blocking === 1 ? "" : "s"}${trend}`, "");
    lines.push(...listBlocking(report), "");
    lines.push(
      opts.driven
        ? "Fix these in the page's code or styles. dqh checks again when you finish; do not run it yourself."
        : "Fix these in the page's code or styles, then run `dqh loop` again with the same flags.",
      "Do not edit dqh.overrides.json or the design-system folder to make a finding go away; changes to either are reported.",
    );
  } else {
    const head =
      decision.action === "done"
        ? "Result: PASS, all blocking checks pass"
        : `Result: STOPPED, ${LOOP_STOP_TEXT[decision.reason!]}. ${decision.blocking} blocking finding${decision.blocking === 1 ? "" : "s"} remain${decision.blocking === 1 ? "s" : ""}${trend}. A person needs to look at this.`;
    lines.push(head, "", formatReport(report).trimEnd());
  }

  if (decision.guardChanged.length) {
    lines.push(
      "",
      `REVIEW: ${decision.guardChanged.join(" and ")} changed since the loop started. ` +
        (decision.action === "done" ? "The pass may come from changed rules or waivers rather than from fixes." : "Findings may be hidden rather than fixed."),
    );
  }
  return lines.join("\n") + "\n";
}
