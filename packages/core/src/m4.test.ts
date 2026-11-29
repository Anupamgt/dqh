import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AnalyticsError,
  buildPriorityReport,
  computeFlow,
  designInfoFromReport,
  fetchGa4Stats,
  formatPriorityReport,
  lintAgainstData,
  lintSource,
  parseStatsFile,
  routeMatcher,
  screensSchema,
  settingsFromEnv,
  spearman,
  wilson,
  type ScreenStats,
} from "./index.js";

const stat = (screen: string, users: number, views = users, extra: Partial<ScreenStats> = {}): ScreenStats => ({ screen, users, views, ...extra });
const statMap = (list: ScreenStats[]) => new Map(list.map((s) => [s.screen, s]));

describe("statistics", () => {
  it("wilson interval is sensible for small and large samples", () => {
    const mid = wilson(50, 100);
    expect(mid.low).toBeCloseTo(0.404, 2);
    expect(mid.high).toBeCloseTo(0.596, 2);
    expect(wilson(0, 10).low).toBe(0);
    expect(wilson(10, 10).high).toBe(1);
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
    // fewer people means a wider range for the same rate
    const small = wilson(5, 10);
    expect(small.high - small.low).toBeGreaterThan(mid.high - mid.low);
  });

  it("spearman handles direction, ties and no variation", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4], [40, 30, 20, 10])).toBeCloseTo(-1);
    expect(spearman([1, 2, 3], [5, 5, 5])).toBeUndefined();
    expect(spearman([1, 1, 2, 3], [1, 2, 3, 4])!).toBeGreaterThan(0.8);
    expect(spearman([1], [1])).toBeUndefined();
  });
});

describe("parseStatsFile", () => {
  it("reads a CSV with GA4-style headers and quoted values", () => {
    const csv = `Screen ID,Views,Active users,Sessions,User engagement duration\nhome,100,40,50,1200\n"settings",20,10,12,90\n`;
    const rows = parseStatsFile(csv, "stats.csv");
    expect(rows).toEqual([
      { screen: "home", views: 100, users: 40, sessions: 50, engagementSeconds: 1200 },
      { screen: "settings", views: 20, users: 10, sessions: 12, engagementSeconds: 90 },
    ]);
  });

  it("reads a JSON array and an object with screens", () => {
    const arr = parseStatsFile(JSON.stringify([{ screen: "a", users: 3 }]), "s.json");
    expect(arr[0]).toMatchObject({ screen: "a", users: 3, views: 0 });
    const obj = parseStatsFile(JSON.stringify({ screens: [{ screen_id: "b", users: "7", views: "9" }] }), "s.json");
    expect(obj[0]).toMatchObject({ screen: "b", users: 7, views: 9 });
  });

  it("merges duplicate ids", () => {
    const rows = parseStatsFile(JSON.stringify([{ screen: "a", users: 3, views: 4 }, { screen: "a", users: 2, views: 1 }]), "s.json");
    expect(rows).toEqual([{ screen: "a", users: 5, views: 5, sessions: undefined, engagementSeconds: undefined }]);
  });

  it.each([
    ["negative numbers", JSON.stringify([{ screen: "a", users: -1 }])],
    ["missing users", JSON.stringify([{ screen: "a", views: 1 }])],
    ["not an array", JSON.stringify({ nope: 1 })],
    ["invalid JSON", "{"],
  ])("rejects %s with a clear error", (_n, text) => {
    expect(() => parseStatsFile(text, "s.json")).toThrow(AnalyticsError);
  });
});

describe("routeMatcher", () => {
  it("ignores query strings and trailing slashes and supports :params", () => {
    expect(routeMatcher("/")("/")).toBe(true);
    expect(routeMatcher("/")("/?utm=x")).toBe(true);
    expect(routeMatcher("/settings")("/settings/")).toBe(true);
    expect(routeMatcher("/product/:id")("/product/42?x=1")).toBe(true);
    expect(routeMatcher("/product/:id")("/product")).toBe(false);
    expect(routeMatcher("/a.b")("/aXb")).toBe(false);
  });
});

