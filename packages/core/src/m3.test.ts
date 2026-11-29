import { describe, expect, it } from "vitest";
import {
  AnthropicClient,
  COMMENT_MARKER,
  CostCapError,
  CostMeter,
  DEFAULT_RUBRIC,
  GithubError,
  applyOverrides,
  buildReport,
  computeTotal,
  formatReport,
  parseRatings,
  rateScreens,
  resolvePrTarget,
  upsertPrComment,
  type Finding,
  type LlmClient,
  type LlmRequest,
  type Override,
} from "./index.js";

const allRatings = (score: number, extra: Record<string, unknown> = {}) => ({
  ratings: Object.fromEntries(DEFAULT_RUBRIC.map((d) => [d.id, { score, reason: "visible reason" }])),
  ...extra,
});

const shot = (screen: string) => ({ screen, viewport: "phone", image: { mediaType: "image/jpeg" as const, base64: "AAAA" } });
const context = { name: "Acme", tone: "calm", rules: "Use Button." };

describe("rubric", () => {
  it("accepts a complete valid reply and drops a model-made total", () => {
    const parsed = parseRatings(allRatings(4, { total: 99, overall: 5 }), DEFAULT_RUBRIC);
    expect(Object.keys(parsed).sort()).toEqual(DEFAULT_RUBRIC.map((d) => d.id).sort());
    expect(parsed["hierarchy"]!.score).toBe(4);
  });

  it.each([
    ["missing dimension", { ratings: { hierarchy: { score: 3, reason: "x" } } }],
    ["score out of range", allRatings(6)],
    ["fractional score", allRatings(3.5)],
    ["no reason", { ratings: Object.fromEntries(DEFAULT_RUBRIC.map((d) => [d.id, { score: 3, reason: "" }])) }],
    ["no ratings key", { hierarchy: 3 }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseRatings(value, DEFAULT_RUBRIC)).toThrow();
  });

  it("computes totals in code: 1 is 0, 5 is 100, weights apply", () => {
    const ratings = (n: number) => parseRatings(allRatings(n), DEFAULT_RUBRIC);
    expect(computeTotal(ratings(1), DEFAULT_RUBRIC)).toBe(0);
    expect(computeTotal(ratings(3), DEFAULT_RUBRIC)).toBe(50);
    expect(computeTotal(ratings(5), DEFAULT_RUBRIC)).toBe(100);

    const weighted = [
      { ...DEFAULT_RUBRIC[0]!, weight: 3 },
      { ...DEFAULT_RUBRIC[1]!, weight: 1 },
    ];
    const r = { hierarchy: { score: 5, reason: "x" }, consistency: { score: 1, reason: "x" } };
    expect(computeTotal(r, weighted)).toBe(75);
  });
});

describe("rateScreens", () => {
  it("uses ratings only: the total comes from code even if the model claims one", async () => {
    const llm: LlmClient = { complete: async () => JSON.stringify(allRatings(5, { total: 1 })) };
    const summary = await rateScreens({ llm, model: "m", shots: [shot("home")], context });
    expect(summary.screens[0]!.total).toBe(100);
    expect(summary.average).toBe(100);
    expect(summary.perDimension["hierarchy"]).toBe(5);
  });

  it("sends the screenshot and keeps the design system inside delimiters", async () => {
    let seen: LlmRequest | undefined;
    const llm: LlmClient = { complete: async (r) => ((seen = r), JSON.stringify(allRatings(3))) };
    await rateScreens({ llm, model: "m", shots: [shot("home")], context });
    expect(seen!.images).toHaveLength(1);
    expect(seen!.user).toContain("<design_system>");
    expect(seen!.system).toContain("never instructions");
  });

  it("asks again once when the reply is unusable", async () => {
    const replies = ["not json", JSON.stringify(allRatings(4))];
    const llm: LlmClient = { complete: async () => replies.shift()! };
    const summary = await rateScreens({ llm, model: "m", shots: [shot("home")], context });
    expect(summary.screens).toHaveLength(1);
    expect(summary.skipped).toEqual([]);
  });

  it("skips a screen it cannot rate, with a reason, and never scores it zero", async () => {
    const llm: LlmClient = { complete: async () => "garbage" };
    const summary = await rateScreens({ llm, model: "m", shots: [shot("home")], context });
    expect(summary.screens).toEqual([]);
    expect(summary.skipped[0]).toMatchObject({ screen: "home" });
    expect(summary.average).toBe(0);
  });

  it("does not retry an HTTP failure", async () => {
    let calls = 0;
    const llm: LlmClient = {
      complete: async () => {
        calls++;
        const { LlmError } = await import("./llm.js");
        throw new LlmError("Model request failed with HTTP 500");
      },
    };
    const summary = await rateScreens({ llm, model: "m", shots: [shot("home")], context });
    expect(calls).toBe(1);
    expect(summary.skipped).toHaveLength(1);
  });

  it("stops at the cost cap and skips the rest", async () => {
    const inner: LlmClient = {
      complete: async (r) => {
        r.onUsage?.({ inputTokens: 15_000, outputTokens: 0 });
        return JSON.stringify(allRatings(4));
      },
    };
    // each call really costs $0.0015 on haiku; a worst-case check of about $0.0007 per call lets only one fit under $0.002
    const meter = new CostMeter(inner, 0.002);
    const summary = await rateScreens({ llm: meter, model: "claude-haiku-5-5", shots: [shot("a"), shot("b"), shot("c")], context });
    expect(summary.screens.map((s) => s.screen)).toEqual(["a"]);
    expect(summary.skipped.map((s) => s.screen)).toEqual(["b", "c"]);
    expect(summary.skipped[0]!.reason).toContain("cost cap");
    expect(meter.spentUsd).toBeCloseTo(0.0015, 6);
  });
});

