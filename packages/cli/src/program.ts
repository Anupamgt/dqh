import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Command, CommanderError } from "commander";
import { MeasureError, measureScreens, type RatingShot } from "@dqh/measure";
import {
  AnalyticsError,
  buildPriorityReport,
  designInfoFromReport,
  fetchGa4Stats,
  formatLint,
  formatPriorityReport,
  lintAgainstData,
  lintSource,
  parseStatsFile,
  type ScreenStats,
  analyzeCoverage,
  applyOverrides,
  buildReport,
  CostMeter,
  GithubError,
  loadOverrides,
  rateScreens,
  resolvePrTarget,
  upsertPrComment,
  type DesignSystem,
  type Report,
  type RatingSummary,
  type ResolvedSettings,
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
  /** Replaces the GitHub fetch (used by tests). */
  fetchImpl?: typeof fetch;
  /** YYYY-MM-DD used to expire overrides (used by tests). */
  today?: string;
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
  overrides: string;
  json?: boolean;
}

interface ReviewFlags extends CheckFlags {
  /** commander sets this to false for --no-ratings */
  ratings: boolean;
  comment?: boolean;
  pr?: string;
  repo?: string;
}

interface Gathered {
  settings: ResolvedSettings["settings"];
  ds: DesignSystem;
  findings: Finding[];
  measured: string[];
  neutral: string[];
  coverage?: CoverageSummary;
  shots: RatingShot[];
}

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

  const addCheckFlags = (command: Command): Command =>
    addSettingFlags(command)
      .option("--url <url>", "preview build to measure (or set previewUrl)")
      .option("--design-system <dir>", "design-system directory", "design-system")
      .option("--base <ref>", "git ref to diff against for design-system coverage of added code")
      .option("--overrides <file>", "file of reviewed waivers, each with a reason", "dqh.overrides.json")
      .option("--out <file>", "also write the report as JSON")
      .option("--screenshots <dir>", "save full-page screenshots here")
      .option("--browser <channel>", "msedge, chrome or chromium")
      .option("--json", "print JSON instead of text");

  /** Everything both `check` and `review` need: measure, diff, and keep track of what could not complete. */
  const gather = async (flags: CheckFlags, captureForRating: boolean): Promise<Gathered> => {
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
    const shots: RatingShot[] = [];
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
          captureForRating,
        });
        findings.push(...result.findings);
        measured.push(...result.measured);
        shots.push(...result.shots);
      } catch (error) {
        if (!(error instanceof MeasureError)) throw error;
        neutral.push(error.message);
      }
    }
    return { settings, ds, findings, measured, neutral, coverage, shots };
  };

  /** Apply reviewed waivers, build the report and set the exit code. Ratings and cost never affect the status. */
  const finish = async (
    flags: CheckFlags,
    g: Gathered,
    extra: { ratings?: RatingSummary; ratingsNote?: string; cost?: { spentUsd: number; capUsd: number } } = {},
  ): Promise<Report> => {
    const overrides = await loadOverrides(path.resolve(io.cwd, flags.overrides));
    const today = io.today ?? new Date().toISOString().slice(0, 10);
    const applied = applyOverrides(g.findings, overrides, today);
    const notes = [
      ...applied.expired.map((o) => `override for ${o.rule} expired on ${o.expires} and no longer applies`),
      ...applied.unused.map((o) => `override for ${o.rule} matched nothing (${o.reason}); consider removing it`),
    ];
    const report = buildReport({
      findings: applied.active,
      waived: applied.waived,
      notes,
      coverage: g.coverage,
      measured: g.measured,
      neutralReason: g.neutral.length ? g.neutral.join(" ") : undefined,
      ...extra,
    });
    if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify(report, null, 2) + "\n", "utf8");
    io.out(flags.json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
    exitCode = report.status === "fail" ? 1 : report.status === "neutral" ? EXIT_NEUTRAL : 0;
    return report;
  };

  addCheckFlags(program.command("check").description("Measure a preview build and added code against the design system (no model, no cost)")).action(
    async (flags: CheckFlags) => {
      await finish(flags, await gather(flags, false));
    },
  );

  addCheckFlags(program.command("review").description("Run the check, then have a model rate what judgement is needed, and optionally comment on the PR"))
    .option("--no-ratings", "skip the model ratings (same as check)")
    .option("--comment", "post or update one comment on the pull request (needs GITHUB_TOKEN)")
    .option("--pr <number>", "pull request number (default: from GitHub Actions)")
    .option("--repo <owner/name>", "repository (default: GITHUB_REPOSITORY)")
    .action(async (flags: ReviewFlags) => {
      const apiKey = io.env["ANTHROPIC_API_KEY"];
      const llm: LlmClient | undefined = flags.ratings ? (io.llm ?? (apiKey ? new AnthropicClient({ apiKey }) : undefined)) : undefined;
      const g = await gather(flags, llm !== undefined);

      let ratings: RatingSummary | undefined;
      let ratingsNote: string | undefined;
      let cost: { spentUsd: number; capUsd: number } | undefined;
      if (!flags.ratings) {
        ratingsNote = undefined;
      } else if (!llm) {
        ratingsNote = "Ratings skipped: no model available (set ANTHROPIC_API_KEY). The measured checks above are unaffected.";
      } else if (g.shots.length === 0) {
        ratingsNote = "Ratings skipped: no screens were captured (give --url, or the page could not be loaded).";
      } else {
        const meter = new CostMeter(llm, g.settings.costCapUsd, g.settings.modelPrices);
        ratings = await rateScreens({
          llm: meter,
          model: g.settings.model,
          shots: g.shots.map((s) => ({ screen: s.screen, viewport: s.viewport, image: { mediaType: s.mediaType, base64: s.base64 } })),
          context: { name: g.ds.system.name, tone: g.ds.system.tone, rules: g.ds.rules },
        });
        cost = { spentUsd: meter.spentUsd, capUsd: meter.cap };
        if (ratings.skipped.length) {
          ratingsNote = `${ratings.skipped.length} screen view${ratings.skipped.length === 1 ? " was" : "s were"} not rated. Ratings are advisory and the result above does not depend on them.`;
        }
      }

      const report = await finish(flags, g, { ratings, ratingsNote, cost });

      if (flags.comment) {
        // Posting is best effort: failing to comment must never turn a pass into a block.
        try {
          const token = io.env["GITHUB_TOKEN"];
          if (!token) throw new GithubError("GITHUB_TOKEN is not set");
          const target = await resolvePrTarget({ repo: flags.repo, pr: flags.pr, env: io.env });
          const result = await upsertPrComment({ target, token, body: formatReport(report), fetchImpl: io.fetchImpl });
          io.out(`Comment ${result.action} on ${target.repo}#${target.pr}${result.url ? `: ${result.url}` : ""}\n`);
        } catch (error) {
          if (!(error instanceof GithubError)) throw error;
          io.err(`warning: could not post the PR comment: ${error.message}\n`);
        }
      }
    });

  program
    .command("analytics")
    .description("Read per-screen usage (GA4 or a file), rank screens by users lost, and set it beside design scores")
    .option("--from <file>", "read stats from a CSV or JSON file instead of GA4")
    .option("--ga4-property <id>", "numeric GA4 property id (or set ga4PropertyId)")
    .option("--days <n>", "how many days back to read from GA4", "28")
    .option("--dimension <name>", "GA4 dimension that identifies a screen", "customEvent:screen_id")
    .option("--design-report <file>", "JSON written by `dqh review --out`, to show design scores beside usage")
    .option("--design-system <dir>", "design-system directory (for screens.json)", "design-system")
    .option("--min-sample <n>", "users needed at a step before its rate is not marked directional", "100")
    .option("--src <dir>", "also scan this source folder for screen ids (heuristic)")
    .option("--out <file>", "also write the result as JSON")
    .option("--json", "print JSON instead of text")
    .action(
      async (flags: {
        from?: string;
        ga4Property?: string;
        days: string;
        dimension: string;
        designReport?: string;
        designSystem: string;
        minSample: string;
        src?: string;
        out?: string;
        json?: boolean;
      }) => {
        const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home });
        const ds = await loadDesignSystem(path.resolve(io.cwd, flags.designSystem));
        if (!ds.screens?.screens.length) throw new ConfigError(`${path.join(flags.designSystem, "screens.json")}: add your screens (id and route) first`);
        const minSample = Number(flags.minSample);
        if (!Number.isInteger(minSample) || minSample < 1) throw new ConfigError("--min-sample must be a whole number of at least 1");

        let stats: ScreenStats[];
        let notes: string[] = [];
        let days: number | undefined;
        if (flags.from) {
          const file = path.resolve(io.cwd, flags.from);
          stats = parseStatsFile(await readFile(file, "utf8"), file);
          notes = ["Stats were read from a file; the period and how users were counted are whatever the file used."];
        } else {
          const propertyId = flags.ga4Property ?? settings.ga4PropertyId;
          const token = io.env["GOOGLE_ACCESS_TOKEN"];
          if (!propertyId) throw new ConfigError("give --ga4-property (or set ga4PropertyId), or use --from <file>");
          if (!token) throw new ConfigError("GOOGLE_ACCESS_TOKEN is not set (for example: gcloud auth print-access-token, with the analytics.readonly scope)");
          days = Number(flags.days);
          const result = await fetchGa4Stats({
            propertyId,
            token,
            days,
            dimension: flags.dimension,
            screens: ds.screens.screens,
            fetchImpl: io.fetchImpl,
          });
          stats = result.stats;
          notes = result.notes;
        }

        let design;
        if (flags.designReport) {
          let json: unknown;
          try {
            json = JSON.parse(await readFile(path.resolve(io.cwd, flags.designReport), "utf8"));
          } catch (error) {
            throw new ConfigError(`${flags.designReport}: ${(error as Error).message.split("\n")[0]}`);
          }
          design = designInfoFromReport(json);
        }

        const manifestIds = ds.screens.screens.map((s) => s.id);
        const priority = buildPriorityReport({ screens: ds.screens.screens, flows: ds.screens.flows, stats, design, minSample, days });
        const lint = lintAgainstData(manifestIds, stats);
        const sourceLint = flags.src ? await lintSource(path.resolve(io.cwd, flags.src), manifestIds) : undefined;

        if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify({ priority, lint, sourceLint, notes }, null, 2) + "\n", "utf8");
        if (flags.json) {
          io.out(JSON.stringify({ priority, lint, sourceLint, notes }, null, 2) + "\n");
        } else {
          io.out(formatPriorityReport(priority));
          io.out("\n" + formatLint(lint, sourceLint));
          for (const note of notes) io.out(`Note: ${note}\n`);
        }
      },
    );

  try {
    await program.parseAsync(argv, { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof ConfigError || error instanceof LlmError || error instanceof AnalyticsError) {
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
