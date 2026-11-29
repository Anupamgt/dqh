import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadDesignSystem } from "./design-system.js";
import { ConfigError } from "./settings.js";

const system = { name: "Acme", version: "0.1.0" };
const tokens = {
  colors: { primary: "#1a56db", text: "#111827", background: "#ffffff" },
  spacing: { sm: 8, md: 16 },
  typography: {
    fontFamilies: { body: "Inter, sans-serif" },
    scale: { body: { sizePx: 16, lineHeight: 24 } },
  },
};

async function makeDir(files: Record<string, unknown | string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "dqh-ds-"));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}

describe("loadDesignSystem", () => {
  it("loads required files and fills threshold defaults", async () => {
    const ds = await loadDesignSystem(await makeDir({ "system.json": system, "tokens.json": tokens }));
    expect(ds.system.thresholds).toEqual({ systemCoverage: 0.9, minContrast: 4.5, minTapTargetPx: 44 });
    expect(ds.tokens.typography.scale["body"]?.weight).toBe(400);
    expect(ds.components).toBeUndefined();
  });

  it("loads optional files", async () => {
    const ds = await loadDesignSystem(
      await makeDir({
        "system.json": system,
        "tokens.json": tokens,
        "components.json": { components: { Button: { import: "@acme/ui", replaces: ["button"] } } },
        "screens.json": { screens: [{ id: "home", route: "/" }] },
        "rules.md": "# Rules\nUse sentence case.",
      }),
    );
    expect(ds.components?.components["Button"]?.replaces).toEqual(["button"]);
    expect(ds.screens?.screens).toHaveLength(1);
    expect(ds.rules).toContain("sentence case");
  });

  it("names the missing required file", async () => {
    await expect(loadDesignSystem(await makeDir({ "system.json": system }))).rejects.toThrow(/tokens\.json.*missing/);
  });

  it("rejects an invalid colour with its path", async () => {
    const bad = { ...tokens, colors: { primary: "blue" } };
    await expect(loadDesignSystem(await makeDir({ "system.json": system, "tokens.json": bad }))).rejects.toThrow(/colors\.primary/);
  });

  it("rejects duplicate screen ids", async () => {
    const dir = await makeDir({
      "system.json": system,
      "tokens.json": tokens,
      "screens.json": { screens: [{ id: "a", route: "/" }, { id: "a", route: "/x" }] },
    });
    await expect(loadDesignSystem(dir)).rejects.toThrow(ConfigError);
  });

  it("rejects invalid JSON", async () => {
    await expect(loadDesignSystem(await makeDir({ "system.json": "{nope", "tokens.json": tokens }))).rejects.toThrow(/invalid JSON/);
  });
});
