import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditVariance,
  compareToLabels,
  computeTotal,
  ConfigError,
  DEFAULT_RUBRIC,
  formatCalibration,
  formatVariance,
  loadReferenceSet,
  type ReferenceItem,
  type ScreenScore,
} from "./index.js";

const DIMS = DEFAULT_RUBRIC.map((d) => d.id);

const score = (screen: string, scores: Record<string, number> | number): ScreenScore => {
  const ratings = Object.fromEntries(DIMS.map((id) => [id, { score: typeof scores === "number" ? scores : scores[id] ?? 3, reason: "x" }]));
  return { screen, viewport: "phone", ratings, total: computeTotal(ratings, DEFAULT_RUBRIC) };
};

const item = (id: string, labels: Record<string, number> | number | undefined): ReferenceItem => ({
  id,
  screen: id,
  viewport: "phone",
  mediaType: "image/jpeg",
  base64: "",
  labels: labels === undefined ? {} : typeof labels === "number" ? Object.fromEntries(DIMS.map((d) => [d, labels])) : labels,
});

describe("compareToLabels", () => {
  it("measures miss, exact and within-one agreement and which way the model leans", () => {
    const items = [item("a", 3), item("b", 3), item("c", 3), item("d", 3)];
    const rated = new Map([
      ["a", score("a", 3)], // exact
      ["b", score("b", 4)], // +1
      ["c", score("c", 5)], // +2
      ["d", score("d", 3)], // exact
    ]);
    const r = compareToLabels({ model: "m", items, rated });
    const h = r.dimensions.find((d) => d.id === "hierarchy")!;
    expect(h).toMatchObject({ n: 4, meanAbsError: 0.75, exactShare: 0.5, withinOneShare: 0.75, bias: 0.75, verdict: "off" });
    expect(r.directional).toBe(true);
    expect(r.totals.n).toBe(4);
  });

  it("calls close agreement close, and compares only the dimensions the founder labelled", () => {
    const items = [item("a", { hierarchy: 4 }), item("b", { hierarchy: 2 })];
    const rated = new Map([["a", score("a", 4)], ["b", score("b", 3)]]);
    const r = compareToLabels({ model: "m", items, rated });
    expect(r.dimensions.find((d) => d.id === "hierarchy")).toMatchObject({ n: 2, verdict: "close" });
    expect(r.dimensions.find((d) => d.id === "tone")).toMatchObject({ n: 0, verdict: "no labels" });
    expect(r.totals.n).toBe(0);
  });

  it("leaves out unlabelled and unrated items and says why, instead of counting them as misses", () => {
    const items = [item("a", 3), item("b", undefined), item("c", 3)];
    const r = compareToLabels({ model: "m", items, rated: new Map([["a", score("a", 3)]]), notRated: new Map([["c", "cost cap reached"]]) });
    expect(r.itemsCompared).toBe(1);
    expect(r.excluded).toEqual([
      { id: "b", reason: "no founder labels yet" },
      { id: "c", reason: "cost cap reached" },
    ]);
    expect(formatCalibration(r)).toContain("Not compared: c: cost cap reached");
  });

  it("gives a rank correlation only with five fully labelled items that differ", () => {
    const labels = [1, 2, 3, 4, 5];
    const items = labels.map((n) => item(`i${n}`, n));
    const rated = new Map(labels.map((n) => [`i${n}`, score(`i${n}`, n)]));
    const r = compareToLabels({ model: "m", items, rated });
    expect(r.totals.spearman).toBe(1);
    expect(r.totals.meanAbsDiff).toBe(0);

    const few = compareToLabels({ model: "m", items: items.slice(0, 4), rated });
    expect(few.totals.spearman).toBeUndefined();
  });

  it("is not directional with ten or more labelled items", () => {
    const items = Array.from({ length: 10 }, (_, i) => item(`i${i}`, 3));
    const rated = new Map(items.map((i) => [i.id, score(i.id, 3)]));
    const r = compareToLabels({ model: "m", items, rated });
    expect(r.directional).toBe(false);
    expect(formatCalibration(r)).not.toContain("Directional only");
  });
});

