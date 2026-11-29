import { z } from "zod";
import type { Report } from "./findings.js";

/** What the harness needs to know about one screen, from any analytics source. */
export interface ScreenStats {
  screen: string;
  views: number;
  /** Distinct users who saw the screen in the period. */
  users: number;
  sessions?: number;
  /** Total engaged seconds across those users. */
  engagementSeconds?: number;
}

export class AnalyticsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalyticsError";
  }
}

// ---------------------------------------------------------------- statistics

/** 95% Wilson score interval for a proportion. Sensible for small samples, unlike the normal approximation. */
export function wilson(successes: number, n: number, z = 1.96): { low: number; high: number } {
  if (n <= 0) return { low: 0, high: 1 };
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

function ranks(values: number[]): number[] {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const out = new Array<number>(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]!.v === order[i]!.v) j++;
    const rank = (i + j) / 2 + 1; // ties share the average rank
    for (let k = i; k <= j; k++) out[order[k]!.i] = rank;
    i = j + 1;
  }
  return out;
}

/** Spearman rank correlation, or undefined when one side has no variation. */
export function spearman(xs: number[], ys: number[]): number | undefined {
  if (xs.length !== ys.length || xs.length < 2) return undefined;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < rx.length; i++) {
    num += (rx[i]! - mx) * (ry[i]! - my);
    dx += (rx[i]! - mx) ** 2;
    dy += (ry[i]! - my) ** 2;
  }
  if (dx === 0 || dy === 0) return undefined;
  return num / Math.sqrt(dx * dy);
}

// ------------------------------------------------------------- reading files

const num = z.coerce.number().finite().nonnegative();
const rowSchema = z.object({
  screen: z.string().min(1),
  views: num.default(0),
  users: num,
  sessions: num.optional(),
  engagementSeconds: num.optional(),
});

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") (out.push(cur), (cur = ""));
    else cur += c;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

const ALIASES: Record<string, string> = {
  screen: "screen",
  screenid: "screen",
  id: "screen",
  views: "views",
  screenpageviews: "views",
  users: "users",
  activeusers: "users",
  sessions: "sessions",
  engagementseconds: "engagementSeconds",
  userengagementduration: "engagementSeconds",
};

/** Read per-screen stats from a JSON array, `{ "screens": [...] }`, or CSV with a header row. */
export function parseStatsFile(text: string, filename: string): ScreenStats[] {
  let rows: Record<string, unknown>[];
  if (filename.toLowerCase().endsWith(".csv")) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) throw new AnalyticsError(`${filename}: needs a header row and at least one data row`);
    const header = splitCsvLine(lines[0]!).map((h) => ALIASES[h.toLowerCase().replace(/[\s_-]/g, "")] ?? h);
    rows = lines.slice(1).map((line) => Object.fromEntries(splitCsvLine(line).map((v, i) => [header[i] ?? `col${i}`, v])));
  } else {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new AnalyticsError(`${filename}: invalid JSON (${(error as Error).message})`);
    }
    const list = Array.isArray(json) ? json : (json as { screens?: unknown })?.screens;
    if (!Array.isArray(list)) throw new AnalyticsError(`${filename}: expected an array or an object with a "screens" array`);
    rows = list.map((r) =>
      Object.fromEntries(Object.entries((r ?? {}) as Record<string, unknown>).map(([k, v]) => [ALIASES[k.toLowerCase().replace(/[\s_-]/g, "")] ?? k, v])),
    );
  }

  const merged = new Map<string, ScreenStats>();
  rows.forEach((row, i) => {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) {
      throw new AnalyticsError(`${filename}: row ${i + 1}: ${parsed.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join(", ")}`);
    }
    const r = parsed.data;
    const prior = merged.get(r.screen);
    // Duplicate ids can come from path variants. Users are added, which can over-count people who saw both.
    merged.set(r.screen, {
      screen: r.screen,
      views: (prior?.views ?? 0) + r.views,
      users: (prior?.users ?? 0) + r.users,
      sessions: r.sessions === undefined && prior?.sessions === undefined ? undefined : (prior?.sessions ?? 0) + (r.sessions ?? 0),
      engagementSeconds:
        r.engagementSeconds === undefined && prior?.engagementSeconds === undefined ? undefined : (prior?.engagementSeconds ?? 0) + (r.engagementSeconds ?? 0),
    });
  });
  return [...merged.values()];
}

