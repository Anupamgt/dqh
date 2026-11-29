import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDesignSystem, starterDesignSystem, writeDesignSystem, type LlmClient } from "@dqh/core";
import { run, type Io } from "./program.js";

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

describe("dqh loop", () => {
  let server: Server;
  let base: string;
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>T</title>`;
  const page = (body: string) => `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;background:#fff;color:#111827"><main><h1>Hi</h1>${body}</main></body></html>`;
  const GOOD = page(`<p>fine text</p>`);
  const BAD_A = page(`<p id="a" style="color:#cccccc">faint</p>`);
  const BAD_B = page(`<p id="b" style="color:#cccccc">faint</p>`);
  const pages: Record<string, string> = {};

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

  const components = { components: { Button: { import: "@/ui/button", replaces: ["button"] } } };

  async function project(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-loop-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), {
      components,
      screens: { screens: [{ id: "page", route: "/page" }] },
      preview: false,
    });
    // one viewport keeps these browser tests quick
    await writeFile(path.join(dir, "dqh.config.json"), JSON.stringify({ viewports: [{ name: "phone", width: 390, height: 844 }] }));
    return dir;
  }

  async function loop(dir: string, argv: string[], opts: { exec?: Io["exec"]; llm?: LlmClient } = {}) {
    let out = "";
    let err = "";
    const code = await run(["loop", ...argv], { out: (t) => (out += t), err: (t) => (err += t), cwd: dir, env: {}, home: dir, exec: opts.exec, llm: opts.llm });
    return { code, out, err };
  }
  const readState = async (dir: string) => JSON.parse(await readFile(path.join(dir, ".dqh", "loop.json"), "utf8"));

  it("hands back a fix list, then passes once the page is fixed, then refuses to go on", async () => {
    pages["/page"] = BAD_A;
    const dir = await project();
    const first = await loop(dir, ["--url", base]);
    expect(first.code).toBe(2);
    expect(first.out).toContain("Result: FAIL, 1 blocking finding");
    expect(first.out).toContain("[contrast]");
    expect(first.out).toContain("how:");
    expect(first.out).toContain("then run `dqh loop` again");

    pages["/page"] = GOOD;
    const second = await loop(dir, ["--url", base]);
    expect(second.code).toBe(0);
    expect(second.out).toContain("Result: PASS");
    expect((await readState(dir)).finished).toMatchObject({ reason: "passed", round: 1 });

    const third = await loop(dir, ["--url", base]);
    expect(third.code).toBe(1);
    expect(third.err).toContain("already ended");
    const restarted = await loop(dir, ["--url", base, "--restart"]);
    expect(restarted.code).toBe(0);
  }, 120_000);

  it("keeps the caps it started with, even if later runs pass bigger ones", async () => {
    pages["/page"] = BAD_A;
    const dir = await project();
    expect((await loop(dir, ["--url", base, "--max-iterations", "1"])).code).toBe(2);
    pages["/page"] = BAD_B;
    const second = await loop(dir, ["--url", base, "--max-iterations", "9"]);
    expect(second.code).toBe(4);
    expect(second.out).toContain("STOPPED");
    expect(second.out).toContain("maxIterations are used up");
    expect((await readState(dir)).maxIterations).toBe(1);
  }, 120_000);

  it("stops when a fix attempt changed nothing", async () => {
    pages["/page"] = BAD_A;
    const dir = await project();
    await loop(dir, ["--url", base]);
    const second = await loop(dir, ["--url", base]);
    expect(second.code).toBe(4);
    expect(second.out).toContain("did not fix or change any blocking finding");
  }, 120_000);

  it("refuses a single-pass mode and says what to do", async () => {
    const dir = await project();
    const { code, err } = await loop(dir, ["--url", base, "--mode", "fast"]);
    expect(code).toBe(1);
    expect(err).toContain("nothing to loop");
  });

  it("treats an unreachable page as could-not-check: no fix attempt used, loop still open", async () => {
    const dir = await project();
    const first = await loop(dir, ["--url", "http://127.0.0.1:9"]);
    expect(first.code).toBe(3);
    expect(first.out).toContain("COULD NOT CHECK");
    expect((await readState(dir)).rounds).toHaveLength(0);
    expect((await readState(dir)).finished).toBeUndefined();
    pages["/page"] = GOOD;
    expect((await loop(dir, ["--url", base])).code).toBe(0);
  }, 120_000);

  describe("with --run", () => {
    it("runs the command between checks with the fix list, until the page passes", async () => {
      pages["/page"] = BAD_A;
      const dir = await project();
      const seen: { command: string; brief: string; round: string }[] = [];
      const exec: Io["exec"] = async (command, env) => {
        seen.push({ command, brief: await readFile(env["DQH_BRIEF"]!, "utf8"), round: env["DQH_ROUND"]! });
        pages["/page"] = GOOD;
        return 0;
      };
      const { code, out } = await loop(dir, ["--url", base, "--run", "my-agent"], { exec });
      expect(code).toBe(0);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ command: "my-agent", round: "1" });
      expect(seen[0]!.brief).toContain("[contrast]");
      expect(seen[0]!.brief).toContain("do not run it yourself");
      expect(out).toContain("Result: PASS");
    }, 120_000);

    it("stops at once when the command changes nothing", async () => {
      pages["/page"] = BAD_A;
      const dir = await project();
      let calls = 0;
      const { code, out } = await loop(dir, ["--url", base, "--run", "x", "--max-iterations", "5"], { exec: async () => (calls++, 0) });
      expect(code).toBe(4);
      expect(calls).toBe(1);
      expect(out).toContain("did not fix or change any blocking finding");
    }, 120_000);

    it("stops and says so when the command fails", async () => {
      pages["/page"] = BAD_A;
      const dir = await project();
      const { code, out } = await loop(dir, ["--url", base, "--run", "x"], { exec: async () => 7 });
      expect(code).toBe(4);
      expect(out).toContain("the fix command failed (exit code 7)");
      expect((await readState(dir)).finished.reason).toBe("agent-failed");
    }, 120_000);

    it("flags a pass that came from a new waiver instead of a fix", async () => {
      pages["/page"] = BAD_A;
      const dir = await project();
      const exec: Io["exec"] = async () => {
        await writeFile(
          path.join(dir, "dqh.overrides.json"),
          JSON.stringify({ overrides: [{ rule: "contrast", reason: "accepted for the legacy banner" }] }),
        );
        return 0;
      };
      const { code, out } = await loop(dir, ["--url", base, "--run", "x"], { exec });
      expect(code).toBe(0);
      expect(out).toContain("REVIEW: overrides changed");
      expect(out).toContain("changed rules or waivers");
    }, 120_000);
  });

  it("asks for ratings only on the last check, and they never change the result", async () => {
    pages["/page"] = BAD_A;
    const dir = await project();
    let calls = 0;
    const llm: LlmClient = {
      complete: async () => {
        calls++;
        return JSON.stringify({
          ratings: Object.fromEntries(["hierarchy", "consistency", "spacing", "clarity", "tone"].map((id) => [id, { score: 1, reason: "meh" }])),
        });
      },
    };
    const first = await loop(dir, ["--url", base, "--ratings"], { llm });
    expect(first.code).toBe(2);
    expect(calls).toBe(0);
    expect(first.out).not.toContain("Ratings");

    pages["/page"] = GOOD;
    const second = await loop(dir, ["--url", base, "--ratings"], { llm });
    expect(second.code).toBe(0);
    expect(calls).toBeGreaterThan(0);
    expect(second.out).toContain("advisory, never block");
    expect((await readState(dir)).spentUsd).toBeGreaterThan(0);
  }, 120_000);

  describe("added code in the working tree", () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });

    it("sees uncommitted edits and new untracked files, which a committed-only diff would miss", async () => {
      const dir = await project();
      git(dir, "init", "-q", "-b", "main");
      await mkdir(path.join(dir, "src"));
      await writeFile(path.join(dir, "src", "Page.tsx"), `export const Page = () => (\n  <div>\n    <button>Old</button>\n  </div>\n);\n`);
      await writeFile(path.join(dir, ".gitignore"), ".dqh/\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "base");

      await writeFile(path.join(dir, "src", "Page.tsx"), `export const Page = () => (\n  <div>\n    <button>Old</button>\n    <button>New</button>\n  </div>\n);\n`);
      await writeFile(path.join(dir, "src", "Extra.tsx"), `export const Extra = () => <button>Hand built</button>;\n`);

      const first = await loop(dir, ["--base", "main"]);
      expect(first.code).toBe(2);
      expect(first.out).toContain("src/Page.tsx:4");
      expect(first.out).toContain("src/Extra.tsx");

      await writeFile(path.join(dir, "src", "Page.tsx"), `export const Page = () => (\n  <div>\n    <button>Old</button>\n    <Button>New</Button>\n  </div>\n);\n`);
      await writeFile(path.join(dir, "src", "Extra.tsx"), `export const Extra = () => <Button>Fine</Button>;\n`);
      const second = await loop(dir, ["--base", "main"]);
      expect(second.out).toContain("Result: PASS");
      expect(second.code).toBe(0);
    }, 120_000);
  });
});

