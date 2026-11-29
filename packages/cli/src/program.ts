import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Command, CommanderError } from "commander";
import { MeasureError, measureScreens } from "@dqh/measure";
import {
  analyzeCoverage,
  buildReport,
  formatReport,
  parseAddedLines,
  type CoverageSummary,
  type Finding,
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

const execFileAsync = promisify(execFile);

/** Exit codes for `dqh check`: 0 pass, 1 blocking findings or bad input, 3 neutral (could not complete). */
export const EXIT_NEUTRAL = 3;

interface CheckFlags extends SettingFlags {
  url?: string;
  designSystem: string;
  base?: string;
  out?: string;
  screenshots?: string;
  browser?: string;
  json?: boolean;
}

const NOT_YET: Record<string, string> = {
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

  addSettingFlags(program.command("check").description("Measure a preview build and added code against the design system"))
    .option("--url <url>", "preview build to measure (or set previewUrl)")
    .option("--design-system <dir>", "design-system directory", "design-system")
    .option("--base <ref>", "git ref to diff against for design-system coverage of added code")
    .option("--out <file>", "also write the report as JSON")
    .option("--screenshots <dir>", "save full-page screenshots here")
    .option("--browser <channel>", "msedge, chrome or chromium")
    .option("--json", "print JSON instead of text")
    .action(async (flags: CheckFlags) => {
      const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });
      const ds = await loadDesignSystem(path.resolve(io.cwd, flags.designSystem));
      const url = flags.url ?? settings.previewUrl;
      if (!url && !flags.base) {
        throw new ConfigError("nothing to check: give --url (or set previewUrl) and/or --base <git ref>");
      }
      if (flags.base && !ds.components) {
        throw new ConfigError(`${path.join(flags.designSystem, "components.json")}: needed to measure design-system coverage with --base`);
      }

      const findings: Finding[] = [];
      const measured: string[] = [];
      const neutral: string[] = [];
      let coverage: CoverageSummary | undefined;

      if (flags.base) {
        try {
          const { stdout } = await execFileAsync("git", ["diff", "-U0", "-w", "--no-color", "--no-ext-diff", `${flags.base}...HEAD`], {
            cwd: io.cwd,
            maxBuffer: 64 * 1024 * 1024,
          });
          const added = parseAddedLines(stdout);
          const files = [];
          for (const file of added.keys()) {
            try {
              files.push({ path: file, text: await readFile(path.join(io.cwd, file), "utf8") });
            } catch {
              // file was deleted or is unreadable; nothing was added there
            }
          }
          const result = analyzeCoverage({ files, added, components: ds.components!, threshold: ds.system.thresholds.systemCoverage });
          coverage = result.summary;
          findings.push(...result.findings);
        } catch (error) {
          neutral.push(`Could not read the git diff against ${flags.base}: ${(error as Error).message.split("\n")[0]}`);
        }
      }

      if (url) {
        try {
          const screens = ds.screens?.screens.length ? ds.screens.screens : [{ id: "page", route: "/" }];
          const result = await measureScreens({
            baseUrl: url,
            screens,
            viewports: settings.viewports,
            thresholds: ds.system.thresholds,
            channel: flags.browser ?? settings.browserChannel,
            screenshotDir: flags.screenshots ? path.resolve(io.cwd, flags.screenshots) : undefined,
          });
          findings.push(...result.findings);
          measured.push(...result.measured);
        } catch (error) {
          if (!(error instanceof MeasureError)) throw error;
          neutral.push(error.message);
        }
      }

      const report = buildReport({ findings, coverage, measured, neutralReason: neutral.length ? neutral.join(" ") : undefined });
      if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify(report, null, 2) + "\n", "utf8");
      io.out(flags.json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
      exitCode = report.status === "fail" ? 1 : report.status === "neutral" ? EXIT_NEUTRAL : 0;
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
