import { contrastRatio } from "./color.js";
import type { SystemConfig, Tokens } from "./design-system.js";

export interface ContrastResult {
  foreground: string;
  background: string;
  ratio: number;
  required: number;
  ok: boolean;
}

export interface ContrastReport {
  results: ContrastResult[];
  /** Problems that are not a failed ratio, such as a pair naming a missing token. */
  problems: string[];
  ok: boolean;
}

const CONVENTIONAL_PAIRS: { foreground: string; background: string }[] = [
  { foreground: "text", background: "background" },
  { foreground: "text", background: "surface" },
  { foreground: "mutedText", background: "background" },
  { foreground: "mutedText", background: "surface" },
  { foreground: "primaryText", background: "primary" },
  { foreground: "danger", background: "background" },
];

/**
 * Check colour pairs against `thresholds.minContrast`. Without `contrastPairs`,
 * conventional pairs are checked and any whose tokens are absent are skipped.
 */
export function checkContrast(input: { system: SystemConfig; tokens: Tokens }): ContrastReport {
  const { system, tokens } = input;
  const required = system.thresholds.minContrast;
  const explicit = system.contrastPairs !== undefined;
  const pairs = system.contrastPairs ?? CONVENTIONAL_PAIRS;

  const results: ContrastResult[] = [];
  const problems: string[] = [];
  for (const { foreground, background } of pairs) {
    const fg = tokens.colors[foreground];
    const bg = tokens.colors[background];
    if (fg === undefined || bg === undefined) {
      if (explicit) {
        const missing = [fg === undefined ? foreground : null, bg === undefined ? background : null].filter(Boolean);
        problems.push(`contrast pair ${foreground}/${background}: unknown colour token ${missing.join(", ")}`);
      }
      continue;
    }
    const ratio = contrastRatio(fg, bg);
    results.push({ foreground, background, ratio, required, ok: ratio >= required });
  }
  return { results, problems, ok: problems.length === 0 && results.every((r) => r.ok) };
}
