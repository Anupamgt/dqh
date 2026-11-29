import { AnalyticsError, routeMatcher, type ManifestScreen, type ScreenStats } from "./analytics.js";

export interface Ga4Options {
  /** Numeric GA4 property id, not the "G-XXXX" measurement id. */
  propertyId: string;
  /** OAuth access token with the analytics.readonly scope. Never logged or put in errors. */
  token: string;
  days: number;
  /**
   * What identifies a screen. Default `customEvent:screen_id`, which needs a custom
   * dimension registered in GA4. `pagePath` works without one and is matched to manifest routes.
   */
  dimension: string;
  screens: ManifestScreen[];
  apiUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface Ga4Result {
  stats: ScreenStats[];
  /** Plain-language caveats to show with the report. */
  notes: string[];
}

interface RunReportResponse {
  rows?: { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] }[];
  rowCount?: number;
}

const METRICS = ["screenPageViews", "activeUsers", "sessions", "userEngagementDuration"] as const;
const ROW_LIMIT = 10_000;

/**
 * Per-screen views, users, sessions and engaged time from the GA4 Data API (runReport, v1beta).
 * Field names follow Google's documentation; the response shape has not been exercised against a live property here.
 */
export async function fetchGa4Stats(options: Ga4Options): Promise<Ga4Result> {
  if (!/^\d+$/.test(options.propertyId)) throw new AnalyticsError(`GA4 property id must be numeric (got "${options.propertyId}"); find it under Admin > Property details`);
  if (!Number.isInteger(options.days) || options.days < 1 || options.days > 365) throw new AnalyticsError("days must be a whole number from 1 to 365");

  const api = (options.apiUrl ?? "https://analyticsdata.googleapis.com").replace(/\/$/, "");
  const doFetch = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await doFetch(`${api}/v1beta/properties/${options.propertyId}:runReport`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        dateRanges: [{ startDate: `${options.days}daysAgo`, endDate: "yesterday" }],
        dimensions: [{ name: options.dimension }],
        metrics: METRICS.map((name) => ({ name })),
        limit: String(ROW_LIMIT),
      }),
    });
  } catch (error) {
    throw new AnalyticsError(`could not reach the GA4 Data API: ${(error as Error).message.split("\n")[0]}`);
  }

  if (!response.ok) {
    let detail = "";
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      detail = body.error?.message ? `: ${body.error.message}` : "";
    } catch {
      // not JSON
    }
    const hint =
      response.status === 401 || response.status === 403
        ? " (the access token needs the analytics.readonly scope and access to this property)"
        : response.status === 400 && options.dimension.startsWith("customEvent:")
          ? ` (register "${options.dimension.slice("customEvent:".length)}" as an event-scoped custom dimension in GA4 first, or use --dimension pagePath)`
          : "";
    throw new AnalyticsError(`GA4 request failed with HTTP ${response.status}${detail}${hint}`);
  }

  const data = (await response.json()) as RunReportResponse;
  const rows = data.rows ?? [];
  const notes: string[] = [];
  if ((data.rowCount ?? rows.length) > rows.length) notes.push(`GA4 returned ${rows.length} of ${data.rowCount} rows; the rest are not included.`);

  const matchers = options.dimension === "pagePath" || options.dimension === "pagePathPlusQueryString" ? options.screens.map((s) => ({ id: s.id, match: routeMatcher(s.route) })) : undefined;
  if (matchers) {
    notes.push("Screens were matched to GA4 page paths using the routes in screens.json. A user who viewed two paths of one screen is counted once per path.");
  } else {
    notes.push("Users are summed across rows that share a screen id, so a person who appears under two ids is counted in both.");
  }

  const merged = new Map<string, ScreenStats>();
  for (const row of rows) {
    const raw = row.dimensionValues?.[0]?.value ?? "";
    const id = matchers ? (matchers.find((m) => m.match(raw))?.id ?? raw) : raw;
    const [views, users, sessions, engagement] = METRICS.map((_, i) => Number(row.metricValues?.[i]?.value ?? 0));
    const prior = merged.get(id);
    merged.set(id, {
      screen: id,
      views: (prior?.views ?? 0) + (views || 0),
      users: (prior?.users ?? 0) + (users || 0),
      sessions: (prior?.sessions ?? 0) + (sessions || 0),
      engagementSeconds: (prior?.engagementSeconds ?? 0) + (engagement || 0),
    });
  }
  return { stats: [...merged.values()], notes };
}
