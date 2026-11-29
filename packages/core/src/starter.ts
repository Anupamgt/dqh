import { contrastRatio, mix, normalizeHex } from "./color.js";
import { systemSchema, tokensSchema, type DesignSystemDraft } from "./design-system.js";

export interface StarterOptions {
  name: string;
  /** Brand colour as hex. Darkened if neither white nor dark text can be read on it. */
  primary?: string;
  tone?: string;
  minContrast?: number;
}

const WHITE = "#ffffff";
const INK = "#111827";
const DEFAULT_TONE = "Plain, friendly, sentence case. Say what happened and what to do next.";

export const DEFAULT_RULES = (tone: string): string =>
  [
    "# Design rules",
    "",
    "- Use design-system components instead of native elements wherever one exists.",
    "- Use colour, spacing and type values from the tokens only. No hard-coded hex values or pixel sizes.",
    "- Every screen needs loading, empty and error states.",
    "- Error messages say what went wrong and what to do next.",
    "- Interactive targets are at least 44px on phones.",
    `- Tone of voice: ${tone}`,
    "",
  ].join("\n");

/**
 * Build a design system without a model: a conventional palette around one brand
 * colour, with text colours chosen so required contrast pairs pass.
 */
export function starterDesignSystem(options: StarterOptions): DesignSystemDraft {
  const minContrast = options.minContrast ?? 4.5;
  let primary = normalizeHex(options.primary ?? "#1a56db");

  for (let i = 0; i < 20; i++) {
    if (Math.max(contrastRatio(primary, WHITE), contrastRatio(primary, INK)) >= minContrast) break;
    primary = mix(primary, "#000000", 0.1);
  }
  const primaryText = contrastRatio(primary, WHITE) >= minContrast ? WHITE : INK;
  const tone = options.tone ?? DEFAULT_TONE;

  const system = systemSchema.parse({
    name: options.name,
    version: "0.1.0",
    tone,
    thresholds: { minContrast },
  });
  const tokens = tokensSchema.parse({
    colors: {
      primary,
      primaryText,
      text: INK,
      mutedText: "#4b5563",
      background: WHITE,
      surface: "#f3f4f6",
      danger: "#b91c1c",
    },
    spacing: { xs: 4, sm: 8, md: 16, lg: 24, xl: 32 },
    radius: { sm: 4, md: 8 },
    typography: {
      fontFamilies: { body: "Inter, system-ui, sans-serif" },
      scale: {
        body: { sizePx: 16, lineHeight: 24, weight: 400 },
        label: { sizePx: 14, lineHeight: 20, weight: 500 },
        heading: { sizePx: 24, lineHeight: 32, weight: 600 },
      },
    },
  });
  return { system, tokens, rules: DEFAULT_RULES(tone) };
}