describe("computeFlow", () => {
  it("computes continuation, users lost and a range, and labels small samples", () => {
    const flow = computeFlow("signup", ["land", "form", "done"], statMap([stat("land", 1000), stat("form", 400), stat("done", 30)]), 100);
    expect(flow.steps[0]!.fromPrevious).toBeUndefined();
    const form = flow.steps[1]!.fromPrevious!;
    expect(form).toMatchObject({ previousUsers: 1000, lost: 600, continueRate: 0.4, directional: false, inconsistent: false });
    expect(form.low).toBeLessThan(0.4);
    expect(form.high).toBeGreaterThan(0.4);
    const done = flow.steps[2]!.fromPrevious!;
    expect(done).toMatchObject({ lost: 370, directional: false });
    const small = computeFlow("f", ["a", "b"], statMap([stat("a", 20), stat("b", 5)]), 100);
    expect(small.steps[1]!.fromPrevious!.directional).toBe(true);
  });

  it("flags a step with more users than the step before it, and never reports negative loss", () => {
    const flow = computeFlow("f", ["a", "b"], statMap([stat("a", 100), stat("b", 130)]), 10);
    expect(flow.steps[1]!.fromPrevious).toMatchObject({ inconsistent: true, lost: 0, continueRate: 1 });
  });

  it("skips a step whose previous screen has no data", () => {
    const flow = computeFlow("f", ["a", "b"], statMap([stat("b", 10)]), 10);
    expect(flow.steps[1]!.fromPrevious).toBeUndefined();
  });
});

describe("buildPriorityReport", () => {
  const screens = [
    { id: "land", route: "/" },
    { id: "form", route: "/form" },
    { id: "done", route: "/done" },
    { id: "help", route: "/help" },
    { id: "ghost", route: "/ghost" },
  ];
  const stats = [stat("land", 1000, 1500), stat("form", 400, 700, { engagementSeconds: 8000 }), stat("done", 300, 300), stat("help", 5000, 9000), stat("typo", 2, 3)];

  it("ranks by users lost, then traffic, and marks missing data and unknown ids", () => {
    const report = buildPriorityReport({ screens, flows: [{ id: "signup", steps: ["land", "form", "done"] }], stats, minSample: 100 });
    expect(report.rows.map((r) => r.screen)).toEqual(["form", "done", "help", "land", "ghost"]);
    expect(report.rows[0]).toMatchObject({ lostUsers: 600, engagementSecondsPerUser: 20 });
    expect(report.rows.find((r) => r.screen === "ghost")!.noData).toBe(true);
    expect(report.unknownIds).toEqual([{ id: "typo", views: 3 }]);
  });

  it("carries design scores and blocking counts beside usage", () => {
    const design = designInfoFromReport({
      ratings: { screens: [{ screen: "form", viewport: "desktop", total: 60 }, { screen: "form", viewport: "phone", total: 40 }] },
      findings: [{ screen: "form", severity: "error" }, { screen: "form", severity: "warning" }, { severity: "error" }],
    });
    const report = buildPriorityReport({ screens, flows: [{ id: "s", steps: ["land", "form"] }], stats, design, minSample: 100 });
    expect(report.rows.find((r) => r.screen === "form")).toMatchObject({ designScore: 50, blockingFindings: 1 });
  });

  it("claims no link between design and drop-off with too few screens", () => {
    const design = designInfoFromReport({ ratings: { screens: [{ screen: "form", viewport: "d", total: 50 }] } });
    const report = buildPriorityReport({ screens, flows: [{ id: "s", steps: ["land", "form"] }], stats, design, minSample: 100 });
    expect(report.correlation.rho).toBeUndefined();
    expect(report.correlation.note).toContain("no link");
  });

  it("computes a correlation only with enough screens", () => {
    const ids = Array.from({ length: 9 }, (_, i) => `s${i}`);
    const manifest = ids.map((id) => ({ id, route: `/${id}` }));
    // each screen keeps a higher share the higher its design score
    const data = [stat("s0", 1000), ...ids.slice(1).map((id, i) => stat(id, 100 + i * 50))];
    const design = new Map(ids.map((id, i) => [id, { score: 10 + i * 10, blocking: 0 }]));
    const flows = ids.slice(1).map((id, i) => ({ id: `f${i}`, steps: ["s0", id] }));
    const report = buildPriorityReport({ screens: manifest, flows, stats: data, design, minSample: 50 });
    expect(report.correlation.n).toBe(8);
    expect(report.correlation.rho).toBeCloseTo(1, 5);
    expect(report.correlation.note).toContain("not proof");
  });

  it("rejects something that is not a dqh report", () => {
    expect(() => designInfoFromReport({ ratings: { screens: "no" } })).toThrow(AnalyticsError);
  });

  it("formats the ranking with directional labels", () => {
    const report = buildPriorityReport({ screens, flows: [{ id: "signup", steps: ["land", "form"] }], stats, minSample: 5000 });
    const text = formatPriorityReport(report);
    expect(text).toContain("directional");
    expect(text).toContain('Flow "signup"');
    expect(text).toContain("typo (3)");
  });
});

