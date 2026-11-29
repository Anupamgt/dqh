import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Command, CommanderError } from "commander";
import { MeasureError, measureScreens, type RatingShot } from "@dqh/measure";
import {
  AnalyticsError,
  DEFAULT_DQH_REPO,
  findPullRequestForSha,
  previewVerdict,
  readDeploymentEvent,
  vercelWorkflow,
  auditVariance,
  compareToLabels,
  DEFAULT_RUBRIC,
  formatCalibration,
  formatVariance,
  loadReferenceSet,
  type ReferenceItem,
  type ScreenScore,
  advance,
  fingerprint,
  formatLoopBrief,
  loadLoopState,
  LOOP_STOP_TEXT,
  newLoopState,
  saveLoopState,
  type LoopDecision,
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
  /** Replaces running the `--run` command of `dqh loop` (used by tests). Resolves to its exit code. */
  exec?: (command: string, env: Record<string, string>, cwd: string) => Promise<number>;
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
  /** Extra request headers for the preview, as "Name: value". */
  header?: string[];
  /** Take the preview URL (and the pull request) from the GitHub deployment event. */
  fromDeployment?: boolean;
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
      .option("--header <name:value>", "extra request header for the preview, sent only to its own origin; repeatable", (v: string, prev: string[] = []) => [...prev, v])
      .option("--json", "print JSON instead of text");

  const fromDeploymentFlag = (command: Command): Command =>
    command.option("--from-deployment", "inside a GitHub deployment_status job (Vercel previews): take the preview URL, pull request and base branch from the event");

  /** Headers for the preview. A Vercel bypass secret in the environment is added automatically. Values are never printed. */
  const buildHeaders = (list: string[] = []): Record<string, string> => {
    const out: Record<string, string> = {};
    const secret = io.env["VERCEL_AUTOMATION_BYPASS_SECRET"];
    if (secret) out["x-vercel-protection-bypass"] = secret;
    for (const entry of list) {
      const at = entry.indexOf(":");
      const name = at > 0 ? entry.slice(0, at).trim() : "";
      const value = at > 0 ? entry.slice(at + 1).trim() : "";
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !value) throw new ConfigError('--header must look like "Name: value"');
      out[name.toLowerCase()] = value;
    }
    return out;
  };

  /**
   * With --from-deployment, fill in the URL, pull request and base branch from the GitHub event.
   * Returns why there is nothing to check (a production deployment, or one that is not ready), else undefined.
   * Explicit flags always win. Failing to find the pull request is a warning, never a failure.
   */
  const applyDeployment = async (flags: CheckFlags & { pr?: string; repo?: string }): Promise<string | undefined> => {
    if (!flags.fromDeployment) return undefined;
    const eventPath = io.env["GITHUB_EVENT_PATH"];
    if (!eventPath) throw new ConfigError("--from-deployment reads the GitHub event, so it only works inside GitHub Actions (GITHUB_EVENT_PATH is not set)");
    let info;
    try {
      info = await readDeploymentEvent(eventPath);
    } catch (error) {
      if (error instanceof GithubError) throw new ConfigError(error.message);
      throw error;
    }
    const verdict = previewVerdict(info);
    if (!verdict.check) return verdict.reason;
    flags.url ??= info.url;
    flags.repo ??= io.env["GITHUB_REPOSITORY"];
    const token = io.env["GITHUB_TOKEN"];
    if (info.sha && flags.repo && token && (flags.pr === undefined || flags.base === undefined)) {
      try {
        const pr = await findPullRequestForSha({ repo: flags.repo, sha: info.sha, token, fetchImpl: io.fetchImpl });
        if (!pr) {
          io.err("warning: no open pull request found for this deployment's commit; checking the preview without a pull request\n");
        } else {
          flags.pr ??= String(pr.number);
          // Coverage of added code needs components.json; without it only the page itself is measured.
          const hasComponents = await readFile(path.join(path.resolve(io.cwd, flags.designSystem), "components.json"), "utf8").then(
            () => true,
            () => false,
          );
          if (flags.base === undefined && hasComponents) flags.base = `origin/${pr.baseRef}`;
        }
      } catch (error) {
        if (!(error instanceof GithubError)) throw error;
        io.err(`warning: could not look up the pull request: ${error.message}\n`);
      }
    }
    return undefined;
  };

  /**
   * Added lines of the code under review. By default that is what was committed since `base`. In the loop an agent
   * is editing, so uncommitted changes and new untracked files count too.
   */
  const readAdded = async (base: string, workingTree: boolean): Promise<Map<string, Set<number>>> => {
    const git = async (args: string[]): Promise<string> =>
      (await execFileAsync("git", args, { cwd: io.cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
    const flagsOut = ["-U0", "-w", "--no-color", "--no-ext-diff"];
    if (!workingTree) return parseAddedLines(await git(["diff", ...flagsOut, `${base}...HEAD`]));

    const mergeBase = (await git(["merge-base", base, "HEAD"])).trim();
    const added = parseAddedLines(await git(["diff", ...flagsOut, mergeBase]));
    for (const file of (await git(["ls-files", "--others", "--exclude-standard"])).split(/\r?\n/).filter(Boolean)) {
      try {
        const lines = (await readFile(path.join(io.cwd, file), "utf8")).split(/\r?\n/).length;
        added.set(file, new Set(Array.from({ length: lines }, (_, i) => i + 1)));
      } catch {
        // unreadable or removed since listing; nothing was added there
      }
    }
    return added;
  };

  /** Everything both `check` and `review` need: measure, diff, and keep track of what could not complete. */
  const gather = async (flags: CheckFlags, captureForRating: boolean, workingTree = false): Promise<Gathered> => {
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
        const added = await readAdded(flags.base, workingTree);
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
          extraHeaders: buildHeaders(flags.header),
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

  type Extra = { ratings?: RatingSummary; ratingsNote?: string; cost?: { spentUsd: number; capUsd: number } };

  /** Apply reviewed waivers and build the report. Ratings and cost never affect the status. */
  const assemble = async (flags: CheckFlags, g: Gathered, extra: Extra = {}): Promise<Report> => {
    const overrides = await loadOverrides(path.resolve(io.cwd, flags.overrides));
    const today = io.today ?? new Date().toISOString().slice(0, 10);
    const applied = applyOverrides(g.findings, overrides, today);
    const notes = [
      ...applied.expired.map((o) => `override for ${o.rule} expired on ${o.expires} and no longer applies`),
      ...applied.unused.map((o) => `override for ${o.rule} matched nothing (${o.reason}); consider removing it`),
    ];
    return buildReport({
      findings: applied.active,
      waived: applied.waived,
      notes,
      coverage: g.coverage,
      measured: g.measured,
      neutralReason: g.neutral.length ? g.neutral.join(" ") : undefined,
      ...extra,
    });
  };

  /** Build the report, write and print it, and set the exit code. */
  const finish = async (flags: CheckFlags, g: Gathered, extra: Extra = {}): Promise<Report> => {
    const report = await assemble(flags, g, extra);
    if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify(report, null, 2) + "\n", "utf8");
    io.out(flags.json ? JSON.stringify(report, null, 2) + "\n" : formatReport(report));
    exitCode = report.status === "fail" ? 1 : report.status === "neutral" ? EXIT_NEUTRAL : 0;
    return report;
  };

  /** Ask the model to rate the captured screens within `capUsd`. Always advisory; a problem here is a note, never a failure. */
  const rate = async (g: Gathered, llm: LlmClient | undefined, capUsd: number): Promise<Extra> => {
    if (!llm) return { ratingsNote: "Ratings skipped: no model available (set ANTHROPIC_API_KEY). The measured checks above are unaffected." };
    if (g.shots.length === 0) return { ratingsNote: "Ratings skipped: no screens were captured (give --url, or the page could not be loaded)." };
    if (capUsd <= 0) return { ratingsNote: "Ratings skipped: the cost cap is already used up." };
    const meter = new CostMeter(llm, capUsd, g.settings.modelPrices);
    const ratings = await rateScreens({
      llm: meter,
      model: g.settings.model,
      shots: g.shots.map((s) => ({ screen: s.screen, viewport: s.viewport, image: { mediaType: s.mediaType, base64: s.base64 } })),
      context: { name: g.ds.system.name, tone: g.ds.system.tone, rules: g.ds.rules },
    });
    const ratingsNote = ratings.skipped.length
      ? `${ratings.skipped.length} screen view${ratings.skipped.length === 1 ? " was" : "s were"} not rated. Ratings are advisory and the result above does not depend on them.`
      : undefined;
    return { ratings, ratingsNote, cost: { spentUsd: meter.spentUsd, capUsd: meter.cap } };
  };

  /** Print why a deployment is skipped. Not a failure: there was nothing to check. */
  const reportSkip = (flags: CheckFlags, reason: string): void => {
    io.out(flags.json ? JSON.stringify({ status: "skipped", reason }, null, 2) + "\n" : `Skipped: ${reason}.\n`);
    exitCode = 0;
  };

  fromDeploymentFlag(addCheckFlags(program.command("check").description("Measure a preview build and added code against the design system (no model, no cost)"))).action(
    async (flags: CheckFlags) => {
      const skip = await applyDeployment(flags);
      if (skip) return reportSkip(flags, skip);
      await finish(flags, await gather(flags, false));
    },
  );

  fromDeploymentFlag(addCheckFlags(program.command("review").description("Run the check, then have a model rate what judgement is needed, and optionally comment on the PR")))
    .option("--no-ratings", "skip the model ratings (same as check)")
    .option("--comment", "post or update one comment on the pull request (needs GITHUB_TOKEN)")
    .option("--pr <number>", "pull request number (default: from GitHub Actions)")
    .option("--repo <owner/name>", "repository (default: GITHUB_REPOSITORY)")
    .action(async (flags: ReviewFlags) => {
      const skip = await applyDeployment(flags);
      if (skip) return reportSkip(flags, skip);
      const apiKey = io.env["ANTHROPIC_API_KEY"];
      const llm: LlmClient | undefined = flags.ratings ? (io.llm ?? (apiKey ? new AnthropicClient({ apiKey }) : undefined)) : undefined;
      const g = await gather(flags, llm !== undefined);
      const rated = flags.ratings ? await rate(g, llm, g.settings.costCapUsd) : {};
      const report = await finish(flags, g, rated);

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

  interface LoopFlags extends CheckFlags {
    ratings?: boolean;
    run?: string;
    restart?: boolean;
    state: string;
    briefFile: string;
  }

  addCheckFlags(
    program
      .command("loop")
      .description("Self-check loop for a coding agent: measure, hand back a fix list, and stop at the iteration cap, on no progress, or when it passes"),
  )
    .option("--ratings", "rate the final check with a model (advisory; costs money, within the cost cap)")
    .option("--run <command>", "command that makes the fixes (such as a coding agent); run between checks with DQH_BRIEF set to the fix list file")
    .option("--restart", "discard saved loop progress and start again")
    .option("--state <file>", "where loop progress is saved", ".dqh/loop.json")
    .option("--brief-file <file>", "where the fix list is written for --run", ".dqh/brief.md")
    .action(async (flags: LoopFlags) => {
      const statePath = path.resolve(io.cwd, flags.state);
      let state = flags.restart ? undefined : await loadLoopState(statePath);
      if (state?.finished) {
        throw new ConfigError(`${flags.state}: this loop already ended (${LOOP_STOP_TEXT[state.finished.reason]}); use --restart to start a new one`);
      }
      const targets = { overrides: path.resolve(io.cwd, flags.overrides), "design-system": path.resolve(io.cwd, flags.designSystem) };
      if (!state) {
        // The caps are fixed here, so flags passed on later runs cannot raise them.
        const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });
        if (settings.maxIterations < 1) {
          throw new ConfigError(`maxIterations is ${settings.maxIterations} (mode ${settings.mode} is a single pass), so there is nothing to loop; use --max-iterations 1 or more, or --mode standard`);
        }
        state = newLoopState({ maxIterations: settings.maxIterations, costCapUsd: settings.costCapUsd, guard: await fingerprint(targets) });
      }

      const apiKey = io.env["ANTHROPIC_API_KEY"];
      const llm: LlmClient | undefined = flags.ratings ? (io.llm ?? (apiKey ? new AnthropicClient({ apiKey }) : undefined)) : undefined;

      /** One check. Ratings are only asked for on the last one, so the loop spends nothing while it is still fixing. */
      const step = async (): Promise<{ report: Report; decision: LoopDecision }> => {
        const g = await gather(flags, llm !== undefined, true);
        let report = await assemble(flags, g);
        const outcome = advance(state!, report, await fingerprint(targets));
        state = outcome.state;
        if ((outcome.decision.action === "done" || outcome.decision.action === "stop") && flags.ratings) {
          const rated = await rate(g, llm, state.costCapUsd - state.spentUsd);
          if (rated.cost) {
            state = { ...state, spentUsd: state.spentUsd + rated.cost.spentUsd };
            rated.cost = { spentUsd: state.spentUsd, capUsd: state.costCapUsd };
          }
          report = { ...report, ...rated };
        }
        await saveLoopState(statePath, state);
        if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify(report, null, 2) + "\n", "utf8");
        return { report, decision: outcome.decision };
      };

      const show = (report: Report, decision: LoopDecision, driven: boolean): void => {
        io.out(
          flags.json
            ? JSON.stringify({ decision, spentUsd: state!.spentUsd, report }, null, 2) + "\n"
            : formatLoopBrief(report, state!, decision, { driven }),
        );
      };
      // 0 passed, 2 fix and run again, 3 could not check, 4 stopped with findings left.
      const codeFor = (d: LoopDecision): number => ({ done: 0, continue: 2, retry: 3, stop: 4 })[d.action];

      if (!flags.run) {
        const { report, decision } = await step();
        show(report, decision, false);
        exitCode = codeFor(decision);
        return;
      }

      const briefPath = path.resolve(io.cwd, flags.briefFile);
      const exec =
        io.exec ??
        ((command: string, env: Record<string, string>, cwd: string) =>
          new Promise<number>((resolve) => {
            const child = spawn(command, { cwd, env: { ...io.env, ...env }, shell: true, stdio: "inherit" });
            child.on("error", () => resolve(1));
            child.on("exit", (code) => resolve(code ?? 1));
          }));
      for (;;) {
        const { report, decision } = await step();
        show(report, decision, true);
        if (decision.action !== "continue") {
          exitCode = codeFor(decision);
          return;
        }
        await mkdir(path.dirname(briefPath), { recursive: true });
        await writeFile(briefPath, formatLoopBrief(report, state!, decision, { driven: true }), "utf8");
        const code = await exec(flags.run, { DQH_BRIEF: briefPath, DQH_ROUND: String(decision.round + 1) }, io.cwd);
        if (code !== 0) {
          state = { ...state!, finished: { reason: "agent-failed", round: decision.round } };
          await saveLoopState(statePath, state);
          io.out(`dqh loop: STOPPED, ${LOOP_STOP_TEXT["agent-failed"]} (exit code ${code}). ${decision.blocking} blocking finding${decision.blocking === 1 ? "" : "s"} remain. A person needs to look at this.\n`);
          exitCode = 4;
          return;
        }
      }
    });

  program
    .command("init-ci")
    .description("Write a GitHub Actions workflow that checks every Vercel preview deployment and comments on the pull request")
    .option("--ref <ref>", "dqh branch, tag or commit the workflow builds (pin a commit you have reviewed)", "main")
    .option("--dqh-repo <owner/name>", "GitHub repository to build dqh from", DEFAULT_DQH_REPO)
    .option("--file <path>", "where to write the workflow", ".github/workflows/dqh.yml")
    .option("--force", "overwrite an existing file")
    .action(async (flags: { ref: string; dqhRepo: string; file: string; force?: boolean }) => {
      const target = path.resolve(io.cwd, flags.file);
      const text = vercelWorkflow({ ref: flags.ref, repo: flags.dqhRepo });
      if (!flags.force) {
        try {
          await readFile(target, "utf8");
          throw new ConfigError(`${flags.file}: already exists (use --force to overwrite)`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text, "utf8");
      io.out(`Wrote ${flags.file}.\n\n`);
      io.out("Before it can work:\n");
      io.out("  1. If the Vercel project has Deployment Protection on: Vercel > Settings > Deployment Protection > Protection Bypass for Automation, create a secret, then add the same value as the GitHub secret VERCEL_AUTOMATION_BYPASS_SECRET.\n");
      io.out("  2. Optional: add ANTHROPIC_API_KEY as a GitHub secret for advisory ratings. Without it only the measured checks run.\n");
      io.out("  3. Commit design-system/ (run `dqh init` first) and push the workflow to your default branch; deployment_status workflows run from there.\n");
      if (flags.ref === "main") io.out("\nThe workflow builds dqh from its main branch and runs it with your secrets. Pin --ref to a commit you have reviewed.\n");
      io.out("This workflow has not been run on a real runner by the dqh authors yet: treat the first run as a test.\n");
    });

  // ------------------------------------------------ trusting the ratings: capture-set, calibrate, audit

  interface SetFlags extends SettingFlags {
    set: string;
    designSystem: string;
    out?: string;
    json?: boolean;
  }

  const needModel = (): LlmClient => {
    const apiKey = io.env["ANTHROPIC_API_KEY"];
    const llm = io.llm ?? (apiKey ? new AnthropicClient({ apiKey }) : undefined);
    if (!llm) throw new ConfigError("this needs a model: set ANTHROPIC_API_KEY");
    return llm;
  };

  /** Rate reference screenshots through the shared cost meter. Results are keyed by item id. */
  const rateItems = async (meter: CostMeter, model: string, ds: DesignSystem, items: ReferenceItem[]) => {
    const summary = await rateScreens({
      llm: meter,
      model,
      shots: items.map((i) => ({ screen: i.screen, viewport: i.viewport, image: { mediaType: i.mediaType, base64: i.base64 } })),
      context: { name: ds.system.name, tone: ds.system.tone, rules: ds.rules },
    });
    const idOf = new Map(items.map((i) => [`${i.screen}@${i.viewport}`, i.id]));
    const rated = new Map<string, ScreenScore>();
    const notRated = new Map<string, string>();
    for (const s of summary.screens) rated.set(idOf.get(`${s.screen}@${s.viewport}`)!, s);
    for (const s of summary.skipped) notRated.set(idOf.get(`${s.screen}@${s.viewport}`)!, s.reason);
    return { summary, rated, notRated };
  };

  const addSetFlags = (command: Command): Command =>
    addSettingFlags(command)
      .option("--set <file>", "reference set: screenshots with your own ratings", "calibration/set.json")
      .option("--design-system <dir>", "design-system directory (its tone and rules go to the model)", "design-system")
      .option("--out <file>", "also write the result as JSON")
      .option("--json", "print JSON instead of text");

  addSettingFlags(program.command("capture-set").description("Capture screenshots of your screens as a reference set for you to rate by hand"))
    .option("--url <url>", "preview build to capture (or set previewUrl)")
    .option("--design-system <dir>", "design-system directory", "design-system")
    .option("--dir <dir>", "where to write the screenshots and set.json", "calibration")
    .option("--browser <channel>", "msedge, chrome or chromium")
    .option("--header <name:value>", "extra request header for the preview, sent only to its own origin; repeatable", (v: string, prev: string[] = []) => [...prev, v])
    .option("--force", "overwrite an existing set.json (your labels would be lost)")
    .action(async (flags: SettingFlags & { url?: string; designSystem: string; dir: string; browser?: string; force?: boolean; header?: string[] }) => {
      const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });
      const ds = await loadDesignSystem(path.resolve(io.cwd, flags.designSystem));
      const url = flags.url ?? settings.previewUrl;
      if (!url) throw new ConfigError("give --url (or set previewUrl)");
      const dir = path.resolve(io.cwd, flags.dir);
      const setFile = path.join(dir, "set.json");
      if (!flags.force) {
        try {
          await readFile(setFile, "utf8");
          throw new ConfigError(`${path.join(flags.dir, "set.json")}: already exists, and may hold your ratings (use --force to overwrite)`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      let result;
      try {
        result = await measureScreens({
          baseUrl: url,
          screens: ds.screens?.screens.length ? ds.screens.screens : [{ id: "page", route: "/" }],
          viewports: settings.viewports,
          thresholds: ds.system.thresholds,
          channel: flags.browser ?? settings.browserChannel,
          captureForRating: true,
          extraHeaders: buildHeaders(flags.header),
        });
      } catch (error) {
        if (error instanceof MeasureError) throw new ConfigError(`could not capture: ${error.message}`);
        throw error;
      }
      if (result.shots.length === 0) throw new ConfigError("no screens were captured");
      await mkdir(path.join(dir, "shots"), { recursive: true });
      const items = [];
      for (const shot of result.shots) {
        const id = `${shot.screen}-${shot.viewport}`;
        const image = `shots/${id}.jpg`;
        await writeFile(path.join(dir, image), Buffer.from(shot.base64, "base64"));
        items.push({ id, screen: shot.screen, viewport: shot.viewport, image, labels: {} });
      }
      await writeFile(setFile, JSON.stringify({ version: 1, items }, null, 2) + "\n", "utf8");
      io.out(`Saved ${items.length} screenshots and ${path.join(flags.dir, "set.json")}.\n\n`);
      io.out("Now rate each screenshot yourself, 1 to 5 per dimension, by filling in its \"labels\" (leave out any you cannot judge):\n");
      for (const d of DEFAULT_RUBRIC) {
        io.out(`  ${d.id}: ${d.question}\n    1 = ${d.anchors[1]}\n    3 = ${d.anchors[3]}\n    5 = ${d.anchors[5]}\n`);
      }
      io.out(`\nThen run \`dqh calibrate --set ${path.join(flags.dir, "set.json")}\` to see how closely the model agrees with you, and \`dqh audit\` to see how much its ratings move between runs. Ten or more screenshots give numbers worth reading.\n`);
    });

  addSetFlags(program.command("calibrate").description("Compare the model's ratings with your own on a reference set (costs model calls, within the cost cap)")).action(
    async (flags: SetFlags) => {
      const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });
      const ds = await loadDesignSystem(path.resolve(io.cwd, flags.designSystem));
      const items = await loadReferenceSet(path.resolve(io.cwd, flags.set));
      const labelled = items.filter((i) => Object.keys(i.labels).length > 0);
      if (labelled.length === 0) throw new ConfigError(`${flags.set}: no screenshot has your ratings yet; fill in "labels" for some of them`);
      const meter = new CostMeter(needModel(), settings.costCapUsd, settings.modelPrices);
      const { rated, notRated } = await rateItems(meter, settings.model, ds, labelled);
      const result = compareToLabels({ model: settings.model, items, rated, notRated });
      const cost = { spentUsd: meter.spentUsd, capUsd: meter.cap };
      if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify({ result, cost }, null, 2) + "\n", "utf8");
      io.out(flags.json ? JSON.stringify({ result, cost }, null, 2) + "\n" : `${formatCalibration(result)}\nModel cost: $${cost.spentUsd.toFixed(4)} of $${cost.capUsd.toFixed(2)} cap\n`);
      if (result.itemsCompared === 0) exitCode = EXIT_NEUTRAL;
    },
  );

  addSetFlags(program.command("audit").description("Rate the same screenshots several times and report how much the ratings move (costs model calls, within the cost cap)"))
    .option("--runs <n>", "how many times to rate each screenshot (2 to 20)", "5")
    .action(async (flags: SetFlags & { runs: string }) => {
      const runs = Number(flags.runs);
      if (!Number.isInteger(runs) || runs < 2 || runs > 20) throw new ConfigError("--runs must be a whole number from 2 to 20");
      const { settings } = await loadSettings({ cwd: io.cwd, env: io.env, home: io.home, flags: flagsToSettings(flags) });
      const ds = await loadDesignSystem(path.resolve(io.cwd, flags.designSystem));
      const items = await loadReferenceSet(path.resolve(io.cwd, flags.set));
      const meter = new CostMeter(needModel(), settings.costCapUsd, settings.modelPrices);

      const done: ScreenScore[][] = [];
      const notes: string[] = [];
      for (let r = 1; r <= runs; r++) {
        const { summary } = await rateItems(meter, settings.model, ds, items);
        done.push(summary.screens);
        if (summary.skipped.length) {
          notes.push(`Run ${r}: ${summary.skipped.length} screenshot${summary.skipped.length === 1 ? "" : "s"} not rated (${summary.skipped[0]!.reason}). ${r < runs ? "Stopped here." : ""}`.trim());
          break;
        }
      }
      const result = auditVariance({ model: settings.model, runs: done });
      const cost = { spentUsd: meter.spentUsd, capUsd: meter.cap };
      if (flags.out) await writeFile(path.resolve(io.cwd, flags.out), JSON.stringify({ result, notes, cost }, null, 2) + "\n", "utf8");
      if (flags.json) {
        io.out(JSON.stringify({ result, notes, cost }, null, 2) + "\n");
      } else {
        io.out(result ? formatVariance(result) : "Not enough ratings to measure variance: it needs at least two runs that rated the same screenshot.\n");
        for (const note of notes) io.out(`\nNote: ${note}\n`);
        io.out(`\nModel cost: $${cost.spentUsd.toFixed(4)} of $${cost.capUsd.toFixed(2)} cap\n`);
      }
      if (!result) exitCode = EXIT_NEUTRAL;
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
