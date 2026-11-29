import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Command, CommanderError } from "commander";
import {
  AnthropicClient,
  ConfigError,
  LlmError,
  checkContrast,
  designSystemExists,
  loadDesignSystem,
  loadSettings,
  modeSchema,
  effortSchema,
  proposeDesignSystem,
  renderPreview,
  starterDesignSystem,
  steerDesignSystem,
  writeDesignSystem,
  type DesignSystemDraft,
  type LlmClient,
  type PartialSettings,
} from "@dqh/core";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
  home?: string;
  /** Ask the user a question. Absent when input is not interactive. */
  ask?: (question: string) => Promise<string>;
  /** Replaces the default model client (used by tests). */
  llm?: LlmClient;
}

interface InitFlags extends SettingFlags {
  name?: string;
  brief?: string;
  primary?: string;
  offline?: boolean;
  yes?: boolean;
  force?: boolean;
}

function describeContrast(draft: DesignSystemDraft): { text: string; ok: boolean } {
  const report = checkContrast(draft);
  const failing = report.results.filter((r) => !r.ok);
  const lines = [
    `Contrast: ${report.results.length - failing.length}/${report.results.length} pairs pass (need ${draft.system.thresholds.minContrast}).`,
    ...failing.map((r) => `  FAIL ${r.foreground} on ${r.background}: ${r.ratio.toFixed(2)}`),
    ...report.problems.map((p) => `  PROBLEM ${p}`),
  ];
  return { text: lines.join("\n") + "\n", ok: report.ok };
}

interface SettingFlags {
  mode?: string;
  maxIterations?: string;
  effort?: string;
  model?: string;
  costCap?: string;
  previewUrl?: string;
}

function flagsToSettings(flags: SettingFlags): PartialSettings {
  const out: Record<string, unknown> = {};
  if (flags.mode !== undefined) out["mode"] = modeSchema.parse(flags.mode);
  if (flags.effort !== undefined) out["effort"] = effortSchema.parse(flags.effort);
  if (flags.maxIterations !== undefined) out["maxIterations"] = Number(flags.maxIterations);
  if (flags.model !== undefined) out["model"] = flags.model;
  if (flags.costCap !== undefined) out["costCapUsd"] = Number(flags.costCap);
  if (flags.previewUrl !== undefined) out["previewUrl"] = flags.previewUrl;
  return out as PartialSettings;
}

function addSettingFlags(command: Command): Command {
  return command
    .option("--mode <mode>", "fast | standard | deep")
    .option("--max-iterations <n>", "generate/evaluate rounds a run may use (0 = single pass)")
    .option("--effort <level>", "low | medium | high")
    .option("--model <id>", "model id used for ratings")
    .option("--cost-cap <usd>", "hard cost cap per run in US dollars")
    .option("--preview-url <url>", "URL of the preview build to review");
}

const NOT_YET: Record<string, string> = {
  check: "M2 (deterministic checks)",
  review: "M3 (scoring, report and PR gate)",
};

