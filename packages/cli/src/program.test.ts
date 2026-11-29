import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadDesignSystem, starterDesignSystem, writeDesignSystem } from "@dqh/core";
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

describe("unfinished commands", () => {
  it.each(["review"])("%s exits with 2 and says it is not implemented", async (name) => {
    const { code, err } = await invoke([name]);
    expect(code).toBe(2);
    expect(err).toContain("not implemented yet");
  });
});
