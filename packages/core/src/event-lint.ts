import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ScreenStats } from "./analytics.js";

export interface LintResult {
  /** Screens in the manifest that analytics has never seen. */
  silent: string[];
  /** Ids analytics reports that the manifest does not know (typos, new screens, "(not set)"). */
  unknown: string[];
  /** Placeholder values meaning events arrived without a screen id. */
  notSet: number;
}

const NOT_SET = new Set(["(not set)", "(other)", ""]);

/** Compare what the manifest promises with what analytics received. This is the reliable check. */
export function lintAgainstData(manifestIds: string[], stats: ScreenStats[]): LintResult {
  const seen = new Set(stats.filter((s) => s.views > 0 || s.users > 0).map((s) => s.screen));
  const known = new Set(manifestIds);
  const notSet = stats.filter((s) => NOT_SET.has(s.screen)).reduce((sum, s) => sum + s.views, 0);
  return {
    silent: manifestIds.filter((id) => !seen.has(id)),
    unknown: [...seen].filter((id) => !known.has(id) && !NOT_SET.has(id)),
    notSet,
  };
}

export interface SourceLint {
  filesScanned: number;
  /** Whether any analytics call at all was found. */
  hasAnalyticsCalls: boolean;
  /** Manifest ids that never appear as text in the source, so no event can be carrying them. */
  idsNotInSource: string[];
}

const TEXT_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".html", ".vue", ".svelte", ".dart", ".kt", ".swift"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", ".next", "coverage", ".turbo"]);
const MAX_FILES = 5000;
const MAX_BYTES = 1_000_000;
const ANALYTICS_CALL = /\b(gtag|logEvent|screen_view|page_view|sendPageView|track)\s*\(|['"]screen_view['"]|['"]page_view['"]/;

/**
 * A rough static check, and only that: it cannot prove an event is sent, only that the
 * id appears somewhere in the code. Treat a miss as "look here", not as a defect.
 */
export async function lintSource(dir: string, manifestIds: string[]): Promise<SourceLint> {
  const found = new Set<string>();
  let filesScanned = 0;
  let hasAnalyticsCalls = false;

  async function walk(current: string): Promise<void> {
    if (filesScanned >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(full);
      } else if (entry.isFile() && TEXT_EXT.has(path.extname(entry.name)) && !/\.test\.|\.spec\./.test(entry.name)) {
        if (filesScanned >= MAX_FILES) return;
        if ((await stat(full)).size > MAX_BYTES) continue;
        filesScanned++;
        const text = await readFile(full, "utf8");
        if (ANALYTICS_CALL.test(text)) hasAnalyticsCalls = true;
        for (const id of manifestIds) if (!found.has(id) && (text.includes(`"${id}"`) || text.includes(`'${id}'`) || text.includes(`\`${id}\``))) found.add(id);
      }
    }
  }
  await walk(dir);
  return { filesScanned, hasAnalyticsCalls, idsNotInSource: manifestIds.filter((id) => !found.has(id)) };
}

export function formatLint(data: LintResult | undefined, source: SourceLint | undefined): string {
  const lines: string[] = [];
  if (data) {
    lines.push("**Screen id check (from analytics data)**");
    if (data.silent.length) lines.push(`- No events carried these screen ids: ${data.silent.join(", ")}. They may not be sending their id, or have had no traffic.`);
    if (data.unknown.length) lines.push(`- Analytics has ids that are not in screens.json: ${data.unknown.slice(0, 10).join(", ")}${data.unknown.length > 10 ? ", ..." : ""}.`);
    if (data.notSet) lines.push(`- ${data.notSet} views arrived with no screen id.`);
    if (!data.silent.length && !data.unknown.length && !data.notSet) lines.push("- Every manifest screen reported, and no unknown or missing ids.");
  }
  if (source) {
    lines.push("**Screen id check (from source, heuristic)**");
    lines.push(`- Scanned ${source.filesScanned} files.`);
    if (!source.hasAnalyticsCalls) lines.push("- No analytics calls (gtag, logEvent, screen_view, page_view) were found.");
    if (source.idsNotInSource.length) lines.push(`- These screen ids never appear as text in the source: ${source.idsNotInSource.join(", ")}.`);
    if (source.hasAnalyticsCalls && !source.idsNotInSource.length) lines.push("- Every screen id appears in the source.");
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}
