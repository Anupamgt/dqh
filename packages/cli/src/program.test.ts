import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDesignSystem, starterDesignSystem, writeDesignSystem, type LlmClient } from "@dqh/core";
import { run } from "./program.js";

async function invoke(argv: string[], cwd?: string, env: Record<string, string> = {}) {
  const dir = cwd ?? (await mkdtemp(path.join(tmpdir(), "dqh-cli-")));
  const home = await mkdtemp(path.join(tmpdir(), "dqh-home-"));
  let out = "";
  let err = "";
  const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), cwd: dir, env, home });
  return { code, out, err, dir };
}

describe("dqh config", () => {
  it("prints defaults with their source", async () => {
    const { code, out } = await invoke(["config"]);
    expect(code).toBe(0);
    expect(out).toMatch(/mode\s+standard\s+\(default\)/);
  });

  it("applies flags over everything else", async () => {
    const { out } = await invoke(["config", "--mode", "deep", "--max-iterations", "2", "--json"], undefined, {
      DQH_MAX_ITERATIONS: "9",
    });
    const parsed = JSON.parse(out);
    expect(parsed.settings.maxIterations).toBe(2);
    expect(parsed.provenance.maxIterations).toBe("flags");
    expect(parsed.settings.effort).toBe("high");
  });

  it("fails on an invalid mode", async () => {
    const { code, err } = await invoke(["config", "--mode", "turbo"]);
    expect(code).toBe(1);
    expect(err).toContain("error");
  });
});

describe("dqh validate", () => {
  it("accepts a valid design system", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-cli-"));
    const ds = path.join(dir, "design-system");
    await mkdir(ds);
    await writeFile(path.join(ds, "system.json"), JSON.stringify({ name: "Acme", version: "1.0.0" }));
    await writeFile(
      path.join(ds, "tokens.json"),
      JSON.stringify({
        colors: { primary: "#000000" },
        spacing: { sm: 8 },
        typography: { fontFamilies: { body: "Inter" }, scale: { body: { sizePx: 16, lineHeight: 24 } } },
      }),
    );
    const { code, out } = await invoke(["validate"], dir);
    expect(code).toBe(0);
    expect(out).toContain("OK: Acme 1.0.0");
  });

  it("reports a missing directory", async () => {
    const { code, err } = await invoke(["validate", "nope"]);
    expect(code).toBe(1);
    expect(err).toContain("missing");
  });
});