/** Turn a route like "/product/:id" into a matcher. Query strings and trailing slashes are ignored. */
export function routeMatcher(route: string): (path: string) => boolean {
  const norm = (p: string) => (p.split(/[?#]/)[0]!.replace(/\/+$/, "") || "/");
  const pattern = norm(route)
    .split("/")
    .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  const re = new RegExp(`^${pattern}$`);
  return (path) => re.test(norm(path));
}

// ------------------------------------------------------------------- flows

export interface FlowStepReport {
  screen: string;
  users: number;
  /** Absent for the first step or when a step has no data. */
  fromPrevious?: {
    previousUsers: number;
    lost: number;
    /** Share of the previous step's users who reached this step. */
    continueRate: number;
    low: number;
    high: number;
    /** Fewer previous-step users than the minimum sample: read as a direction, not a number. */
    directional: boolean;
    /** More users reached this step than the last, so entry is not purely sequential (deep links, other flows). */
    inconsistent: boolean;
  };
}

export interface FlowReport {
  id: string;
  steps: FlowStepReport[];
}

/**
 * Step-to-step continuation from distinct users per screen. This is an approximation:
 * it counts people who reached each screen, not people who went in order. A sequential
 * funnel needs event-level data (GA4 runFunnelReport is still alpha).
 */
export function computeFlow(id: string, screens: string[], stats: Map<string, ScreenStats>, minSample: number): FlowReport {
  const steps: FlowStepReport[] = [];
  screens.forEach((screen, i) => {
    const users = stats.get(screen)?.users ?? 0;
    const step: FlowStepReport = { screen, users };
    if (i > 0) {
      const previousUsers = stats.get(screens[i - 1]!)?.users ?? 0;
      if (previousUsers > 0) {
        const inconsistent = users > previousUsers;
        const reached = Math.min(users, previousUsers);
        const ci = wilson(reached, previousUsers);
        step.fromPrevious = {
          previousUsers,
          lost: Math.max(0, previousUsers - users),
          continueRate: reached / previousUsers,
          low: ci.low,
          high: ci.high,
          directional: previousUsers < minSample,
          inconsistent,
        };
      }
    }
    steps.push(step);
  });
  return { id, steps };
}

// ------------------------------------------------------- design-score input

const designReportSchema = z.object({
  ratings: z.object({ screens: z.array(z.object({ screen: z.string(), viewport: z.string(), total: z.number() })) }).optional(),
  findings: z.array(z.object({ screen: z.string().optional(), severity: z.string() })).optional(),
});

export interface DesignInfo {
  /** Mean rating total (0-100) over the viewports that were rated. */
  score?: number;
  blocking: number;
}

/** Pull per-screen design scores and blocking-finding counts out of a `dqh review --out` report. */
export function designInfoFromReport(report: unknown): Map<string, DesignInfo> {
  const parsed = designReportSchema.safeParse(report as Report);
  if (!parsed.success) throw new AnalyticsError("the design report is not a dqh report (expected the JSON written by `dqh review --out`)");
  const out = new Map<string, DesignInfo>();
  const get = (screen: string): DesignInfo => {
    let info = out.get(screen);
    if (!info) out.set(screen, (info = { blocking: 0 }));
    return info;
  };
  const totals = new Map<string, number[]>();
  for (const s of parsed.data.ratings?.screens ?? []) totals.set(s.screen, [...(totals.get(s.screen) ?? []), s.total]);
  for (const [screen, list] of totals) get(screen).score = Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10;
  for (const f of parsed.data.findings ?? []) if (f.screen && f.severity === "error") get(f.screen).blocking++;
  return out;
}

// ----------------------------------------------------------------- priority

export interface ManifestScreen {
  id: string;
  route: string;
  name?: string;
}

export interface ScreenInsight {
  screen: string;
  name?: string;
  views: number;
  users: number;
  engagementSecondsPerUser?: number;
  designScore?: number;
  blockingFindings?: number;
  /** Users who reached the previous step of a flow but not this one (largest over flows). */
  lostUsers?: number;
  continueRate?: number;
  directional: boolean;
  /** True when the screen had no analytics rows at all. */
  noData: boolean;
}

export interface PriorityReport {
  days?: number;
  minSample: number;
  rows: ScreenInsight[];
  flows: FlowReport[];
  /** Ids seen in analytics that are not in the manifest. */
  unknownIds: { id: string; views: number }[];
  correlation: { n: number; rho?: number; note: string };
}

const MIN_SCREENS_FOR_CORRELATION = 8;

export interface PriorityInput {
  screens: ManifestScreen[];
  flows?: { id: string; steps: string[] }[];
  stats: ScreenStats[];
  design?: Map<string, DesignInfo>;
  minSample: number;
  days?: number;
}

export function buildPriorityReport(input: PriorityInput): PriorityReport {
  const byScreen = new Map(input.stats.map((s) => [s.screen, s]));
  const manifestIds = new Set(input.screens.map((s) => s.id));
  const flows = (input.flows ?? []).map((f) => computeFlow(f.id, f.steps, byScreen, input.minSample));

  const rows: ScreenInsight[] = input.screens.map((screen) => {
    const stats = byScreen.get(screen.id);
    const design = input.design?.get(screen.id);
    let lost: number | undefined;
    let rate: number | undefined;
    let sample = stats?.users ?? 0;
    for (const flow of flows) {
      const step = flow.steps.find((s) => s.screen === screen.id)?.fromPrevious;
      if (step && (lost === undefined || step.lost > lost)) {
        lost = step.lost;
        rate = step.continueRate;
        sample = step.previousUsers;
      }
    }
    return {
      screen: screen.id,
      name: screen.name,
      views: stats?.views ?? 0,
      users: stats?.users ?? 0,
      engagementSecondsPerUser: stats?.engagementSeconds !== undefined && stats.users > 0 ? Math.round((stats.engagementSeconds / stats.users) * 10) / 10 : undefined,
      designScore: design?.score,
      blockingFindings: design ? design.blocking : undefined,
      lostUsers: lost,
      continueRate: rate,
      directional: sample < input.minSample,
      noData: stats === undefined,
    };
  });

  // Most users lost first; screens outside any flow follow, ordered by traffic.
  rows.sort((a, b) => (b.lostUsers ?? -1) - (a.lostUsers ?? -1) || b.views - a.views);

  const pairs = rows.filter((r) => r.designScore !== undefined && r.continueRate !== undefined);
  const correlation: PriorityReport["correlation"] =
    pairs.length < MIN_SCREENS_FOR_CORRELATION
      ? { n: pairs.length, note: `Only ${pairs.length} screen${pairs.length === 1 ? "" : "s"} have both a design score and a drop-off rate. At least ${MIN_SCREENS_FOR_CORRELATION} are needed before comparing, so no link between design score and drop-off is claimed.` }
      : (() => {
          const rho = spearman(pairs.map((p) => p.designScore!), pairs.map((p) => p.continueRate!));
          return {
            n: pairs.length,
            rho: rho === undefined ? undefined : Math.round(rho * 100) / 100,
            note: "Rank correlation between design score and the share of users who continue (positive means better-scoring screens keep more users). Screens differ in many ways besides design, so this is a hint to investigate, not proof.",
          };
        })();

  const unknownIds = input.stats
    .filter((s) => !manifestIds.has(s.screen))
    .map((s) => ({ id: s.screen, views: s.views }))
    .sort((a, b) => b.views - a.views);

  return { days: input.days, minSample: input.minSample, rows, flows, unknownIds, correlation };
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

export function formatPriorityReport(report: PriorityReport): string {
  const lines: string[] = [];
  lines.push(`**Screen priorities**${report.days ? ` (last ${report.days} days)` : ""}`);
  lines.push("", `Rates with fewer than ${report.minSample} users at the previous step are marked directional.`);

  for (const flow of report.flows) {
    lines.push("", `Flow "${flow.id}"`);
    for (const step of flow.steps) {
      const f = step.fromPrevious;
      if (!f) {
        lines.push(`- ${step.screen}: ${step.users} users`);
        continue;
      }
      const flags = [f.directional ? "directional" : "", f.inconsistent ? "more users than the step before, so not strictly sequential" : ""].filter(Boolean).join("; ");
      lines.push(`- ${step.screen}: ${step.users} users, ${pct(f.continueRate)} continued (95% range ${pct(f.low)}-${pct(f.high)}), ${f.lost} lost${flags ? ` [${flags}]` : ""}`);
    }
  }

  lines.push("", "Ranked by users lost, then traffic");
  report.rows.forEach((r, i) => {
    const parts = [
      r.noData ? "no analytics data" : `${r.users} users, ${r.views} views`,
      r.engagementSecondsPerUser !== undefined ? `${r.engagementSecondsPerUser}s engaged per user` : "",
      r.lostUsers !== undefined ? `${r.lostUsers} users lost (${pct(r.continueRate ?? 0)} continue)` : "no drop-off rate (first step of a flow, or in none)",
      r.designScore !== undefined ? `design ${r.designScore}/100` : "not rated",
      r.blockingFindings ? `${r.blockingFindings} blocking finding${r.blockingFindings === 1 ? "" : "s"}` : "",
      r.directional && !r.noData ? "directional" : "",
    ].filter(Boolean);
    lines.push(`${i + 1}. ${r.screen}: ${parts.join(", ")}`);
  });

  if (report.unknownIds.length) {
    lines.push("", `Screen ids in analytics that are not in screens.json (${report.unknownIds.length}): ${report.unknownIds.slice(0, 10).map((u) => `${u.id} (${u.views})`).join(", ")}`);
  }
  lines.push("", `Design score vs drop-off: ${report.correlation.note}${report.correlation.rho !== undefined ? ` rho = ${report.correlation.rho} over ${report.correlation.n} screens.` : ""}`);
  return lines.join("\n") + "\n";
}
