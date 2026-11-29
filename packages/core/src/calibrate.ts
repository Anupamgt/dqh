import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { spearman } from "./analytics.js";
import { computeTotal, DEFAULT_RUBRIC, type Rating, type RubricDimension, type ScreenScore } from "./rubric.js";
import { ConfigError } from "./settings.js";

/**
 * Two questions about the model's ratings, answered with numbers instead of trust:
 * 1. Calibration: do they agree with the founder's own ratings of the same screenshots?
 * 2. Variance: if the same screenshot is rated again, does the rating change?
 * Neither can make a rating block anything. They tell the founder how far to lean on ratings.
 * The thresholds below are placeholders to tune against real sets, not established standards.
 */

export const referenceSetSchema = z
  .object({
    version: z.literal(1),
    items: z
      .array(
        z
          .object({
            id: z.string().min(1),
            screen: z.string().min(1),
            viewport: z.string().min(1),
            /** Path relative to the set file. PNG or JPEG. */
            image: z.string().min(1),
            /** The founder's 1-5 rating per dimension. Partial is fine; missing ones are not compared. */
            labels: z.record(z.string(), z.number().int().min(1).max(5)).optional(),
            note: z.string().optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict()
  .refine((s) => new Set(s.items.map((i) => i.id)).size === s.items.length, "item ids must be unique")
  .refine((s) => new Set(s.items.map((i) => `${i.screen}@${i.viewport}`)).size === s.items.length, "each screen and viewport pair may appear once");

export type ReferenceSet = z.infer<typeof referenceSetSchema>;

export interface ReferenceItem {
  id: string;
  screen: string;
  viewport: string;
  mediaType: "image/png" | "image/jpeg";
  base64: string;
  labels: Record<string, number>;
  note?: string;
}

const MEDIA: Record<string, "image/png" | "image/jpeg"> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

export async function loadReferenceSet(file: string, rubric: RubricDimension[] = DEFAULT_RUBRIC): Promise<ReferenceItem[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigError(`${file}: not found (make one with \`dqh capture-set --url <preview>\`)`);
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message})`);
  }
  const parsed = referenceSetSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  const known = new Set(rubric.map((d) => d.id));
  const items: ReferenceItem[] = [];
  for (const item of parsed.data.items) {
    for (const key of Object.keys(item.labels ?? {})) {
      if (!known.has(key)) throw new ConfigError(`${file}: item "${item.id}" labels unknown dimension "${key}" (known: ${[...known].join(", ")})`);
    }
    const mediaType = MEDIA[path.extname(item.image).toLowerCase()];
    if (!mediaType) throw new ConfigError(`${file}: item "${item.id}" image must be .png or .jpg`);
    let bytes: Buffer;
    try {
      bytes = await readFile(path.resolve(path.dirname(file), item.image));
    } catch {
      throw new ConfigError(`${file}: item "${item.id}" image not found: ${item.image}`);
    }
    items.push({ id: item.id, screen: item.screen, viewport: item.viewport, mediaType, base64: bytes.toString("base64"), labels: item.labels ?? {}, note: item.note });
  }
  return items;
}

const round = (n: number, places = 2): number => Math.round(n * 10 ** places) / 10 ** places;
const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;
/** Sample standard deviation; 0 for fewer than two values. */
const sd = (xs: number[]): number => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
};

// ------------------------------------------------------------- calibration

/** Fewer labelled items than this and a result is only a direction. */
export const MIN_ITEMS_FOR_CONFIDENCE = 10;

export interface DimensionAgreement {
  id: string;
  name: string;
  /** Items the founder labelled on this dimension and the model rated. */
  n: number;
  /** Mean absolute difference in rating points. */
  meanAbsError?: number;
  exactShare?: number;
  withinOneShare?: number;
  /** Model minus founder on average: positive means the model is more generous. */
  bias?: number;
  verdict: "close" | "off" | "no labels";
}

export interface CalibrationResult {
  model: string;
  dimensions: DimensionAgreement[];
  /** Items with at least one label and a model rating. */
  itemsCompared: number;
  /** Items not compared, with why. */
  excluded: { id: string; reason: string }[];
  /** Totals compared only for items the founder labelled on every dimension. */
  totals: { n: number; meanAbsDiff?: number; spearman?: number };
  directional: boolean;
}

export function compareToLabels(input: {
  model: string;
  rubric?: RubricDimension[];
  items: ReferenceItem[];
  /** Model ratings by item id. An item missing here was not rated. */
  rated: Map<string, ScreenScore>;
  /** Why unrated items were not rated, by id. */
  notRated?: Map<string, string>;
}): CalibrationResult {
  const rubric = input.rubric ?? DEFAULT_RUBRIC;
  const excluded: CalibrationResult["excluded"] = [];
  const compared: { item: ReferenceItem; score: ScreenScore }[] = [];
  for (const item of input.items) {
    if (Object.keys(item.labels).length === 0) {
      excluded.push({ id: item.id, reason: "no founder labels yet" });
      continue;
    }
    const score = input.rated.get(item.id);
    if (!score) {
      excluded.push({ id: item.id, reason: input.notRated?.get(item.id) ?? "not rated" });
      continue;
    }
    compared.push({ item, score });
  }

  const dimensions: DimensionAgreement[] = rubric.map((d) => {
    const diffs = compared
      .filter((c) => c.item.labels[d.id] !== undefined)
      .map((c) => c.score.ratings[d.id]!.score - c.item.labels[d.id]!);
    if (diffs.length === 0) return { id: d.id, name: d.name, n: 0, verdict: "no labels" as const };
    const meanAbsError = mean(diffs.map(Math.abs));
    const withinOneShare = diffs.filter((x) => Math.abs(x) <= 1).length / diffs.length;
    return {
      id: d.id,
      name: d.name,
      n: diffs.length,
      meanAbsError: round(meanAbsError),
      exactShare: round(diffs.filter((x) => x === 0).length / diffs.length),
      withinOneShare: round(withinOneShare),
      bias: round(mean(diffs)),
      verdict: meanAbsError <= 1 && withinOneShare >= 0.8 ? ("close" as const) : ("off" as const),
    };
  });

  const full = compared.filter((c) => rubric.every((d) => c.item.labels[d.id] !== undefined));
  const founderTotals = full.map((c) =>
    computeTotal(Object.fromEntries(rubric.map((d) => [d.id, { score: c.item.labels[d.id]!, reason: "founder" } as Rating])), rubric),
  );
  const modelTotals = full.map((c) => c.score.total);
  const totals: CalibrationResult["totals"] = { n: full.length };
  if (full.length > 0) totals.meanAbsDiff = round(mean(full.map((_, i) => Math.abs(modelTotals[i]! - founderTotals[i]!))), 1);
  // A rank correlation on a handful of items says little, so it needs at least five.
  if (full.length >= 5) {
    const rho = spearman(founderTotals, modelTotals);
    if (rho !== undefined) totals.spearman = round(rho);
  }

  return { model: input.model, dimensions, itemsCompared: compared.length, excluded, totals, directional: compared.length < MIN_ITEMS_FOR_CONFIDENCE };
}

export function formatCalibration(result: CalibrationResult): string {
  const lines: string[] = [];
  lines.push(`Calibration of ${result.model} against your ratings: ${result.itemsCompared} item${result.itemsCompared === 1 ? "" : "s"} compared`);
  if (result.directional) {
    lines.push(`Directional only: fewer than ${MIN_ITEMS_FOR_CONFIDENCE} labelled items. Add more before leaning on these numbers.`);
  }
  lines.push("");
  for (const d of result.dimensions) {
    if (d.verdict === "no labels") {
      lines.push(`- ${d.name}: no labels`);
      continue;
    }
    const bias = d.bias! === 0 ? "no lean" : d.bias! > 0 ? `model ${d.bias} points more generous` : `model ${Math.abs(d.bias!)} points harsher`;
    lines.push(
      `- ${d.name}: ${d.verdict.toUpperCase()} (n=${d.n}; average miss ${d.meanAbsError}; exact ${Math.round(d.exactShare! * 100)}%; within 1 point ${Math.round(d.withinOneShare! * 100)}%; ${bias})`,
    );
  }
  if (result.totals.n > 0) {
    const rho = result.totals.spearman !== undefined ? `; rank correlation ${result.totals.spearman}` : "; no rank correlation (needs 5 fully labelled items with some spread)";
    lines.push("", `Totals (0-100, ${result.totals.n} fully labelled item${result.totals.n === 1 ? "" : "s"}): average difference ${result.totals.meanAbsDiff}${rho}`);
  }
  if (result.excluded.length) lines.push("");
  for (const e of result.excluded) lines.push(`Not compared: ${e.id}: ${e.reason}`);
  lines.push("", "CLOSE means an average miss of at most 1 point with 80% of items within 1 point. These cut-offs are placeholders, not standards. Agreement on your own labels does not make a rating right; it makes it consistent with your taste.");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- variance

export interface DimensionVariance {
  id: string;
  name: string;
  /** Items rated in every run. */
  items: number;
  /** Average over items of the standard deviation across runs, in rating points. */
  meanSd: number;
  /** The biggest gap between a lowest and highest rating of one item across runs. */
  maxRange: number;
  /** Share of items that got exactly the same rating in every run. */
  identicalShare: number;
  verdict: "stable" | "some variation" | "noisy";
}

export interface VarianceResult {
  model: string;
  runs: number;
  itemsUsed: number;
  dimensions: DimensionVariance[];
  totals: { meanRange: number; maxRange: number };
}

/**
 * `runs[r]` is run r's scores. Only items rated in every run are used, so a screen skipped by the
 * cost cap in one run never looks like a swing.
 */
export function auditVariance(input: { model: string; rubric?: RubricDimension[]; runs: ScreenScore[][] }): VarianceResult | undefined {
  const rubric = input.rubric ?? DEFAULT_RUBRIC;
  if (input.runs.length < 2) return undefined;
  const key = (s: ScreenScore) => `${s.screen}@${s.viewport}`;
  const perRun = input.runs.map((run) => new Map(run.map((s) => [key(s), s])));
  const shared = [...perRun[0]!.keys()].filter((k) => perRun.every((m) => m.has(k)));
  if (shared.length === 0) return undefined;

  const dimensions: DimensionVariance[] = rubric.map((d) => {
    const perItem = shared.map((k) => perRun.map((m) => m.get(k)!.ratings[d.id]!.score));
    const sds = perItem.map(sd);
    const ranges = perItem.map((xs) => Math.max(...xs) - Math.min(...xs));
    const meanSd = mean(sds);
    const maxRange = Math.max(...ranges);
    return {
      id: d.id,
      name: d.name,
      items: shared.length,
      meanSd: round(meanSd),
      maxRange,
      identicalShare: round(ranges.filter((r) => r === 0).length / ranges.length),
      verdict: maxRange >= 2 || meanSd >= 0.8 ? "noisy" : meanSd < 0.5 && maxRange <= 1 ? "stable" : "some variation",
    };
  });
  const totalRanges = shared.map((k) => {
    const ts = perRun.map((m) => m.get(k)!.total);
    return Math.max(...ts) - Math.min(...ts);
  });
  return {
    model: input.model,
    runs: input.runs.length,
    itemsUsed: shared.length,
    dimensions,
    totals: { meanRange: round(mean(totalRanges), 1), maxRange: round(Math.max(...totalRanges), 1) },
  };
}

export function formatVariance(result: VarianceResult): string {
  const lines: string[] = [];
  lines.push(`Run-to-run variance of ${result.model}: ${result.itemsUsed} screenshot${result.itemsUsed === 1 ? "" : "s"} rated ${result.runs} times`, "");
  for (const d of result.dimensions) {
    lines.push(
      `- ${d.name}: ${d.verdict.toUpperCase()} (average spread ${d.meanSd} points; worst case ${d.maxRange}; identical in every run for ${Math.round(d.identicalShare * 100)}% of screenshots)`,
    );
  }
  lines.push("", `Totals (0-100): a screenshot moved ${result.totals.meanRange} points on average between its lowest and highest run, ${result.totals.maxRange} at worst.`);
  const noisy = result.dimensions.filter((d) => d.verdict === "noisy").map((d) => d.name);
  if (noisy.length) lines.push("", `Treat ${noisy.join(", ")} with care: the same screenshot got different ratings. Averaging runs or rewording the anchors may help.`);
  lines.push("", "STABLE means an average spread under 0.5 points and no screenshot moving more than 1; NOISY means a swing of 2 or more, or an average spread of 0.8 or more. These cut-offs are placeholders. Stable does not mean correct: check agreement with your own ratings using `dqh calibrate`.");
  return lines.join("\n") + "\n";
}
