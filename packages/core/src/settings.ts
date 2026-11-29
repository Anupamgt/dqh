import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const modeSchema = z.enum(["fast", "standard", "deep"]);
export const effortSchema = z.enum(["low", "medium", "high"]);
export const viewportSchema = z.object({
  name: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export type Mode = z.infer<typeof modeSchema>;
export type Effort = z.infer<typeof effortSchema>;
export type Viewport = z.infer<typeof viewportSchema>;

/** Any subset of settings. Unknown keys are rejected so typos fail loudly. */
export const partialSettingsSchema = z
  .object({
    mode: modeSchema,
    /** How many generate/evaluate rounds a run may use. 0 = single pass, no loop. */
    maxIterations: z.number().int().min(0).max(20),
    effort: effortSchema,
    model: z.string().min(1),
    /** Hard stop for a single run, in US dollars. */
    costCapUsd: z.number().positive(),
    previewUrl: z.string().url(),
    viewports: z.array(viewportSchema).min(1),
    /** Free-form label for the CI system in use, e.g. "github-actions". Informational only. */
    ci: z.string().min(1),
    /** Installed browser to drive: "msedge", "chrome", or "chromium" for a Playwright-managed one. */
    browserChannel: z.string().min(1),
    /** Numeric GA4 property id, used by `dqh analytics`. */
    ga4PropertyId: z.string().regex(/^\d+$/, "must be the numeric property id"),
    /** Price per million tokens, for models not in the built-in table. Used to enforce costCapUsd. */
    modelPrices: z.record(z.string(), z.object({ inputPerMTokUsd: z.number().nonnegative(), outputPerMTokUsd: z.number().nonnegative() })),
  })
  .partial()
  .strict();

export type PartialSettings = z.infer<typeof partialSettingsSchema>;

export interface Settings {
  mode: Mode;
  maxIterations: number;
  effort: Effort;
  model: string;
  costCapUsd: number;
  viewports: Viewport[];
  previewUrl?: string;
  ci?: string;
  browserChannel?: string;
  ga4PropertyId?: string;
  modelPrices?: Record<string, { inputPerMTokUsd: number; outputPerMTokUsd: number }>;
}

export const DEFAULT_VIEWPORTS: Viewport[] = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
];

/**
 * Starting points per mode. The numbers are placeholders to be calibrated
 * against real runs, not measured costs.
 */
export const MODE_PRESETS: Record<Mode, Pick<Settings, "maxIterations" | "effort" | "model" | "costCapUsd">> = {
  fast: { maxIterations: 0, effort: "low", model: "claude-haiku-5-5", costCapUsd: 0.25 },
  standard: { maxIterations: 1, effort: "medium", model: "claude-haiku-5-5", costCapUsd: 1 },
  deep: { maxIterations: 3, effort: "high", model: "claude-sonnet-5-5", costCapUsd: 5 },
};

export interface SettingsLayer {
  /** Human-readable origin, shown by `dqh config`. */
  source: string;
  values: PartialSettings;
}

export type SettingKey = keyof Settings;

export interface ResolvedSettings {
  settings: Settings;
  /** Where each setting's value came from. */
  provenance: Record<SettingKey, string>;
}

/**
 * Merge layers (later wins). The mode is resolved first, its preset is applied
 * under any explicitly set values, so `--mode deep --max-iterations 2` gives
 * the deep preset with two iterations.
 */
export function resolveSettings(layers: SettingsLayer[]): ResolvedSettings {
  const explicit: Partial<Record<SettingKey, unknown>> = {};
  const explicitSource: Partial<Record<SettingKey, string>> = {};
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer.values)) {
      if (value === undefined) continue;
      explicit[key as SettingKey] = value;
      explicitSource[key as SettingKey] = layer.source;
    }
  }

  const mode: Mode = (explicit.mode as Mode | undefined) ?? "standard";
  const preset = MODE_PRESETS[mode];
  const presetSource = explicitSource.mode ? `preset:${mode}` : "default";

  const settings: Settings = {
    mode,
    ...preset,
    viewports: DEFAULT_VIEWPORTS,
    ...(explicit as PartialSettings),
  };

  const provenance = {} as Record<SettingKey, string>;
  const keys: SettingKey[] = ["mode", "maxIterations", "effort", "model", "costCapUsd", "viewports", "previewUrl", "ci", "browserChannel", "ga4PropertyId", "modelPrices"];
  for (const key of keys) {
    provenance[key] =
      explicitSource[key] ??
      (key in preset ? presetSource : key === "viewports" || key === "mode" ? "default" : "unset");
  }
  return { settings, provenance };
}

async function readJsonIfPresent(file: string): Promise<unknown | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message})`);
  }
}

export function parsePartialSettings(value: unknown, origin: string): PartialSettings {
  const result = partialSettingsSchema.safeParse(value);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError(`${origin}: ${detail}`);
  }
  return result.data;
}

/** Read DQH_* environment variables into a partial settings object. */
export function settingsFromEnv(env: Record<string, string | undefined>): PartialSettings {
  const raw: Record<string, unknown> = {};
  const num = (name: string): number | undefined => {
    const text = env[name];
    if (text === undefined || text === "") return undefined;
    const n = Number(text);
    if (Number.isNaN(n)) throw new ConfigError(`${name}: "${text}" is not a number`);
    return n;
  };
  const str = (name: string): string | undefined => (env[name] === "" ? undefined : env[name]);

  const entries: [string, unknown][] = [
    ["mode", str("DQH_MODE")],
    ["maxIterations", num("DQH_MAX_ITERATIONS")],
    ["effort", str("DQH_EFFORT")],
    ["model", str("DQH_MODEL")],
    ["costCapUsd", num("DQH_COST_CAP_USD")],
    ["previewUrl", str("DQH_PREVIEW_URL")],
    ["ci", str("DQH_CI")],
    ["browserChannel", str("DQH_BROWSER_CHANNEL")],
    ["ga4PropertyId", str("DQH_GA4_PROPERTY_ID")],
  ];
  for (const [key, value] of entries) if (value !== undefined) raw[key] = value;
  return parsePartialSettings(raw, "environment");
}

export interface LoadOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  /** Explicit command-line values. Highest priority. */
  flags?: PartialSettings;
  /** Override the home directory (used by tests). */
  home?: string;
}

/** Order, lowest to highest priority: user file, project file, environment, flags. */
export async function loadSettings(options: LoadOptions): Promise<ResolvedSettings> {
  const home = options.home ?? homedir();
  const userFile = path.join(home, ".dqh", "settings.json");
  const projectFile = path.join(options.cwd, "dqh.config.json");

  const layers: SettingsLayer[] = [];
  const user = await readJsonIfPresent(userFile);
  if (user !== undefined) layers.push({ source: `user:${userFile}`, values: parsePartialSettings(user, userFile) });
  const project = await readJsonIfPresent(projectFile);
  if (project !== undefined) layers.push({ source: `project:${projectFile}`, values: parsePartialSettings(project, projectFile) });
  layers.push({ source: "env", values: settingsFromEnv(options.env ?? process.env) });
  if (options.flags) layers.push({ source: "flags", values: parsePartialSettings(options.flags, "flags") });

  return resolveSettings(layers);
}