/** Build and run the CLI. Returns the process exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
  let exitCode = 0;
  const program = new Command();
  program
    .name("dqh")
    .description("Keep AI-built UI within a design standard you set.")
    .exitOverride()
    .configureOutput({ writeOut: io.out, writeErr: io.err });

  addSettingFlags(program.command("config").description("Print the resolved settings and where each value came from"))
    .option("--json", "print JSON")
    .action(async (flags: SettingFlags & { json?: boolean }) => {
      const { settings, provenance } = await loadSettings({
        cwd: io.cwd,
        env: io.env,
        home: io.home,
        flags: flagsToSettings(flags),
      });
      if (flags.json) {
        io.out(JSON.stringify({ settings, provenance }, null, 2) + "\n");
        return;
      }
      for (const [key, value] of Object.entries(settings)) {
        const shown = typeof value === "object" ? JSON.stringify(value) : String(value);
        io.out(`${key.padEnd(15)} ${shown}  (${provenance[key as keyof typeof provenance]})\n`);
      }
    });

  program
    .command("validate")
    .description("Check that a design-system directory is valid")
    .argument("[dir]", "design-system directory", "design-system")
    .action(async (dir: string) => {
      const resolved = path.resolve(io.cwd, dir);
      const ds = await loadDesignSystem(resolved);
      const colorCount = Object.keys(ds.tokens.colors).length;
      io.out(`OK: ${ds.system.name} ${ds.system.version} (${colorCount} colours`);
      io.out(`, ${ds.components ? Object.keys(ds.components.components).length : 0} components`);
      io.out(`, ${ds.screens ? ds.screens.screens.length : 0} screens)\n`);
    });

  addSettingFlags(
    program
      .command("init")
      .description("Create a design system, preview it, steer it, then save it as files")
      .argument("[dir]", "where to write the design system", "design-system"),
  )
    .option("--name <name>", "project name")
    .option("--brief <text>", "describe the look and feel you want (needs ANTHROPIC_API_KEY)")
    .option("--primary <hex>", "brand colour for the offline starter")
    .option("--offline", "do not call a model; build the starter from --primary")
    .option("--yes", "accept without asking questions")
    .option("--force", "overwrite an existing design system")
    .action(async (dirArg: string, flags: InitFlags) => {
      const dir = path.resolve(io.cwd, dirArg);
      if (!flags.force && (await designSystemExists(dir))) {
        throw new ConfigError(`${path.join(dir, "system.json")}: a design system already exists here (use --force to overwrite)`);
      }
      const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });

      const interactive = !flags.yes && io.ask !== undefined;
      const ask = async (question: string, fallback: string): Promise<string> =>
        interactive ? ((await io.ask!(question)).trim() || fallback) : fallback;

      const name = flags.name ?? (await ask("Project name: ", "My app"));
      const apiKey = io.env["ANTHROPIC_API_KEY"];
      const llm: LlmClient | undefined = flags.offline ? undefined : (io.llm ?? (apiKey ? new AnthropicClient({ apiKey }) : undefined));

      let draft: DesignSystemDraft | undefined;
      if (llm) {
        const brief = flags.brief ?? (await ask("Describe the look and feel you want (Enter to skip): ", ""));
        if (brief) {
          io.out(`Asking ${settings.model} for a first design system...\n`);
          draft = await proposeDesignSystem({ llm, model: settings.model, name, brief });
        }
      } else if (!flags.offline) {
        io.out("No model available (set ANTHROPIC_API_KEY). Using the offline starter.\n");
      }
      if (!draft) {
        const primary = flags.primary ?? (await ask("Brand colour as hex [#1a56db]: ", "#1a56db"));
        draft = starterDesignSystem({ name, primary });
      }

      const previewFile = path.join(dir, "preview.html");
      const writePreview = async (d: DesignSystemDraft): Promise<void> => {
        await mkdir(dir, { recursive: true });
        await writeFile(previewFile, renderPreview(d), "utf8");
      };

      for (let round = 0; interactive && llm && round < 10; round++) {
        await writePreview(draft);
        io.out(`\n${draft.system.name}: ${Object.keys(draft.tokens.colors).length} colours. Preview: ${previewFile}\n`);
        io.out(describeContrast(draft).text);
        const instruction = (await io.ask!("Steer: describe a change, or press Enter to accept: ")).trim();
        if (!instruction) break;
        draft = await steerDesignSystem({ llm, model: settings.model, current: draft, instruction });
      }

      const files = await writeDesignSystem(dir, draft, { force: true });
      const contrast = describeContrast(draft);
      io.out(`\nSaved ${files.length} files in ${dir}\n${contrast.text}`);
      if (!contrast.ok) io.out("Some colour pairs fail the contrast threshold. Edit tokens.json or steer again.\n");
      if (!llm) io.out("To change the design, edit the files or re-run with --primary <hex> --force. Steering with a model needs ANTHROPIC_API_KEY.\n");
    });

  for (const [name, milestone] of Object.entries(NOT_YET)) {
    program
      .command(name)
      .description(`Not implemented yet, planned for ${milestone}`)
      .action(() => {
        io.err(`dqh ${name} is not implemented yet. Planned for ${milestone}.\n`);
        exitCode = 2;
      });
  }

  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof ConfigError || error instanceof LlmError) {
      io.err(`error: ${error.message}\n`);
      return 1;
    }
    if (error instanceof Error && error.name === "ZodError") {
      io.err(`error: invalid option value (${error.message})\n`);
      return 1;
    }
    throw error;
  }
}