describe("fetchGa4Stats", () => {
  const screens = [{ id: "home", route: "/" }, { id: "product", route: "/product/:id" }];
  function fake(rows: { dim: string; m: string[] }[], status = 200, body?: unknown) {
    const seen: { url?: string; init?: RequestInit } = {};
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.url = url;
      seen.init = init;
      return new Response(
        JSON.stringify(body ?? { rows: rows.map((r) => ({ dimensionValues: [{ value: r.dim }], metricValues: r.m.map((value) => ({ value })) })), rowCount: rows.length }),
        { status },
      );
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }

  it("asks for the documented fields and reads rows by custom screen id", async () => {
    const { seen, fetchImpl } = fake([{ dim: "home", m: ["10", "4", "5", "120"] }, { dim: "(not set)", m: ["2", "1", "1", "0"] }]);
    const result = await fetchGa4Stats({ propertyId: "123", token: "secret", days: 14, dimension: "customEvent:screen_id", screens, fetchImpl });
    expect(seen.url).toBe("https://analyticsdata.googleapis.com/v1beta/properties/123:runReport");
    expect((seen.init!.headers as Record<string, string>)["authorization"]).toBe("Bearer secret");
    const body = JSON.parse(seen.init!.body as string);
    expect(body.dimensions).toEqual([{ name: "customEvent:screen_id" }]);
    expect(body.metrics.map((m: { name: string }) => m.name)).toEqual(["screenPageViews", "activeUsers", "sessions", "userEngagementDuration"]);
    expect(body.dateRanges).toEqual([{ startDate: "14daysAgo", endDate: "yesterday" }]);
    expect(result.stats[0]).toEqual({ screen: "home", views: 10, users: 4, sessions: 5, engagementSeconds: 120 });
  });

  it("maps page paths to manifest screens by route", async () => {
    const { fetchImpl } = fake([
      { dim: "/", m: ["10", "4", "5", "0"] },
      { dim: "/product/7", m: ["5", "2", "2", "0"] },
      { dim: "/product/8", m: ["3", "1", "1", "0"] },
      { dim: "/mystery", m: ["1", "1", "1", "0"] },
    ]);
    const { stats, notes } = await fetchGa4Stats({ propertyId: "123", token: "t", days: 7, dimension: "pagePath", screens, fetchImpl });
    expect(stats.find((s) => s.screen === "product")).toMatchObject({ views: 8, users: 3 });
    expect(stats.find((s) => s.screen === "/mystery")).toBeDefined();
    expect(notes.join(" ")).toContain("counted once per path");
  });

  it("explains an unregistered custom dimension, without leaking the token", async () => {
    const { fetchImpl } = fake([], 400, { error: { message: "Field customEvent:screen_id is not a valid dimension" } });
    const error = await fetchGa4Stats({ propertyId: "123", token: "secret-token", days: 7, dimension: "customEvent:screen_id", screens, fetchImpl }).catch((e) => e as Error);
    expect(error).toBeInstanceOf(AnalyticsError);
    expect(error.message).toContain("register");
    expect(error.message).not.toContain("secret-token");
  });

  it("explains an authorisation failure", async () => {
    const { fetchImpl } = fake([], 403, { error: { message: "denied" } });
    await expect(fetchGa4Stats({ propertyId: "1", token: "t", days: 7, dimension: "pagePath", screens, fetchImpl })).rejects.toThrow(/analytics.readonly/);
  });

  it("notes a truncated result and validates inputs", async () => {
    const { fetchImpl } = fake([], 200, { rows: [], rowCount: 50000 });
    const result = await fetchGa4Stats({ propertyId: "1", token: "t", days: 7, dimension: "pagePath", screens, fetchImpl });
    expect(result.notes.join(" ")).toContain("of 50000 rows");
    await expect(fetchGa4Stats({ propertyId: "G-ABC", token: "t", days: 7, dimension: "pagePath", screens, fetchImpl })).rejects.toThrow(/numeric/);
    await expect(fetchGa4Stats({ propertyId: "1", token: "t", days: 0, dimension: "pagePath", screens, fetchImpl })).rejects.toThrow(/days/);
  });
});

