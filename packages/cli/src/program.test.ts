import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadDesignSystem, starterDesignSystem } from "@dqh/core";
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

describe("unfinished commands", () => {
  it.each(["check", "review"])("%s exits with 2 and says it is not implemented", async (name) => {
    const { code, err } = await invoke([name]);
    expect(code).toBe(2);
    expect(err).toContain("not implemented yet");
  });
});
