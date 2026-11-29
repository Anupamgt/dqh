import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ConfigError } from "./settings.js";
import type { Finding, Rule } from "./findings.js";

const RULES = ["tap-target", "overflow", "text-clipped", "contrast", "axe", "system-coverage"] as const;

const overrideSchema = z
  .object({
    /** A rule must be named: there is no override-everything entry. */
    rule: z.enum(RULES),
    /** Why this is acceptable. Required, so overrides can be reviewed later. */
    reason: z.string().trim().min(10, "give a reason of at least 10 characters"),
    screen: z.string().optional(),
    viewport: z.string().optional(),
    selector: z.string().optional(),
    file: z.string().optional(),
    /** ISO date (YYYY-MM-DD). After it the override stops applying. */
    expires: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD").optional(),
    by: z.string().optional(),
  })
  .strict();

const overridesFileSchema = z.object({ overrides: z.array(overrideSchema) }).strict();

export type Override = z.infer<typeof overrideSchema>;

export async function loadOverrides(file: string): Promise<Override[]> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message})`);
  }
  const parsed = overridesFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new ConfigError(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`);
  }
  return parsed.data.overrides;
}

export interface OverrideResult {
  /** Findings that still count. */
  active: Finding[];
  /** Findings waived, each with the reason that waived it. */
  waived: { finding: Finding; reason: string; by?: string }[];
  /** Overrides past their expiry date, which no longer apply. */
  expired: Override[];
  /** Overrides that matched nothing: probably stale and worth deleting. */
  unused: Override[];
}

function matches(o: Override, f: Finding): boolean {
  if (o.rule !== (f.rule as Rule)) return false;
  if (o.screen !== undefined && o.screen !== f.screen) return false;
  if (o.viewport !== undefined && o.viewport !== f.viewport) return false;
  if (o.selector !== undefined && o.selector !== f.selector) return false;
  if (o.file !== undefined && o.file !== f.file) return false;
  return true;
}

/** `today` is YYYY-MM-DD; an override is valid through its expiry date. */
export function applyOverrides(findings: Finding[], overrides: Override[], today: string): OverrideResult {
  const live = overrides.filter((o) => !o.expires || o.expires >= today);
  const expired = overrides.filter((o) => o.expires && o.expires < today);
  const used = new Set<Override>();
  const active: Finding[] = [];
  const waived: OverrideResult["waived"] = [];

  for (const finding of findings) {
    const hit = live.find((o) => matches(o, finding));
    if (hit) {
      used.add(hit);
      waived.push({ finding, reason: hit.reason, by: hit.by });
    } else {
      active.push(finding);
    }
  }
  return { active, waived, expired, unused: live.filter((o) => !used.has(o)) };
}