describe("event lint", () => {
  it("finds silent screens, unknown ids and views with no id", () => {
    const lint = lintAgainstData(["home", "settings", "billing"], [stat("home", 5), stat("hom", 2), stat("(not set)", 3, 3), stat("settings", 0, 0)]);
    expect(lint.silent).toEqual(["settings", "billing"]);
    expect(lint.unknown).toEqual(["hom"]);
    expect(lint.notSet).toBe(3);
  });

  it("scans source for analytics calls and screen ids, skipping node_modules and tests", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-lint-"));
    await mkdir(path.join(dir, "src"));
    await mkdir(path.join(dir, "node_modules", "x"), { recursive: true });
    await writeFile(path.join(dir, "src", "Home.tsx"), `export const Home = () => { gtag('event','screen_view',{screen_id:'home'}); };`);
    await writeFile(path.join(dir, "src", "Settings.tsx"), `export const Settings = () => null;`);
    await writeFile(path.join(dir, "node_modules", "x", "i.js"), `gtag('event','screen_view',{screen_id:'billing'})`);
    await writeFile(path.join(dir, "src", "Billing.test.tsx"), `"billing"`);
    const lint = await lintSource(dir, ["home", "settings", "billing"]);
    expect(lint.hasAnalyticsCalls).toBe(true);
    expect(lint.filesScanned).toBe(2);
    expect(lint.idsNotInSource).toEqual(["settings", "billing"]);
  });
});

describe("manifest flows and settings", () => {
  it("accepts flows over known screens and rejects unknown ones", () => {
    const screens = [{ id: "a", route: "/" }, { id: "b", route: "/b" }];
    expect(screensSchema.safeParse({ screens, flows: [{ id: "f", steps: ["a", "b"] }] }).success).toBe(true);
    const bad = screensSchema.safeParse({ screens, flows: [{ id: "f", steps: ["a", "zzz"] }] });
    expect(bad.success).toBe(false);
    expect(JSON.stringify((bad as { error: unknown }).error)).toContain("unknown screen");
    expect(screensSchema.safeParse({ screens, flows: [{ id: "f", steps: ["a"] }] }).success).toBe(false);
  });

  it("reads the GA4 property id from the environment and requires digits", () => {
    expect(settingsFromEnv({ DQH_GA4_PROPERTY_ID: "123456" }).ga4PropertyId).toBe("123456");
    expect(() => settingsFromEnv({ DQH_GA4_PROPERTY_ID: "G-XYZ" })).toThrow();
  });
});
