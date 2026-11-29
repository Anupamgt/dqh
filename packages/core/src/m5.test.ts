import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  advance,
  buildReport,
  ConfigError,
  findingKeys,
  fingerprint,
  formatLoopBrief,
  loadLoopState,
  newLoopState,
  saveLoopState,
  type Finding,
  type LoopState,
  type Report,
} from "./index.js";

const err = (selector: string, extra: Partial<Finding> = {}): Finding => ({
  rule: "tap-target",
  severity: "error",
  message: "too small",
  screen: "home",
  viewport: "phone",
  selector,
  ...extra,
});

const report = (findings: Finding[], neutralReason?: string): Report => buildReport({ findings, measured: ["home@phone"], neutralReason });
const fresh = (maxIterations = 3): LoopState => newLoopState({ maxIterations, costCapUsd: 1, guard: { overrides: "aaa", "design-system": "bbb" } });
const guard = { overrides: "aaa", "design-system": "bbb" };

/** Feed a list of reports through the loop and return every decision. */
function drive(maxIterations: number, reports: Report[]) {
  let state = fresh(maxIterations);
  const decisions = [];
  for (const r of reports) {
    const out = advance(state, r, guard);
    state = out.state;
    decisions.push(out.decision);
    if (out.decision.action !== "continue") break;
  }
  return { state, decisions };
}

