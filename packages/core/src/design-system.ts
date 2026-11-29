import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ConfigError } from "./settings.js";

const hexColor = z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, "expected a hex colour like #1a2b3c");
const nonNegative = z.number().min(0);

export const tokensSchema = z
  .object({
    colors: z.record(hexColor).refine((c) => Object.keys(c).length > 0, "define at least one colour"),
    spacing: z.record(nonNegative),
    radius: z.record(nonNegative).default({}),
    typography: z.object({
      fontFamilies: z.record(z.string().min(1)),
      scale: z.record(
        z.object({
          sizePx: z.number().positive(),
          lineHeight: z.number().positive(),
          weight: z.number().int().min(100).max(900).default(400),
        }),
      ),
    }),
  })
  .strict();

export const systemSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    /** Voice for UI copy, used when checking button labels and messages. */
    tone: z.string().optional(),
    /**
     * Colour pairs that must meet `thresholds.minContrast`. When omitted, the
     * conventional token names are checked (text, mutedText, primaryText, danger).
     */
    contrastPairs: z
      .array(z.object({ foreground: z.string().min(1), background: z.string().min(1) }))
      .optional(),
    thresholds: z
      .object({
        /** Share of newly added UI elements that must come from the design system. */
        systemCoverage: z.number().min(0).max(1).default(0.9),
        /** Minimum text contrast ratio (WCAG AA body text is 4.5). */
        minContrast: z.number().min(1).default(4.5),
        /** Minimum touch target size in CSS pixels. */
        minTapTargetPx: z.number().positive().default(44),
      })
      .default({}),
  })
  .strict();

export const componentsSchema = z
  .object({
    components: z.record(
      z.object({
        /** Import path or package the component comes from. */
        import: z.string().min(1),
        /** Native elements this component should replace, e.g. ["button"]. */
        replaces: z.array(z.string().min(1)).default([]),
        description: z.string().optional(),
      }),
    ),
  })
  .strict();

export const screensSchema = z
  .object({
    screens: z
      .array(
        z.object({
          /** Stable ID that analytics events must carry. */
          id: z.string().min(1),
          route: z.string().min(1),
          name: z.string().optional(),
        }),
      )
      .refine((list) => new Set(list.map((s) => s.id)).size === list.length, "screen ids must be unique"),
    /** Ordered journeys, e.g. landing -> signup -> first project. Drop-off is read along these. */
    flows: z
      .array(z.object({ id: z.string().min(1), steps: z.array(z.string().min(1)).min(2) }))
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set(value.screens.map((s) => s.id));
    for (const flow of value.flows ?? []) {
      for (const step of flow.steps) {
        if (!ids.has(step)) ctx.addIssue({ code: "custom", message: `flow "${flow.id}" uses unknown screen "${step}"`, path: ["flows"] });
      }
    }
  });

export type Tokens = z.infer<typeof tokensSchema>;
export type SystemConfig = z.infer<typeof systemSchema>;
export type Components = z.infer<typeof componentsSchema>;
export type Screens = z.infer<typeof screensSchema>;

/** The parts a model or the starter generator can produce. */
export interface DesignSystemDraft {
  system: SystemConfig;
  tokens: Tokens;
  /** Written rules and guidelines in Markdown. */
  rules: string;
}

export interface DesignSystem {
  system: SystemConfig;
  tokens: Tokens;
  components?: Components;
  /** Written rules and guidelines in Markdown. */
  rules?: string;
  screens?: Screens;
}

async function readText(file: string, required: boolean): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (required) throw new ConfigError(`${file}: required file is missing`);
      return undefined;
    }
    throw error;
  }
}

async function readValidated<T>(file: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, required: boolean): Promise<T | undefined> {
  const text = await readText(file, required);
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message})`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError(`${file}: ${detail}`);
  }
  return result.data;
}

/**
 * Load the design system from a directory:
 *   system.json (required), tokens.json (required),
 *   components.json, rules.md, screens.json (optional).
 */
export async function loadDesignSystem(dir: string): Promise<DesignSystem> {
  const system = (await readValidated(path.join(dir, "system.json"), systemSchema, true))!;
  const tokens = (await readValidated(path.join(dir, "tokens.json"), tokensSchema, true))!;
  const components = await readValidated(path.join(dir, "components.json"), componentsSchema, false);
  const screens = await readValidated(path.join(dir, "screens.json"), screensSchema, false);
  const rules = await readText(path.join(dir, "rules.md"), false);
  return { system, tokens, components, rules, screens };
}
