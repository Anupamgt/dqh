import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, MODE_PRESETS, loadSettings, resolveSettings, settingsFromEnv } from "./settings.js";

describe("resolveSettings", () => {
  it("defaults to the standard preset", () => {
    const { settings, provenance } = resolveSettings([]);
    expect(settings.mode).toBe("standard");
    expect(settings.maxIterations).toBe(MODE_PRESETS.standard.maxIterations);
    expect(provenance.mode).toBe("default");
    expect(provenance.maxIterations).toBe("default");
  });

  it("applies the preset for the chosen mode", () => {
    const { settings } = resolveSettings([{ source: "flags", values: { mode: "deep" } }]);
    expect(settings).toMatchObject(MODE_PRESETS.deep);
  });

  it("lets explicit values override the mode preset", () => {
    const { settings, provenance } = resolveSettings([
      { source: "project", values: { mode: "deep" } },
      { source: "flags", values: { maxIterations: 2 } },
    ]);
    expect(settings.maxIterations).toBe(2);
    expect(settings.effort).toBe(MODE_PRESETS.deep.effort);
    expect(provenance.maxIterations).toBe("flags");
    expect(provenance.effort).toBe("preset:deep");
  });

  it("gives later layers priority", () => {
    const { settings } = resolveSettings([
      { source: "user", values: { costCapUsd: 3 } },
      { source: "project", values: { costCapUsd: 2 } },
      { source: "flags", values: { costCapUsd: 0.5 } },
    ]);
    expect(settings.costCapUsd).toBe(0.5);
  });

  it("keeps the preview URL optional", () => {
    expect(resolveSettings([]).settings.previewUrl).toBeUndefined();
  });
});

describe("settingsFromEnv", () => {
  it("parses numbers and strings", () => {
    expect(settingsFromEnv({ DQH_MODE: "fast", DQH_MAX_ITERATIONS: "0", DQH_COST_CAP_USD: "0.4" })).toEqual({
      mode: "fast",
      maxIterations: 0,
      costCapUsd: 0.4,
    });
  });

  it("rejects a non-numeric value", () => {
    expect(() => settingsFromEnv({ DQH_MAX_ITERATIONS: "many" })).toThrow(ConfigError);
  });

  it("rejects an invalid mode", () => {
    expect(() => settingsFromEnv({ DQH_MODE: "turbo" })).toThrow(ConfigError);
  });
});

describe("loadSettings", () => {
  it("layers user, project, env and flags files in order", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "dqh-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "dqh-proj-"));
    await mkdir(path.join(home, ".dqh"));
    await writeFile(path.join(home, ".dqh", "settings.json"), JSON.stringify({ mode: "fast", costCapUsd: 9 }));
    await writeFile(path.join(cwd, "dqh.config.json"), JSON.stringify({ mode: "deep", maxIterations: 2 }));

    const { settings, provenance } = await loadSettings({
      cwd,
      home,
      env: { DQH_COST_CAP_USD: "4" },
      flags: { effort: "low" },
    });
    expect(settings.mode).toBe("deep");
    expect(settings.maxIterations).toBe(2);
    expect(settings.costCapUsd).toBe(4);
    expect(settings.effort).toBe("low");
    expect(provenance.costCapUsd).toBe("env");
  });

  it("reports the file when a key is misspelled", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "dqh-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "dqh-proj-"));
    await writeFile(path.join(cwd, "dqh.config.json"), JSON.stringify({ maxIteration: 2 }));
    await expect(loadSettings({ cwd, home, env: {} })).rejects.toThrow(/dqh\.config\.json/);
  });

  it("works with no config files", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "dqh-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "dqh-proj-"));
    const { settings } = await loadSettings({ cwd, home, env: {} });
    expect(settings.mode).toBe("standard");
  });
});