describe("auditVariance", () => {
  it("needs two runs and shared items", () => {
    expect(auditVariance({ model: "m", runs: [[score("a", 3)]] })).toBeUndefined();
    expect(auditVariance({ model: "m", runs: [[score("a", 3)], [score("b", 3)]] })).toBeUndefined();
  });

  it("calls identical runs stable", () => {
    const r = auditVariance({ model: "m", runs: [[score("a", 4), score("b", 2)], [score("a", 4), score("b", 2)], [score("a", 4), score("b", 2)]] })!;
    expect(r.runs).toBe(3);
    expect(r.itemsUsed).toBe(2);
    expect(r.dimensions.every((d) => d.verdict === "stable" && d.identicalShare === 1 && d.maxRange === 0)).toBe(true);
    expect(r.totals).toEqual({ meanRange: 0, maxRange: 0 });
  });

  it("flags a dimension where the same screenshot swung by two points", () => {
    const r = auditVariance({
      model: "m",
      runs: [[score("a", { hierarchy: 2 })], [score("a", { hierarchy: 4 })], [score("a", { hierarchy: 2 })]],
    })!;
    const h = r.dimensions.find((d) => d.id === "hierarchy")!;
    expect(h).toMatchObject({ maxRange: 2, verdict: "noisy" });
    expect(h.meanSd).toBe(1.15);
    expect(r.dimensions.find((d) => d.id === "tone")!.verdict).toBe("stable");
    expect(r.totals.maxRange).toBe(10);
    expect(formatVariance(r)).toContain("Treat Visual hierarchy with care");
  });

  it("ignores a screenshot that was not rated in every run, rather than treating it as a swing", () => {
    const r = auditVariance({ model: "m", runs: [[score("a", 3), score("b", 1)], [score("a", 3)]] })!;
    expect(r.itemsUsed).toBe(1);
    expect(r.dimensions.every((d) => d.verdict === "stable")).toBe(true);
  });
});

describe("loadReferenceSet", () => {
  async function setup(set: unknown, files: Record<string, string> = { "a.jpg": "jpegbytes" }) {
    const dir = await mkdtemp(path.join(tmpdir(), "dqh-set-"));
    await mkdir(path.join(dir, "shots"));
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, "shots", name), text);
    const file = path.join(dir, "set.json");
    await writeFile(file, JSON.stringify(set));
    return file;
  }
  const entry = (over: Record<string, unknown> = {}) => ({ id: "a", screen: "home", viewport: "phone", image: "shots/a.jpg", ...over });

  it("loads images relative to the file with their labels", async () => {
    const file = await setup({ version: 1, items: [entry({ labels: { hierarchy: 4 } })] });
    const [i] = await loadReferenceSet(file);
    expect(i).toMatchObject({ id: "a", mediaType: "image/jpeg", labels: { hierarchy: 4 } });
    expect(Buffer.from(i!.base64, "base64").toString()).toBe("jpegbytes");
  });

  it("explains a missing file, a missing image, a bad dimension and a bad score", async () => {
    await expect(loadReferenceSet("/nope/set.json")).rejects.toThrow(/capture-set/);
    await expect(loadReferenceSet(await setup({ version: 1, items: [entry({ image: "shots/zzz.jpg" })] }))).rejects.toThrow(/image not found/);
    await expect(loadReferenceSet(await setup({ version: 1, items: [entry({ labels: { sparkle: 3 } })] }))).rejects.toThrow(/unknown dimension "sparkle"/);
    await expect(loadReferenceSet(await setup({ version: 1, items: [entry({ labels: { hierarchy: 6 } })] }))).rejects.toBeInstanceOf(ConfigError);
    await expect(loadReferenceSet(await setup({ version: 1, items: [entry({ image: "shots/a.gif" })] }))).rejects.toThrow(/\.png or \.jpg/);
    await expect(loadReferenceSet(await setup({ version: 1, items: [entry(), entry()] }))).rejects.toThrow(/unique/);
  });
});
