import { checkContrast } from "./contrast-check.js";
import type { DesignSystemDraft } from "./design-system.js";

function esc(value: string | number): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Pick a token by name, falling back to the first one defined. */
function pick(record: Record<string, string>, name: string): string {
  return record[name] ?? Object.values(record)[0] ?? "#000000";
}

/** A self-contained HTML page showing the design system, for steering before it is saved. */
export function renderPreview(draft: DesignSystemDraft): string {
  const { system, tokens } = draft;
  const c = tokens.colors;
  const bodyFamily = Object.values(tokens.typography.fontFamilies)[0] ?? "system-ui, sans-serif";
  const report = checkContrast(draft);
  const radiusMd = tokens.radius["md"] ?? Object.values(tokens.radius)[0] ?? 0;
  const spaceMd = tokens.spacing["md"] ?? 16;
  const spaceSm = tokens.spacing["sm"] ?? 8;

  const swatches = Object.entries(c)
    .map(
      ([name, hex]) =>
        `<div class="swatch"><div class="chip" style="background:${esc(hex)}"></div><b>${esc(name)}</b><code>${esc(hex)}</code></div>`,
    )
    .join("");

  const contrastRows = report.results
    .map(
      (r) =>
        `<tr class="${r.ok ? "ok" : "bad"}"><td>${esc(r.foreground)} on ${esc(r.background)}</td><td>${r.ratio.toFixed(2)}</td><td>${esc(r.required)}</td><td>${r.ok ? "pass" : "fail"}</td></tr>`,
    )
    .join("");
  const problems = report.problems.map((p) => `<li>${esc(p)}</li>`).join("");

  const typeRows = Object.entries(tokens.typography.scale)
    .map(
      ([name, t]) =>
        `<div class="type" style="font-size:${esc(t.sizePx)}px;line-height:${esc(t.lineHeight)}px;font-weight:${esc(t.weight)}">${esc(name)}: The quick brown fox <small>(${esc(t.sizePx)}/${esc(t.lineHeight)}, ${esc(t.weight)})</small></div>`,
    )
    .join("");

  const spacingRows = Object.entries(tokens.spacing)
    .map(([name, px]) => `<div class="space"><span>${esc(name)} ${esc(px)}px</span><i style="width:${esc(px)}px"></i></div>`)
    .join("");

  const radiusRows = Object.entries(tokens.radius)
    .map(([name, px]) => `<div class="rad"><i style="border-radius:${esc(px)}px"></i><span>${esc(name)} ${esc(px)}px</span></div>`)
    .join("");

  const primary = pick(c, "primary");
  const primaryText = pick(c, "primaryText");
  const text = pick(c, "text");
  const bg = pick(c, "background");
  const surface = pick(c, "surface");
  const danger = pick(c, "danger");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(system.name)} design system preview</title>
<style>
body{margin:0;padding:${esc(spaceMd * 2)}px;background:${esc(bg)};color:${esc(text)};font-family:${esc(bodyFamily)}}
h1,h2{margin:0 0 ${esc(spaceSm)}px} section{margin:0 0 ${esc(spaceMd * 2)}px}
.swatches{display:flex;flex-wrap:wrap;gap:${esc(spaceMd)}px}.swatch{width:120px;display:flex;flex-direction:column;gap:4px}
.chip{height:56px;border:1px solid rgba(0,0,0,.15);border-radius:${esc(radiusMd)}px}
table{border-collapse:collapse}td{padding:4px 12px;border-bottom:1px solid rgba(0,0,0,.1)}tr.bad td{color:${esc(danger)}}
.space{display:flex;align-items:center;gap:${esc(spaceSm)}px;margin:4px 0}.space i{display:block;height:12px;background:${esc(primary)}}.space span{width:90px}
.rad{display:inline-flex;align-items:center;gap:${esc(spaceSm)}px;margin-right:${esc(spaceMd)}px}.rad i{display:block;width:40px;height:40px;background:${esc(surface)};border:1px solid ${esc(primary)}}
.demo{background:${esc(surface)};padding:${esc(spaceMd)}px;border-radius:${esc(radiusMd)}px;display:flex;flex-direction:column;gap:${esc(spaceSm)}px;max-width:360px}
.demo button{min-height:44px;padding:0 ${esc(spaceMd)}px;border:0;border-radius:${esc(radiusMd)}px;background:${esc(primary)};color:${esc(primaryText)};font:inherit}
.demo input{min-height:44px;padding:0 ${esc(spaceSm)}px;border:1px solid ${esc(text)};border-radius:${esc(radiusMd)}px;font:inherit}
.demo .error{color:${esc(danger)}}
</style></head><body>
<h1>${esc(system.name)} <small>v${esc(system.version)}</small></h1>
${system.tone ? `<p>Tone: ${esc(system.tone)}</p>` : ""}
<section><h2>Colours</h2><div class="swatches">${swatches}</div></section>
<section><h2>Contrast</h2><table><tr><td>Pair</td><td>Ratio</td><td>Needs</td><td></td></tr>${contrastRows}</table>${problems ? `<ul>${problems}</ul>` : ""}</section>
<section><h2>Type</h2>${typeRows}</section>
<section><h2>Spacing</h2>${spacingRows}</section>
<section><h2>Radius</h2>${radiusRows}</section>
<section><h2>Sample</h2><div class="demo"><label>Email<br><input placeholder="you@example.com"></label><button>Save changes</button><div class="error">Could not save. Check your connection and try again.</div></div></section>
</body></html>
`;
}
