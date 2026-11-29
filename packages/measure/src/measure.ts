import { mkdir } from "node:fs/promises";
import path from "node:path";
import axe from "axe-core";
import { chromium, type Browser } from "playwright-core";
import type { Finding, Viewport } from "@dqh/core";
import { domChecks, type RawFinding } from "./dom-checks.js";

/** The check could not complete (browser missing, page unreachable). The result should be neutral, never a block. */
export class MeasureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeasureError";
  }
}

export interface MeasureOptions {
  /** Preview build origin, e.g. https://pr-12.preview.example.com */
  baseUrl: string;
  screens: { id: string; route: string }[];
  viewports: Viewport[];
  thresholds: { minContrast: number; minTapTargetPx: number };
  /** "msedge", "chrome" or "chromium". When omitted, Edge then Chrome are tried. */
  channel?: string;
  timeoutMs?: number;
  /** Save a full-page screenshot per screen and viewport here. */
  screenshotDir?: string;
  /** Also return a compressed screenshot per screen and viewport, for rating by a model. */
  captureForRating?: boolean;
  /**
   * Extra request headers, such as a deployment-protection bypass secret. They are sent only to the
   * origin of `baseUrl`, never to fonts, analytics or any other third party the page loads.
   */
  extraHeaders?: Record<string, string>;
}

export interface RatingShot {
  screen: string;
  viewport: string;
  mediaType: "image/jpeg";
  base64: string;
}

/** Tall pages are cut here so a rating image stays within model image limits. */
const MAX_RATING_SHOT_HEIGHT = 3000;

export interface MeasureResult {
  findings: Finding[];
  /** e.g. "home@phone" */
  measured: string[];
  shots: RatingShot[];
}

/** Viewports narrower than this are treated as touch devices. */
const TOUCH_MAX_WIDTH = 768;

export async function launchBrowser(channel?: string): Promise<Browser> {
  const candidates = channel ? [channel] : ["msedge", "chrome"];
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      return await chromium.launch({ channel: candidate === "chromium" ? undefined : candidate, headless: true });
    } catch (error) {
      errors.push(`${candidate}: ${(error as Error).message.split("\n")[0]}`);
    }
  }
  throw new MeasureError(`Could not start a browser (${errors.join("; ")}). Install Edge or Chrome, or set browserChannel.`);
}

function joinUrl(base: string, route: string): string {
  return new URL(route, base.endsWith("/") ? base : base + "/").toString();
}

/** Load each screen at each viewport and collect measured findings. */
export async function measureScreens(options: MeasureOptions): Promise<MeasureResult> {
  const timeout = options.timeoutMs ?? 30_000;
  const browser = await launchBrowser(options.channel);
  const findings: Finding[] = [];
  const measured: string[] = [];
  const shots: RatingShot[] = [];

  try {
    if (options.screenshotDir) await mkdir(options.screenshotDir, { recursive: true });

    for (const screen of options.screens) {
      const url = joinUrl(options.baseUrl, screen.route.replace(/^\//, ""));
      for (const viewport of options.viewports) {
        const touch = viewport.width < TOUCH_MAX_WIDTH;
        const context = await browser.newContext({
          viewport: { width: viewport.width, height: viewport.height },
          isMobile: touch,
          hasTouch: touch,
          deviceScaleFactor: 1,
        });
        try {
          if (options.extraHeaders && Object.keys(options.extraHeaders).length > 0) {
            const origin = new URL(options.baseUrl).origin;
            const extra = options.extraHeaders;
            await context.route("**/*", (route) => {
              const request = route.request();
              if (new URL(request.url()).origin === origin) return route.continue({ headers: { ...request.headers(), ...extra } });
              return route.continue();
            });
          }
          const page = await context.newPage();
          let response;
          try {
            response = await page.goto(url, { waitUntil: "load", timeout });
          } catch (error) {
            throw new MeasureError(`Could not load ${url}: ${(error as Error).message.split("\n")[0]}`);
          }
          if (response && response.status() >= 400) {
            const hint =
              response.status() === 401
                ? " (the page asks for a login. For a Vercel preview with Deployment Protection, set VERCEL_AUTOMATION_BYPASS_SECRET or pass --header)"
                : "";
            throw new MeasureError(`${url} returned HTTP ${response.status()}${hint}`);
          }
          await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined);

          const tag = { screen: screen.id, viewport: viewport.name };
          const raw: RawFinding[] = await page.evaluate(domChecks, {
            minContrast: options.thresholds.minContrast,
            minTapTargetPx: options.thresholds.minTapTargetPx,
            checkTapTargets: touch,
            viewportWidth: viewport.width,
          });
          for (const r of raw) {
            findings.push({ ...tag, rule: r.rule, severity: r.rule === "text-clipped" ? "warning" : "error", message: r.message, selector: r.selector, measured: r.measured, threshold: r.threshold });
          }

          try {
            await page.addScriptTag({ content: axe.source });
            const results = await page.evaluate(async () => {
              const runner = (window as unknown as { axe: { run: (ctx: Document, opts: object) => Promise<{ violations: { id: string; impact?: string; help: string; nodes: { target: unknown[] }[] }[] }> } }).axe;
              return runner.run(document, { rules: { "color-contrast": { enabled: false } }, resultTypes: ["violations"] });
            });
            for (const v of results.violations) {
              const serious = v.impact === "critical" || v.impact === "serious";
              findings.push({
                ...tag,
                rule: "axe",
                severity: serious ? "error" : "warning",
                message: `${v.help} (${v.id}, ${v.nodes.length} element${v.nodes.length === 1 ? "" : "s"})`,
                selector: v.nodes[0]?.target.join(" "),
              });
            }
          } catch (error) {
            throw new MeasureError(`Accessibility scan failed on ${url}: ${(error as Error).message.split("\n")[0]}`);
          }

          if (options.screenshotDir) {
            await page.screenshot({ path: path.join(options.screenshotDir, `${screen.id}-${viewport.name}.png`), fullPage: true });
          }
          if (options.captureForRating) {
            const height = await page.evaluate(() => document.documentElement.scrollHeight);
            const buffer = await page.screenshot({
              type: "jpeg",
              quality: 80,
              fullPage: true,
              clip: { x: 0, y: 0, width: viewport.width, height: Math.max(1, Math.min(height, MAX_RATING_SHOT_HEIGHT)) },
            });
            shots.push({ ...tag, mediaType: "image/jpeg", base64: buffer.toString("base64") });
          }
          measured.push(`${screen.id}@${viewport.name}`);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { findings, measured, shots };
}
