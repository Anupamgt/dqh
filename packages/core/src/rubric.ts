import { z } from "zod";

export interface RubricDimension {
  id: string;
  name: string;
  /** What the model must judge. */
  question: string;
  /** What a 1, 3 and 5 look like, so ratings are anchored rather than vibes. */
  anchors: { 1: string; 3: string; 5: string };
  weight: number;
}

/**
 * Only judgement-heavy qualities live here. Anything code can measure (contrast,
 * tap size, overflow, component coverage) is measured, never rated.
 */
export const DEFAULT_RUBRIC: RubricDimension[] = [
  {
    id: "hierarchy",
    name: "Visual hierarchy",
    question: "Is it obvious what matters most on the screen and what to do next?",
    anchors: {
      1: "Everything has the same weight; no clear primary action.",
      3: "A primary action exists but competes with other elements.",
      5: "One clear focal point and a clear order of attention.",
    },
    weight: 1,
  },
  {
    id: "consistency",
    name: "Consistency with the design system",
    question: "Do colours, type, spacing and corner radius look like the same system the rules and tokens describe?",
    anchors: {
      1: "Clearly off-system: unrelated colours, fonts or spacing.",
      3: "Mostly on-system with some visible one-offs.",
      5: "Indistinguishable from the design system's own examples.",
    },
    weight: 1,
  },
  {
    id: "spacing",
    name: "Spacing and alignment",
    question: "Is spacing rhythmic and are elements aligned and grouped sensibly?",
    anchors: {
      1: "Cramped or scattered; misaligned elements.",
      3: "Generally tidy with a few uneven gaps.",
      5: "Consistent rhythm; grouping reads at a glance.",
    },
    weight: 1,
  },
  {
    id: "clarity",
    name: "Clarity of content",
    question: "Are labels, headings and messages short, specific and understandable to a first-time user?",
    anchors: {
      1: "Vague, jargon-heavy or misleading text.",
      3: "Understandable but wordy or generic.",
      5: "Plain, specific and helpful.",
    },
    weight: 1,
  },
  {
    id: "tone",
    name: "Fit with the intended tone",
    question: "Does the screen feel the way the design system's tone describes?",
    anchors: {
      1: "Feels opposite to the stated tone.",
      3: "Neutral; neither supports nor contradicts the tone.",
      5: "Clearly expresses the stated tone.",
    },
    weight: 1,
  },
];

const ratingSchema = z.object({
  score: z.number().int().min(1).max(5),
  reason: z.string().min(1).max(500),
});

export type Rating = z.infer<typeof ratingSchema>;

/** Validate a model's JSON: every dimension rated 1 to 5 with a reason. Extra keys such as a model-made "total" are dropped. */
export function parseRatings(value: unknown, rubric: RubricDimension[]): Record<string, Rating> {
  const root = z.object({ ratings: z.record(z.string(), z.unknown()) }).safeParse(value);
  if (!root.success) throw new Error('expected an object with a "ratings" key');
  const out: Record<string, Rating> = {};
  for (const dimension of rubric) {
    const parsed = ratingSchema.safeParse(root.data.ratings[dimension.id]);
    if (!parsed.success) {
      throw new Error(`"${dimension.id}": ${parsed.error.issues.map((i) => `${i.path.join(".") || "value"} ${i.message}`).join(", ")}`);
    }
    out[dimension.id] = parsed.data;
  }
  return out;
}

export interface ScreenScore {
  screen: string;
  viewport: string;
  ratings: Record<string, Rating>;
  /** 0 to 100, computed here from the ratings and the rubric weights. */
  total: number;
}

/** Map a 1-5 rating to 0-100, weighted. The model never supplies this number. */
export function computeTotal(ratings: Record<string, Rating>, rubric: RubricDimension[]): number {
  const weight = rubric.reduce((sum, d) => sum + d.weight, 0);
  if (weight === 0) return 0;
  const sum = rubric.reduce((acc, d) => acc + ((ratings[d.id]!.score - 1) / 4) * 100 * d.weight, 0);
  return Math.round((sum / weight) * 10) / 10;
}

export interface RatingSummary {
  model: string;
  rubric: { id: string; name: string }[];
  screens: ScreenScore[];
  /** Mean of the screen totals, 0 to 100. */
  average: number;
  /** Mean rating per dimension, 1 to 5. */
  perDimension: Record<string, number>;
  /** Screens that could not be rated, with why. Never counted as zero. */
  skipped: { screen: string; viewport: string; reason: string }[];
}

export function summarizeRatings(model: string, rubric: RubricDimension[], screens: ScreenScore[], skipped: RatingSummary["skipped"]): RatingSummary {
  const average = screens.length ? Math.round((screens.reduce((s, x) => s + x.total, 0) / screens.length) * 10) / 10 : 0;
  const perDimension: Record<string, number> = {};
  for (const d of rubric) {
    perDimension[d.id] = screens.length ? Math.round((screens.reduce((s, x) => s + x.ratings[d.id]!.score, 0) / screens.length) * 100) / 100 : 0;
  }
  return { model, rubric: rubric.map((d) => ({ id: d.id, name: d.name })), screens, average, perDimension, skipped };
}