describe("dqh capture-set, calibrate and audit", () => {
  const DIMS = ["hierarchy", "consistency", "spacing", "clarity", "tone"];
  const reply = (scores: Partial<Record<string, number>> = {}) =>
    JSON.stringify({ ratings: Object.fromEntries(DIMS.map((id) => [id, { score: scores[id] ?? 3, reason: "r" }])) });

  async function project(items: { id: string; screen: string; labels?: Record<string, number> }[]): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-cal-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), { preview: false });
    await mkdir(path.join(dir, "calibration", "shots"), { recursive: true });
    for (const i of items) await writeFile(path.join(dir, "calibration", "shots", `${i.id}.jpg`), "fakejpeg");
    await writeFile(
      path.join(dir, "calibration", "set.json"),
      JSON.stringify({ version: 1, items: items.map((i) => ({ id: i.id, screen: i.screen, viewport: "phone", image: `shots/${i.id}.jpg`, labels: i.labels })) }),
    );
    return dir;
  }

  async function cmd(dir: string, argv: string[], llm?: LlmClient) {
    let out = "";
    let err = "";
    const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), cwd: dir, env: {}, home: dir, llm });
    return { code, out, err };
  }

  describe("calibrate", () => {
    it("compares the model with your labels and reports cost; unlabelled items are left out", async () => {
      const dir = await project([
        { id: "a", screen: "home", labels: { hierarchy: 3, consistency: 3, spacing: 3, clarity: 3, tone: 3 } },
        { id: "b", screen: "settings", labels: { hierarchy: 1 } },
        { id: "c", screen: "other" },
      ]);
      let calls = 0;
      const llm: LlmClient = { complete: async () => (calls++, reply()) };
      const { code, out } = await cmd(dir, ["calibrate"], llm);
      expect(code).toBe(0);
      expect(calls).toBe(2); // the unlabelled screenshot costs nothing
      expect(out).toContain("2 items compared");
      expect(out).toContain("Directional only");
      expect(out).toContain("Visual hierarchy: OFF");
      expect(out).toContain("Spacing and alignment: CLOSE");
      expect(out).toContain("Not compared: c: no founder labels yet");
      expect(out).toMatch(/Model cost: \$0\.\d+ of \$1\.00 cap/);
    });

    it("says what is missing instead of guessing", async () => {
      const unlabelled = await project([{ id: "a", screen: "home" }]);
      const none = await cmd(unlabelled, ["calibrate"], { complete: async () => reply() });
      expect(none.code).toBe(1);
      expect(none.err).toContain("no screenshot has your ratings yet");

      const labelled = await project([{ id: "a", screen: "home", labels: { hierarchy: 3 } }]);
      const noKey = await cmd(labelled, ["calibrate"]);
      expect(noKey.code).toBe(1);
      expect(noKey.err).toContain("ANTHROPIC_API_KEY");

      const noSet = await cmd(labelled, ["calibrate", "--set", "nope.json"], { complete: async () => reply() });
      expect(noSet.code).toBe(1);
      expect(noSet.err).toContain("capture-set");
    });

    it("never spends past the cost cap and reports what it could not compare", async () => {
      const dir = await project([
        { id: "a", screen: "home", labels: { hierarchy: 3 } },
        { id: "b", screen: "settings", labels: { hierarchy: 3 } },
      ]);
      const { out } = await cmd(dir, ["calibrate", "--cost-cap", "0.001"], { complete: async () => reply() });
      expect(out).toContain("1 item compared");
      expect(out).toContain("Not compared: b: cost cap");
    });
  });

  describe("audit", () => {
    it("rates the same screenshot repeatedly and flags a noisy dimension", async () => {
      const dir = await project([{ id: "a", screen: "home" }]);
      const hierarchy = [2, 4, 2];
      let n = 0;
      const llm: LlmClient = { complete: async () => reply({ hierarchy: hierarchy[n++] }) };
      const { code, out } = await cmd(dir, ["audit", "--runs", "3"], llm);
      expect(code).toBe(0);
      expect(n).toBe(3);
      expect(out).toContain("rated 3 times");
      expect(out).toContain("Visual hierarchy: NOISY");
      expect(out).toContain("Fit with the intended tone: STABLE");
    });

    it("rejects a silly run count", async () => {
      const dir = await project([{ id: "a", screen: "home" }]);
      const { code, err } = await cmd(dir, ["audit", "--runs", "1"], { complete: async () => reply() });
      expect(code).toBe(1);
      expect(err).toContain("--runs");
    });

    it("stops at the cost cap and says there is not enough to measure", async () => {
      const dir = await project([{ id: "a", screen: "home" }]);
      const { code, out } = await cmd(dir, ["audit", "--runs", "4", "--cost-cap", "0.001"], { complete: async () => reply() });
      expect(code).toBe(3);
      expect(out).toContain("Not enough ratings to measure variance");
      expect(out).toContain("Note: Run 2");
    });
  });

  describe("capture-set", () => {
    let server: Server;
    let base: string;
    beforeAll(async () => {
      server = createServer((_req, res) =>
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>T</title></head><body><main><h1>Hi</h1></main></body></html>`),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

    it("saves screenshots and an empty set to rate by hand, and will not overwrite your ratings", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "dqh-cap-"));
      await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), { screens: { screens: [{ id: "home", route: "/" }] }, preview: false });
      await writeFile(path.join(dir, "dqh.config.json"), JSON.stringify({ viewports: [{ name: "phone", width: 390, height: 844 }] }));

      const first = await cmd(dir, ["capture-set", "--url", base]);
      expect(first.code).toBe(0);
      expect(first.out).toContain("Saved 1 screenshots");
      expect(first.out).toContain("hierarchy:");
      expect(first.out).toContain("1 = ");
      const set = JSON.parse(await readFile(path.join(dir, "calibration", "set.json"), "utf8"));
      expect(set.items[0]).toMatchObject({ id: "home-phone", image: "shots/home-phone.jpg", labels: {} });
      const jpeg = await readFile(path.join(dir, "calibration", "shots", "home-phone.jpg"));
      expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);

      const again = await cmd(dir, ["capture-set", "--url", base]);
      expect(again.code).toBe(1);
      expect(again.err).toContain("may hold your ratings");
      expect((await cmd(dir, ["capture-set", "--url", base, "--force"])).code).toBe(0);
    }, 90_000);
  });
});

describe("Vercel previews in GitHub CI", () => {
  const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>T</title>`;
  const GOOD = `<!doctype html><html lang="en"><head>${head}</head><body style="margin:0;color:#111827;background:#fff"><main><h1>Hi</h1><p>fine</p></main></body></html>`;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/gated" && req.headers["x-vercel-protection-bypass"] !== "s3cret-value") return void res.writeHead(401).end("login");
      if (req.url !== "/good" && req.url !== "/gated") return void res.writeHead(404).end();
      res.writeHead(200, { "content-type": "text/html" }).end(GOOD);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function project(route = "/good"): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-vercel-"));
    await writeDesignSystem(path.join(dir, "design-system"), starterDesignSystem({ name: "T" }), { screens: { screens: [{ id: "page", route }] }, preview: false });
    await writeFile(path.join(dir, "dqh.config.json"), JSON.stringify({ viewports: [{ name: "phone", width: 390, height: 844 }] }));
    return dir;
  }

  async function cmd(dir: string, argv: string[], env: Record<string, string> = {}, fetchImpl?: typeof fetch) {
    let out = "";
    let err = "";
    const code = await run(argv, { out: (t) => (out += t), err: (t) => (err += t), cwd: dir, env, home: dir, fetchImpl });
    return { code, out, err };
  }

  async function eventFile(dir: string, over: { state?: string; environment?: string; url?: string } = {}): Promise<string> {
    const file = path.join(dir, "event.json");
    await writeFile(
      file,
      JSON.stringify({
        deployment_status: { state: over.state ?? "success", environment_url: over.url ?? base },
        deployment: { sha: "d".repeat(40), environment: over.environment ?? "Preview" },
      }),
    );
    return file;
  }

  describe("dqh init-ci", () => {
    it("writes the workflow, says what to set up, and will not overwrite it", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "dqh-ci-"));
      const first = await cmd(dir, ["init-ci", "--ref", "abc1234"]);
      expect(first.code).toBe(0);
      const text = await readFile(path.join(dir, ".github", "workflows", "dqh.yml"), "utf8");
      expect(text).toContain("DQH_REF: abc1234");
      expect(first.out).toContain("VERCEL_AUTOMATION_BYPASS_SECRET");
      expect(first.out).not.toContain("Pin --ref");

      const again = await cmd(dir, ["init-ci"]);
      expect(again.code).toBe(1);
      expect(again.err).toContain("already exists");
      const forced = await cmd(dir, ["init-ci", "--force"]);
      expect(forced.code).toBe(0);
      expect(forced.out).toContain("Pin --ref to a commit");
    });

    it("rejects a ref that could inject shell", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "dqh-ci-"));
      const { code, err } = await cmd(dir, ["init-ci", "--ref", "main; echo hi"]);
      expect(code).toBe(1);
      expect(err).toContain("plain branch");
    });
  });

  describe("--from-deployment", () => {
    it("skips production and unfinished deployments without failing", async () => {
      const dir = await project();
      const prod = await cmd(dir, ["check", "--from-deployment"], { GITHUB_EVENT_PATH: await eventFile(dir, { environment: "Production" }) });
      expect(prod.code).toBe(0);
      expect(prod.out).toContain("Skipped:");
      expect(prod.out).toContain("production");
      const pending = await cmd(dir, ["check", "--from-deployment", "--json"], { GITHUB_EVENT_PATH: await eventFile(dir, { state: "pending" }) });
      expect(pending.code).toBe(0);
      expect(JSON.parse(pending.out)).toMatchObject({ status: "skipped" });
    });

    it("explains that it only works inside GitHub Actions, and rejects other events", async () => {
      const dir = await project();
      const outside = await cmd(dir, ["check", "--from-deployment"]);
      expect(outside.code).toBe(1);
      expect(outside.err).toContain("GITHUB_EVENT_PATH");
      const other = path.join(dir, "pr.json");
      await writeFile(other, JSON.stringify({ pull_request: { number: 1 } }));
      const wrong = await cmd(dir, ["check", "--from-deployment"], { GITHUB_EVENT_PATH: other });
      expect(wrong.code).toBe(1);
      expect(wrong.err).toContain("not a deployment_status");
    });

    it("checks the preview URL from the event, and warns rather than fails when no pull request is found", async () => {
      const dir = await project();
      const calls: string[] = [];
      const fetchImpl = (async (url: string) => (calls.push(url), new Response("[]", { status: 200 }))) as unknown as typeof fetch;
      const { code, out, err } = await cmd(
        dir,
        ["check", "--from-deployment"],
        { GITHUB_EVENT_PATH: await eventFile(dir), GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t" },
        fetchImpl,
      );
      expect(code).toBe(0);
      expect(out).toContain("Design check: Pass");
      expect(out).toContain("page@phone");
      expect(calls[0]).toContain(`/repos/o/r/commits/${"d".repeat(40)}/pulls`);
      expect(err).toContain("no open pull request found");
    }, 90_000);

    it("finds the pull request from the commit and posts one comment on it", async () => {
      const dir = await project();
      const posted: { url: string; method: string }[] = [];
      const fetchImpl = (async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? "GET";
        posted.push({ url, method });
        if (url.includes("/commits/")) return new Response(JSON.stringify([{ number: 7, state: "open", base: { ref: "main" } }]), { status: 200 });
        if (method === "GET") return new Response("[]", { status: 200 });
        return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/7#c1" }), { status: 201 });
      }) as unknown as typeof fetch;
      const { code, out } = await cmd(
        dir,
        ["review", "--from-deployment", "--comment"],
        { GITHUB_EVENT_PATH: await eventFile(dir), GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t" },
        fetchImpl,
      );
      expect(code).toBe(0);
      expect(out).toContain("Comment created on o/r#7");
      expect(posted.some((c) => c.method === "POST" && c.url.endsWith("/issues/7/comments"))).toBe(true);
    }, 90_000);
  });

  describe("protected previews", () => {
    it("says what to set when the preview asks for a login", async () => {
      const dir = await project("/gated");
      const { code, out } = await cmd(dir, ["check", "--url", base]);
      expect(code).toBe(3);
      expect(out).toContain("HTTP 401");
      expect(out).toContain("VERCEL_AUTOMATION_BYPASS_SECRET");
    }, 90_000);

    it("uses the Vercel bypass secret from the environment, and never prints it", async () => {
      const dir = await project("/gated");
      const { code, out, err } = await cmd(dir, ["check", "--url", base], { VERCEL_AUTOMATION_BYPASS_SECRET: "s3cret-value" });
      expect(code).toBe(0);
      expect(out).toContain("Design check: Pass");
      expect(out + err).not.toContain("s3cret-value");
    }, 90_000);

    it("takes any header with --header, and rejects a malformed one without echoing it", async () => {
      const dir = await project("/gated");
      const ok = await cmd(dir, ["check", "--url", base, "--header", "x-vercel-protection-bypass: s3cret-value"]);
      expect(ok.code).toBe(0);
      const bad = await cmd(dir, ["check", "--url", base, "--header", "no-colon-s3cret-value"]);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("Name: value");
      expect(bad.err).not.toContain("s3cret-value");
    }, 90_000);
  });
});