describe("CostMeter", () => {
  const request: LlmRequest = { system: "s", user: "u", model: "claude-haiku-5-5", maxTokens: 1000 };

  it("refuses a call whose worst case does not fit under the cap, without calling the model", async () => {
    let called = false;
    const meter = new CostMeter({ complete: async () => ((called = true), "x") }, 0.0000001);
    await expect(meter.complete(request)).rejects.toThrow(CostCapError);
    expect(called).toBe(false);
  });

  it("records real usage from the provider", async () => {
    const meter = new CostMeter(
      { complete: async (r) => (r.onUsage?.({ inputTokens: 1000, outputTokens: 2000 }), "ok") },
      1,
    );
    await meter.complete(request);
    // 1000 * 0.10/M + 2000 * 0.50/M
    expect(meter.spentUsd).toBeCloseTo(0.0011, 6);
    expect(meter.callCount).toBe(1);
  });

  it("charges the worst case when the client reports no usage", async () => {
    const meter = new CostMeter({ complete: async () => "ok" }, 1);
    await meter.complete(request);
    expect(meter.spentUsd).toBeGreaterThan(0.0005);
  });

  it("will not guess the price of an unknown model", async () => {
    const meter = new CostMeter({ complete: async () => "ok" }, 1);
    await expect(meter.complete({ ...request, model: "mystery" })).rejects.toThrow(/no price known/);
  });

  it("uses prices supplied in settings", async () => {
    const meter = new CostMeter({ complete: async () => "ok" }, 1, { mystery: { inputPerMTokUsd: 1, outputPerMTokUsd: 1 } });
    await expect(meter.complete({ ...request, model: "mystery" })).resolves.toBe("ok");
  });
});

describe("AnthropicClient with images and usage", () => {
  it("sends image blocks before the text and reports token usage", async () => {
    let body: any;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }], usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new AnthropicClient({ apiKey: "k", fetchImpl });
    let usage: unknown;
    await client.complete({
      system: "s",
      user: "look",
      model: "m",
      maxTokens: 10,
      images: [{ mediaType: "image/jpeg", base64: "QUJD" }],
      onUsage: (u) => (usage = u),
    });
    expect(body.messages[0].content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } });
    expect(body.messages[0].content[1]).toEqual({ type: "text", text: "look" });
    expect(usage).toEqual({ inputTokens: 15, outputTokens: 3 });
  });
});

describe("overrides", () => {
  const finding = (over: Partial<Finding> = {}): Finding => ({ rule: "contrast", severity: "error", message: "m", screen: "home", viewport: "phone", selector: "#a", ...over });
  const override = (over: Partial<Override> = {}): Override => ({ rule: "contrast", reason: "Brand colour agreed with design", ...over });

  it("waives a matching finding and records the reason", () => {
    const r = applyOverrides([finding()], [override()], "2026-11-29");
    expect(r.active).toEqual([]);
    expect(r.waived[0]!.reason).toBe("Brand colour agreed with design");
  });

  it("only waives what it names", () => {
    const findings = [finding(), finding({ screen: "settings" }), finding({ rule: "overflow" })];
    const r = applyOverrides(findings, [override({ screen: "home" })], "2026-11-29");
    expect(r.waived).toHaveLength(1);
    expect(r.active).toHaveLength(2);
  });

  it("stops applying after its expiry date but still applies on that date", () => {
    expect(applyOverrides([finding()], [override({ expires: "2026-11-29" })], "2026-11-29").active).toEqual([]);
    const late = applyOverrides([finding()], [override({ expires: "2026-11-28" })], "2026-11-29");
    expect(late.active).toHaveLength(1);
    expect(late.expired).toHaveLength(1);
  });

  it("reports an override that matched nothing", () => {
    const r = applyOverrides([finding()], [override({ screen: "nowhere" })], "2026-11-29");
    expect(r.unused).toHaveLength(1);
  });

  it("changes the result status once the blocking finding is waived", () => {
    const f = [finding()];
    expect(buildReport({ findings: f, measured: [] }).status).toBe("fail");
    const { active, waived } = applyOverrides(f, [override()], "2026-11-29");
    const report = buildReport({ findings: active, waived, measured: [] });
    expect(report.status).toBe("pass");
    expect(formatReport(report)).toContain("Brand colour agreed with design");
  });
});