describe("findingKeys", () => {
  it("ignores warnings, measured values and line numbers", () => {
    const a = findingKeys([err("#a", { measured: 30 }), { ...err("#w"), severity: "warning" }]);
    const b = findingKeys([err("#a", { measured: 40 })]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(1);
    const c1 = findingKeys([{ rule: "system-coverage", severity: "error", message: "use Button", file: "src/A.tsx", line: 4 }]);
    const c2 = findingKeys([{ rule: "system-coverage", severity: "error", message: "use Button", file: "src/A.tsx", line: 9 }]);
    expect(c1).toEqual(c2);
  });

  it("keeps the count when the same thing is flagged more than once", () => {
    expect(findingKeys([err("#a"), err("#a"), err("#a")])).toHaveLength(3);
  });
});

describe("advance", () => {
  it("is done at once when the first check passes, with no fix attempt used", () => {
    const { decisions, state } = drive(2, [report([])]);
    expect(decisions[0]).toMatchObject({ action: "done", reason: "passed", fixAttemptsUsed: 0 });
    expect(state.finished).toEqual({ reason: "passed", round: 0 });
  });

  it("continues while findings shrink, then passes", () => {
    const { decisions } = drive(3, [report([err("#a"), err("#b")]), report([err("#a")]), report([])]);
    expect(decisions.map((d) => d.action)).toEqual(["continue", "continue", "done"]);
    expect(decisions[1]).toMatchObject({ fixed: 1, introduced: 0, blocking: 1, fixAttemptsUsed: 1 });
  });

  it("stops at the iteration cap when findings keep changing", () => {
    const { decisions } = drive(1, [report([err("#a")]), report([err("#b")])]);
    expect(decisions[0]!.action).toBe("continue");
    expect(decisions[1]).toMatchObject({ action: "stop", reason: "iteration-cap", fixAttemptsUsed: 1, introduced: 1, fixed: 1 });
  });

  it("stops when a fix attempt changed nothing", () => {
    const { decisions } = drive(5, [report([err("#a")]), report([err("#a", { measured: 31 })])]);
    expect(decisions[1]).toMatchObject({ action: "stop", reason: "no-progress" });
  });

  it("stops when fixes undo each other", () => {
    const { decisions } = drive(9, [report([err("#a")]), report([err("#b")]), report([err("#a")])]);
    expect(decisions[2]).toMatchObject({ action: "stop", reason: "oscillating" });
  });

  it("does not count a check that could not complete, and does not end the loop", () => {
    let state = fresh(1);
    state = advance(state, report([err("#a")]), guard).state;
    const neutral = advance(state, report([], "Could not load the page"), guard);
    expect(neutral.decision.action).toBe("retry");
    expect(neutral.state).toBe(state);
    expect(neutral.state.rounds).toHaveLength(1);
    const after = advance(neutral.state, report([]), guard);
    expect(after.decision.action).toBe("done");
  });

  it("treats a failure that was measured as a failure even if part of the run could not complete", () => {
    const { decisions } = drive(2, [report([err("#a")], "page 2 could not load")]);
    expect(decisions[0]!.action).toBe("continue");
  });

  it("reports changes to the files that define passing", () => {
    const state = fresh(2);
    const out = advance(state, report([]), { overrides: "zzz", "design-system": "bbb" });
    expect(out.decision.guardChanged).toEqual(["overrides"]);
    const brief = formatLoopBrief(report([]), out.state, out.decision);
    expect(brief).toContain("REVIEW: overrides changed");
    expect(brief).toContain("changed rules or waivers");
  });
});

describe("formatLoopBrief", () => {
  it("lists what to fix with a hint and tells the agent not to edit the standard", () => {
    const r = report([err("button.save", { message: "button is 32px, needs 44px" })]);
    const out = advance(fresh(2), r, guard);
    const text = formatLoopBrief(r, out.state, out.decision);
    expect(text).toContain("fix attempts used 0 of 2");
    expect(text).toContain("1. [tap-target] home@phone button is 32px, needs 44px (button.save)");
    expect(text).toContain("how: make the touch target larger");
    expect(text).toContain("then run `dqh loop` again");
    expect(text).toContain("Do not edit dqh.overrides.json");
    expect(formatLoopBrief(r, out.state, out.decision, { driven: true })).toContain("do not run it yourself");
  });

  it("prints the whole report when the loop ends, and says a person must look", () => {
    const { decisions, state } = drive(1, [report([err("#a")]), report([err("#b")])]);
    const text = formatLoopBrief(report([err("#b")]), state, decisions[1]!);
    expect(text).toContain("STOPPED");
    expect(text).toContain("the fix attempts allowed by maxIterations are used up");
    expect(text).toContain("A person needs to look at this");
    expect(text).toContain("**Design check: Fail**");
  });

  it("explains a check that could not complete", () => {
    const r = report([], "Could not load http://x");
    const out = advance(fresh(2), r, guard);
    const text = formatLoopBrief(r, out.state, out.decision);
    expect(text).toContain("COULD NOT CHECK");
    expect(text).toContain("no fix attempt was used");
  });
});

describe("loop state and fingerprints", () => {
  it("round-trips through a file and is absent when missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-loop-"));
    const file = path.join(dir, ".dqh", "loop.json");
    expect(await loadLoopState(file)).toBeUndefined();
    const state = advance(fresh(2), report([err("#a")]), guard).state;
    await saveLoopState(file, state);
    expect(await loadLoopState(file)).toEqual(state);
  });

  it("refuses a file that is not loop state", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-loop-"));
    const file = path.join(dir, "loop.json");
    await writeFile(file, JSON.stringify({ hello: 1 }));
    await expect(loadLoopState(file)).rejects.toBeInstanceOf(ConfigError);
    await writeFile(file, "{nope");
    await expect(loadLoopState(file)).rejects.toThrow(/invalid JSON/);
  });

  it("changes when a file or a folder of files changes, and ignores the generated preview", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-fp-"));
    const ds = path.join(dir, "design-system");
    await mkdir(ds);
    await writeFile(path.join(ds, "tokens.json"), "{}");
    const overrides = path.join(dir, "dqh.overrides.json");
    const targets = { overrides, "design-system": ds };

    const a = await fingerprint(targets);
    expect(a["overrides"]).toBe("absent");

    await writeFile(path.join(ds, "preview.html"), "<html>");
    expect(await fingerprint(targets)).toEqual(a);

    await writeFile(path.join(ds, "tokens.json"), '{"x":1}');
    const b = await fingerprint(targets);
    expect(b["design-system"]).not.toBe(a["design-system"]);

    await writeFile(overrides, "[]");
    expect((await fingerprint(targets))["overrides"]).not.toBe("absent");
  });
});