describe("dqh init", () => {
  const scripted = (answers: string[]) => {
    const asked: string[] = [];
    return { asked, ask: async (q: string) => (asked.push(q), answers.shift() ?? "") };
  };

  it("builds an offline starter from --primary and saves it", async () => {
    const { code, out, dir } = await invoke(["init", "--name", "Acme", "--primary", "#0f766e", "--offline", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain("Saved 4 files");
    expect(out).toContain("Contrast: 6/6 pairs pass");
    const ds = await loadDesignSystem(path.join(dir, "design-system"));
    expect(ds.system.name).toBe("Acme");
    expect(ds.tokens.colors["primary"]).toBe("#0f766e");
  });

  it("falls back to the starter and says so when no model is available", async () => {
    const { code, out } = await invoke(["init", "--name", "Acme", "--yes"]);
    expect(code).toBe(0);
    expect(out).toContain("No model available");
  });

  it("refuses to overwrite without --force", async () => {
    const first = await invoke(["init", "--name", "A", "--offline", "--yes"]);
    const second = await invoke(["init", "--name", "B", "--offline", "--yes"], first.dir);
    expect(second.code).toBe(1);
    expect(second.err).toContain("already exists");
    const third = await invoke(["init", "--name", "B", "--offline", "--yes", "--force"], first.dir);
    expect(third.code).toBe(0);
  });

  it("proposes with a model, steers once, then accepts", async () => {
    const base = starterDesignSystem({ name: "Acme", primary: "#0f766e" });
    const steered = JSON.parse(JSON.stringify(base));
    steered.tokens.radius.md = 12;
    const replies = [JSON.stringify(base), JSON.stringify(steered)];
    const llm = { complete: async () => replies.shift()! };
    const { ask, asked } = scripted(["Acme", "calm clinic app", "rounder corners", ""]);

    const dir = await mkdtemp(path.join(tmpdir(), "dqh-cli-"));
    let out = "";
    const code = await run(["init"], { out: (t) => (out += t), err: () => {}, cwd: dir, env: {}, home: dir, ask, llm });
    expect(code).toBe(0);
    expect(asked.some((q) => q.startsWith("Steer"))).toBe(true);
    const ds = await loadDesignSystem(path.join(dir, "design-system"));
    expect(ds.tokens.radius["md"]).toBe(12);
  });

  it("reports a model failure as an error", async () => {
    const llm = { complete: async () => "garbage" };
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-cli-"));
    let err = "";
    const code = await run(["init", "--name", "A", "--brief", "x", "--yes"], {
      out: () => {},
      err: (t) => (err += t),
      cwd: dir,
      env: {},
      home: dir,
      llm,
    });
    expect(code).toBe(1);
    expect(err).toContain("error:");
  });
});

describe("dqh check", () => {
  const components = { components: { Button: { import: "@/ui/button", replaces: ["button"] } } };

  async function projectWithDesignSystem(screens?: { id: string; route: string }[]): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-check-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), {
      components,
      screens: screens ? { screens } : undefined,
      preview: false,
    });
    return dir;
  }

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });

  it("needs something to check", async () => {
    const dir = await projectWithDesignSystem();
    const { code, err } = await invoke(["check"], dir);
    expect(code).toBe(1);
    expect(err).toContain("nothing to check");
  });

  it("blocks added hand-built elements and passes design-system ones, using the git diff", async () => {
    const dir = await projectWithDesignSystem();
    git(dir, "init", "-q", "-b", "main");
    await mkdir(path.join(dir, "src"));
    const page = (body: string) => `export const Page = () => (\n  <div>\n${body}\n  </div>\n);\n`;
    await writeFile(path.join(dir, "src", "Page.tsx"), page("    <button>Old</button>"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");

    git(dir, "switch", "-q", "-c", "feature");
    await writeFile(path.join(dir, "src", "Page.tsx"), page("    <button>Old</button>\n    <button>New</button>\n    <Button>Fine</Button>"));
    git(dir, "commit", "-q", "-am", "feature");

    const failing = await invoke(["check", "--base", "main", "--json"], dir);
    expect(failing.code).toBe(1);
    const report = JSON.parse(failing.out);
    expect(report.status).toBe("fail");
    expect(report.coverage).toMatchObject({ designSystem: 1, native: 1, status: "fail" });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ rule: "system-coverage", file: "src/Page.tsx", line: 4 });

    await writeFile(path.join(dir, "src", "Page.tsx"), page("    <button>Old</button>\n    <Button>Fine</Button>"));
    git(dir, "commit", "-q", "-am", "fix");
    const passing = await invoke(["check", "--base", "main"], dir);
    expect(passing.code).toBe(0);
    expect(passing.out).toContain("Design check: Pass");
  });

  it("is neutral, not a failure, when the base ref does not exist", async () => {
    const dir = await projectWithDesignSystem();
    git(dir, "init", "-q", "-b", "main");
    const { code, out } = await invoke(["check", "--base", "no-such-ref"], dir);
    expect(code).toBe(3);
    expect(out).toContain("Neutral");
  });

  describe("against a served page", () => {
    let server: Server;
    let base: string;
    const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>T</title>`;
    const pages: Record<string, string> = {
      "/good": `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;color:#111827;background:#fff"><main><h1>Hi</h1><button style="min-width:44px;min-height:44px">Go</button></main></body></html>`,
      "/bad": `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;background:#fff"><main><h1>Hi</h1><p style="color:#cccccc">faint text</p></main></body></html>`,
    };
    beforeAll(async () => {
      server = createServer((req, res) => {
        const html = pages[req.url ?? ""];
        if (!html) return void res.writeHead(404).end();
        res.writeHead(200, { "content-type": "text/html" }).end(html);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

    it("passes a clean page (exit 0)", async () => {
      const dir = await projectWithDesignSystem([{ id: "good", route: "/good" }]);
      const { code, out } = await invoke(["check", "--url", base], dir);
      expect(out).toContain("Design check: Pass");
      expect(out).toContain("good@phone");
      expect(code).toBe(0);
    }, 60_000);

    it("fails a page with low-contrast text (exit 1) and writes the JSON report", async () => {
      const dir = await projectWithDesignSystem([{ id: "bad", route: "/bad" }]);
      const { code, out } = await invoke(["check", "--url", base, "--out", "report.json"], dir);
      expect(code).toBe(1);
      expect(out).toContain("[contrast]");
      const saved = JSON.parse(await readFile(path.join(dir, "report.json"), "utf8"));
      expect(saved.status).toBe("fail");
    }, 60_000);

    it("is neutral when the page cannot be reached (exit 3)", async () => {
      const dir = await projectWithDesignSystem([{ id: "good", route: "/good" }]);
      const { code, out } = await invoke(["check", "--url", "http://127.0.0.1:9"], dir);
      expect(code).toBe(3);
      expect(out).toContain("Could not load");
    }, 60_000);
  });
});

describe("dqh analytics", () => {
  const screens = {
    screens: [
      { id: "land", route: "/" },
      { id: "form", route: "/form" },
      { id: "done", route: "/done" },
    ],
    flows: [{ id: "signup", steps: ["land", "form", "done"] }],
  };

  async function project(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-an-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), { screens, preview: false });
    return dir;
  }

  async function analytics(dir: string, argv: string[], env: Record<string, string> = {}, fetchImpl?: typeof fetch) {
    let out = "";
    let err = "";
    const code = await run(["analytics", ...argv], { out: (t) => (out += t), err: (t) => (err += t), cwd: dir, env, home: dir, fetchImpl });
    return { code, out, err };
  }

  it("reads a stats file, ranks by users lost and flags the unknown id", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "stats.csv"), "screen,views,users\nland,2000,1000\nform,700,400\ndone,300,300\ntypo,3,2\n");
    const { code, out } = await analytics(dir, ["--from", "stats.csv"]);
    expect(code).toBe(0);
    expect(out).toContain("1. form: 400 users");
    expect(out).toContain("600 users lost");
    expect(out).toContain("typo (3)");
    expect(out).toContain("not in screens.json");
  });

  it("puts design scores from a review report beside usage", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "stats.json"), JSON.stringify([{ screen: "land", users: 1000 }, { screen: "form", users: 400 }]));
    await writeFile(
      path.join(dir, "report.json"),
      JSON.stringify({ ratings: { screens: [{ screen: "form", viewport: "phone", total: 42 }] }, findings: [{ screen: "form", severity: "error" }] }),
    );
    const { out } = await analytics(dir, ["--from", "stats.json", "--design-report", "report.json"]);
    expect(out).toContain("design 42/100");
    expect(out).toContain("1 blocking finding");
    expect(out).toContain("no link");
  });

  it("reads GA4 with a bearer token from the environment and does not print it", async () => {
    const dir = await project();
    let auth = "";
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      auth = (init.headers as Record<string, string>)["authorization"] ?? "";
      const rows = [["land", "10", "100", "1", "5"], ["form", "5", "40", "1", "5"]].map(([d, v, u, s, e]) => ({
        dimensionValues: [{ value: d }],
        metricValues: [v, u, s, e].map((value) => ({ value })),
      }));
      return new Response(JSON.stringify({ rows, rowCount: 2 }), { status: 200 });
    }) as unknown as typeof fetch;
    const { code, out, err } = await analytics(dir, ["--ga4-property", "42", "--days", "7"], { GOOGLE_ACCESS_TOKEN: "tok-123" }, fetchImpl);
    expect(code).toBe(0);
    expect(auth).toBe("Bearer tok-123");
    expect(out).toContain("last 7 days");
    expect(out + err).not.toContain("tok-123");
  });

  it("explains what is missing instead of guessing", async () => {
    const dir = await project();
    const noProperty = await analytics(dir, [], { GOOGLE_ACCESS_TOKEN: "t" });
    expect(noProperty.code).toBe(1);
    expect(noProperty.err).toContain("ga4-property");
    const noToken = await analytics(dir, ["--ga4-property", "1"]);
    expect(noToken.code).toBe(1);
    expect(noToken.err).toContain("GOOGLE_ACCESS_TOKEN");
  });

  it("reports an API failure as an error", async () => {
    const dir = await project();
    const fetchImpl = (async () => new Response(JSON.stringify({ error: { message: "denied" } }), { status: 403 })) as unknown as typeof fetch;
    const { code, err } = await analytics(dir, ["--ga4-property", "1"], { GOOGLE_ACCESS_TOKEN: "t" }, fetchImpl);
    expect(code).toBe(1);
    expect(err).toContain("HTTP 403");
  });

  it("scans source for screen ids when asked", async () => {
    const dir = await project();
    await mkdir(path.join(dir, "src"));
    await writeFile(path.join(dir, "src", "a.tsx"), `gtag('event','screen_view',{screen_id:'land'})`);
    await writeFile(path.join(dir, "stats.json"), JSON.stringify([{ screen: "land", users: 5 }]));
    const { out } = await analytics(dir, ["--from", "stats.json", "--src", "src"]);
    expect(out).toContain("never appear as text in the source: form, done");
  });

  it("writes JSON when asked", async () => {
    const dir = await project();
    await writeFile(path.join(dir, "stats.json"), JSON.stringify([{ screen: "land", users: 5 }]));
    const { out } = await analytics(dir, ["--from", "stats.json", "--json"]);
    const parsed = JSON.parse(out);
    expect(parsed.priority.rows).toHaveLength(3);
    expect(parsed.lint.silent).toEqual(["form", "done"]);
  });
});

