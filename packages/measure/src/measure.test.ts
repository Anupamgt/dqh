import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MeasureError, measureScreens } from "./measure.js";

const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fixture</title>`;

const pages: Record<string, string> = {
  "/good": `<!doctype html><html lang="en"><head>${head}</head>
<body style="margin:0;font:16px sans-serif;color:#111827;background:#fff"><main>
<h1>Welcome</h1><p>Plain readable text.</p>
<button style="min-height:44px;min-width:44px;padding:0 16px">Save</button>
<img alt="logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
</main></body></html>`,
  "/bad": `<!doctype html><html lang="en"><head>${head}</head>
<body style="margin:0;font:16px sans-serif;background:#fff"><main>
<h1 style="color:#111827">Bad</h1>
<p id="faint" style="color:#cccccc">Low contrast text here</p>
<button id="tiny" style="width:20px;height:20px;padding:0">x</button>
<div id="wide" style="width:600px;height:20px;background:#eee">wide</div>
<img id="noalt" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
<div id="clip" style="width:50px;overflow:hidden;white-space:nowrap">This text is much too long for its box</div>
</main></body></html>`,
};

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const html = pages[req.url ?? ""];
    if (!html) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const viewports = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
];
const thresholds = { minContrast: 4.5, minTapTargetPx: 44 };

describe("measureScreens", () => {
  it("finds nothing on a clean page", async () => {
    const { findings, measured } = await measureScreens({ baseUrl: base, screens: [{ id: "good", route: "/good" }], viewports, thresholds });
    expect(findings).toEqual([]);
    expect(measured).toEqual(["good@desktop", "good@phone"]);
  }, 60_000);

  it("finds contrast, tap target, overflow, clipping and accessibility problems", async () => {
    const { findings } = await measureScreens({ baseUrl: base, screens: [{ id: "bad", route: "/bad" }], viewports, thresholds });
    const has = (rule: string, viewport: string, selector?: string) =>
      findings.some((f) => f.rule === rule && f.viewport === viewport && (selector === undefined || f.selector === selector));

    expect(has("contrast", "desktop", "#faint")).toBe(true);
    expect(has("contrast", "phone", "#faint")).toBe(true);
    // the dark heading must not be flagged
    expect(findings.some((f) => f.rule === "contrast" && f.selector === "h1")).toBe(false);

    // tap targets only matter on the touch viewport
    expect(has("tap-target", "phone", "#tiny")).toBe(true);
    expect(has("tap-target", "desktop")).toBe(false);

    // the 600px box overflows a 390px phone but not a 1280px desktop
    expect(has("overflow", "phone", "html")).toBe(true);
    expect(has("overflow", "phone", "#wide")).toBe(true);
    expect(has("overflow", "desktop")).toBe(false);

    expect(has("text-clipped", "desktop", "#clip")).toBe(true);
    expect(findings.find((f) => f.rule === "text-clipped")?.severity).toBe("warning");

    const axe = findings.find((f) => f.rule === "axe" && /image-alt/.test(f.message));
    expect(axe?.severity).toBe("error");
  }, 60_000);

  it("returns a real JPEG per screen and viewport when asked for rating shots, and none otherwise", async () => {
    const asked = await measureScreens({ baseUrl: base, screens: [{ id: "good", route: "/good" }], viewports, thresholds, captureForRating: true });
    expect(asked.shots.map((s) => `${s.screen}@${s.viewport}`)).toEqual(["good@desktop", "good@phone"]);
    for (const shot of asked.shots) {
      const bytes = Buffer.from(shot.base64, "base64");
      expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xff, 0xd8, 0xff]);
    }
    const notAsked = await measureScreens({ baseUrl: base, screens: [{ id: "good", route: "/good" }], viewports: viewports.slice(0, 1), thresholds });
    expect(notAsked.shots).toEqual([]);
  }, 60_000);

  it("reports an unreachable page as a MeasureError, not a finding", async () => {
    await expect(
      measureScreens({ baseUrl: base, screens: [{ id: "missing", route: "/nope" }], viewports: viewports.slice(0, 1), thresholds }),
    ).rejects.toThrow(MeasureError);
  }, 60_000);

  it("sends extra headers to the page's own origin only, never to third parties it loads", async () => {
    const seenByThirdParty: (string | undefined)[] = [];
    const third = createServer((req, res) => {
      seenByThirdParty.push(req.headers["x-vercel-protection-bypass"] as string | undefined);
      res.writeHead(200, { "content-type": "image/gif" }).end(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
    });
    await new Promise<void>((resolve) => third.listen(0, "127.0.0.1", resolve));
    const thirdUrl = `http://127.0.0.1:${(third.address() as AddressInfo).port}/pixel.gif`;

    const gated = createServer((req, res) => {
      if (req.headers["x-vercel-protection-bypass"] !== "s3cret") return void res.writeHead(401).end("login");
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(`<!doctype html><html lang="en"><head>${head}</head><body style="margin:0"><main><h1>Hi</h1><img alt="px" src="${thirdUrl}"></main></body></html>`);
    });
    await new Promise<void>((resolve) => gated.listen(0, "127.0.0.1", resolve));
    const gatedUrl = `http://127.0.0.1:${(gated.address() as AddressInfo).port}`;
    const options = { baseUrl: gatedUrl, screens: [{ id: "g", route: "/" }], viewports: viewports.slice(0, 1), thresholds };
    try {
      await expect(measureScreens(options)).rejects.toThrow(/HTTP 401.*VERCEL_AUTOMATION_BYPASS_SECRET/);
      const result = await measureScreens({ ...options, extraHeaders: { "x-vercel-protection-bypass": "s3cret" } });
      expect(result.measured).toEqual(["g@desktop"]);
      expect(seenByThirdParty.length).toBeGreaterThan(0);
      expect(seenByThirdParty.every((h) => h === undefined)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => third.close(() => resolve()));
      await new Promise<void>((resolve) => gated.close(() => resolve()));
    }
  }, 60_000);

  it("reports a missing browser clearly", async () => {
    await expect(
      measureScreens({ baseUrl: base, screens: [{ id: "good", route: "/good" }], viewports, thresholds, channel: "no-such-browser" }),
    ).rejects.toThrow(/Could not start a browser/);
  }, 60_000);
});