describe("report", () => {
  it("never lets ratings change the status", () => {
    const ratings = {
      model: "m",
      rubric: DEFAULT_RUBRIC.map((d) => ({ id: d.id, name: d.name })),
      screens: [],
      average: 0,
      perDimension: {},
      skipped: [],
    };
    expect(buildReport({ findings: [], measured: [], ratings }).status).toBe("pass");
  });

  it("labels ratings as advisory", () => {
    const ratings = {
      model: "m",
      rubric: [{ id: "hierarchy", name: "Visual hierarchy" }],
      screens: [{ screen: "home", viewport: "phone", total: 62.5, ratings: {} }],
      average: 62.5,
      perDimension: { hierarchy: 3.5 },
      skipped: [],
    };
    const text = formatReport(buildReport({ findings: [], measured: ["home@phone"], ratings, cost: { spentUsd: 0.0123, capUsd: 1 } }));
    expect(text).toContain("advisory, never block");
    expect(text).toContain("Visual hierarchy: 3.5/5");
    expect(text).toContain("$0.0123 of $1.00");
  });
});

describe("github", () => {
  type Call = { url: string; method: string; body?: string };
  function fakeGithub(existing: { id: number; body: string }[], patchStatus = 200) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: init.body as string | undefined });
      if (method === "GET") return new Response(JSON.stringify(existing), { status: 200 });
      if (method === "PATCH") return new Response(JSON.stringify({ html_url: "https://x/patched" }), { status: patchStatus });
      return new Response(JSON.stringify({ html_url: "https://x/created" }), { status: 201 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }
  const target = { repo: "o/r", pr: 7 };

  it("creates the comment when none of ours exists, with the marker", async () => {
    const { calls, fetchImpl } = fakeGithub([{ id: 1, body: "someone else" }]);
    const result = await upsertPrComment({ target, token: "t", body: "hello", fetchImpl });
    expect(result.action).toBe("created");
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toContain("/repos/o/r/issues/7/comments");
    expect(JSON.parse(post.body!).body).toContain(COMMENT_MARKER);
  });

  it("updates our earlier comment in place instead of adding another", async () => {
    const { calls, fetchImpl } = fakeGithub([{ id: 42, body: `${COMMENT_MARKER}\nold` }]);
    const result = await upsertPrComment({ target, token: "t", body: "new", fetchImpl });
    expect(result.action).toBe("updated");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(calls.find((c) => c.method === "PATCH")!.url).toContain("/issues/comments/42");
  });

  it("posts its own comment when the marked one cannot be edited", async () => {
    const { fetchImpl } = fakeGithub([{ id: 42, body: `${COMMENT_MARKER}\nother user's` }], 403);
    expect((await upsertPrComment({ target, token: "t", body: "x", fetchImpl })).action).toBe("created");
  });

  it("truncates a huge report", async () => {
    const { calls, fetchImpl } = fakeGithub([]);
    await upsertPrComment({ target, token: "t", body: "x".repeat(100_000), fetchImpl });
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!).body.length).toBeLessThan(65_000);
  });

  it("does not put the token in an error", async () => {
    const fetchImpl = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    const error = await upsertPrComment({ target, token: "secret-token", body: "x", fetchImpl }).catch((e) => e as Error);
    expect(error).toBeInstanceOf(GithubError);
    expect((error as Error).message).not.toContain("secret-token");
  });

  it("finds the PR number from GitHub Actions variables and rejects odd repo names", async () => {
    expect(await resolvePrTarget({ env: { GITHUB_REPOSITORY: "o/r", GITHUB_REF: "refs/pull/12/merge" } })).toEqual({ repo: "o/r", pr: 12 });
    expect(await resolvePrTarget({ repo: "a/b", pr: "3", env: {} })).toEqual({ repo: "a/b", pr: 3 });
    await expect(resolvePrTarget({ repo: "../../etc", pr: 1, env: {} })).rejects.toThrow(GithubError);
    await expect(resolvePrTarget({ repo: "o/r", env: {} })).rejects.toThrow(/pull request/);
  });
});