describe("dqh review", () => {
  let server: Server;
  let base: string;
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>T</title>`;
  const pages: Record<string, string> = {
    "/good": `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;color:#111827;background:#fff"><main><h1>Hi</h1><button style="min-width:44px;min-height:44px">Go</button></main></body></html>`,
    "/bad": `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;background:#fff"><main><h1>Hi</h1><p id="faint" style="color:#cccccc">faint text</p></main></body></html>`,
  };
  beforeAll(async () => {
    server = createServer((req, res) => {
      const html = pages[req.url ?? ""];
      if (!html) return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html" }).end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function project(route: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-review-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), {
      screens: { screens: [{ id: "page", route }] },
      preview: false,
    });
    return dir;
  }

  const ratingsReply = (score: number) =>
    JSON.stringify({
      ratings: Object.fromEntries(["hierarchy", "consistency", "spacing", "clarity", "tone"].map((id) => [id, { score, reason: "looks so" }])),
    });

  async function review(dir: string, argv: string[], opts: { llm?: LlmClient; env?: Record<string, string>; fetchImpl?: typeof fetch; today?: string } = {}) {
    let out = "";
    let err = "";
    const code = await run(["review", ...argv], {
      out: (t) => (out += t),
      err: (t) => (err += t),
      cwd: dir,
      env: opts.env ?? {},
      home: dir,
      llm: opts.llm,
      fetchImpl: opts.fetchImpl,
      today: opts.today,
    });
    return { code, out, err };
  }

  it("skips ratings, says why, and still reports the measured result when there is no model", async () => {
    const dir = await project("/good");
    const { code, out } = await review(dir, ["--url", base]);
    expect(code).toBe(0);
    expect(out).toContain("Design check: Pass");
    expect(out).toContain("Ratings skipped: no model available");
  }, 90_000);

  it("adds advisory ratings and a cost line, with totals computed by code", async () => {
    const dir = await project("/good");
    const llm: LlmClient = { complete: async () => ratingsReply(5) };
    const { code, out } = await review(dir, ["--url", base, "--json"], { llm });
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.ratings.average).toBe(100);
    expect(report.ratings.screens).toHaveLength(2);
    expect(report.cost.spentUsd).toBeGreaterThan(0);
    expect(report.cost.capUsd).toBe(1);
  }, 90_000);

  it("low ratings never block a page that measures clean", async () => {
    const dir = await project("/good");
    const { code, out } = await review(dir, ["--url", base], { llm: { complete: async () => ratingsReply(1) } });
    expect(code).toBe(0);
    expect(out).toContain("advisory, never block");
  }, 90_000);

  it("skips unratable screens instead of failing, and notes it", async () => {
    const dir = await project("/good");
    const { code, out } = await review(dir, ["--url", base], { llm: { complete: async () => "garbage" } });
    expect(code).toBe(0);
    expect(out).toContain("not rated");
  }, 90_000);

  it("stops spending at the cost cap", async () => {
    const dir = await project("/good");
    const { code, out } = await review(dir, ["--url", base, "--cost-cap", "0.000001"], { llm: { complete: async () => ratingsReply(4) } });
    expect(code).toBe(0);
    expect(out).toContain("cost cap");
    expect(out).toContain("not rated");
  }, 90_000);

  it("--no-ratings never calls the model", async () => {
    const dir = await project("/good");
    let calls = 0;
    const { code } = await review(dir, ["--url", base, "--no-ratings"], { llm: { complete: async () => (calls++, ratingsReply(4)) } });
    expect(code).toBe(0);
    expect(calls).toBe(0);
  }, 90_000);

  it("an override with a reason waives a blocking finding, and the waiver is shown", async () => {
    const dir = await project("/bad");
    const before = await review(dir, ["--url", base, "--no-ratings"]);
    expect(before.code).toBe(1);

    await writeFile(
      path.join(dir, "dqh.overrides.json"),
      JSON.stringify({ overrides: [{ rule: "contrast", selector: "#faint", reason: "Decorative caption, agreed with design" }] }),
    );
    const after = await review(dir, ["--url", base, "--no-ratings"]);
    expect(after.code).toBe(0);
    expect(after.out).toContain("Waived by override");
    expect(after.out).toContain("Decorative caption, agreed with design");
  }, 90_000);

  it("rejects an override without a real reason", async () => {
    const dir = await project("/good");
    await writeFile(path.join(dir, "dqh.overrides.json"), JSON.stringify({ overrides: [{ rule: "contrast", reason: "ok" }] }));
    const { code, err } = await review(dir, ["--url", base, "--no-ratings"]);
    expect(code).toBe(1);
    expect(err).toContain("reason");
  }, 90_000);

  it("ignores an expired override and says so", async () => {
    const dir = await project("/bad");
    await writeFile(
      path.join(dir, "dqh.overrides.json"),
      JSON.stringify({ overrides: [{ rule: "contrast", reason: "Temporary, until the redesign", expires: "2026-01-01" }] }),
    );
    const { code, out } = await review(dir, ["--url", base, "--no-ratings"], { today: "2026-11-29" });
    expect(code).toBe(1);
    expect(out).toContain("expired on 2026-01-01");
  }, 90_000);

  describe("--comment", () => {
    const env = { GITHUB_TOKEN: "tok", GITHUB_REPOSITORY: "o/r" };
    const github = (opts: { failPost?: boolean } = {}) => {
      const calls: { method: string; url: string; body?: string }[] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        const method = init.method ?? "GET";
        calls.push({ method, url, body: init.body as string | undefined });
        if (method === "GET") return new Response("[]", { status: 200 });
        if (opts.failPost) return new Response("{}", { status: 500 });
        return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/9#c1" }), { status: 201 });
      }) as unknown as typeof fetch;
      return { calls, fetchImpl };
    };

    it("posts the report to the pull request", async () => {
      const dir = await project("/good");
      const { calls, fetchImpl } = github();
      const { code, out } = await review(dir, ["--url", base, "--no-ratings", "--comment", "--pr", "9"], { env, fetchImpl });
      expect(code).toBe(0);
      expect(out).toContain("Comment created on o/r#9");
      expect(JSON.parse(calls.find((c) => c.method === "POST")!.body!).body).toContain("Design check: Pass");
    }, 90_000);

    it("a failed post is a warning and never changes the result", async () => {
      const dir = await project("/good");
      const { fetchImpl } = github({ failPost: true });
      const { code, err } = await review(dir, ["--url", base, "--no-ratings", "--comment", "--pr", "9"], { env, fetchImpl });
      expect(code).toBe(0);
      expect(err).toContain("could not post the PR comment");
    }, 90_000);

    it("warns, rather than failing, when there is no token", async () => {
      const dir = await project("/good");
      const { code, err } = await review(dir, ["--url", base, "--no-ratings", "--comment", "--pr", "9"], { env: {} });
      expect(code).toBe(0);
      expect(err).toContain("GITHUB_TOKEN");
    }, 90_000);
  });
});
