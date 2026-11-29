export interface DomOptions {
  minContrast: number;
  minTapTargetPx: number;
  /** Tap-target size only matters on touch viewports. */
  checkTapTargets: boolean;
  /**
   * The device width being tested, in CSS pixels. Not `window.innerWidth`: in mobile
   * emulation the browser widens the layout viewport to fit overflowing content,
   * which would hide exactly the overflow this check exists to find.
   */
  viewportWidth: number;
}

export interface RawFinding {
  rule: "tap-target" | "overflow" | "text-clipped" | "contrast";
  message: string;
  selector: string;
  measured?: number;
  threshold?: number;
}

/**
 * Runs inside the page via Playwright's `page.evaluate`, so it must be fully
 * self-contained: no imports and no references to outer variables.
 */
export function domChecks(opts: DomOptions): RawFinding[] {
  const MAX_PER_RULE = 10;
  const MAX_ELEMENTS = 5000;
  const out: RawFinding[] = [];
  const counts: Record<string, number> = {};
  const push = (f: RawFinding): void => {
    counts[f.rule] = (counts[f.rule] ?? 0) + 1;
    if (counts[f.rule]! <= MAX_PER_RULE) out.push(f);
  };

  const selectorOf = (el: Element): string => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.documentElement && parts.length < 4) {
      const node: Element = cur;
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(" > ");
  };

  const isVisible = (el: Element): boolean => {
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  // --- tap targets ---------------------------------------------------------
  if (opts.checkTapTargets) {
    const tapSelector =
      "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem]";
    for (const el of Array.from(document.querySelectorAll(tapSelector))) {
      if (!isVisible(el)) continue;
      if ((el as HTMLButtonElement).disabled) continue;
      // Links inside a line of text are exempt: their size follows the text.
      if (el.tagName === "A" && getComputedStyle(el).display === "inline") continue;
      let target: Element = el;
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") && el.labels && el.labels[0]) {
        target = el.labels[0];
      }
      const r = target.getBoundingClientRect();
      if (r.width < opts.minTapTargetPx - 0.5 || r.height < opts.minTapTargetPx - 0.5) {
        push({
          rule: "tap-target",
          message: `tap target is ${Math.round(r.width)}x${Math.round(r.height)}px, needs ${opts.minTapTargetPx}px`,
          selector: selectorOf(el),
          measured: Math.round(Math.min(r.width, r.height)),
          threshold: opts.minTapTargetPx,
        });
      }
    }
  }

  // --- horizontal overflow -------------------------------------------------
  const viewportWidth = opts.viewportWidth;
  const docWidth = document.documentElement.scrollWidth;
  if (docWidth > viewportWidth + 1) {
    push({
      rule: "overflow",
      message: `page is ${docWidth}px wide in a ${viewportWidth}px viewport and scrolls sideways`,
      selector: "html",
      measured: docWidth,
      threshold: viewportWidth,
    });
    const containedByScroller = (el: Element): boolean => {
      let cur = el.parentElement;
      while (cur && cur !== document.documentElement) {
        const ox = getComputedStyle(cur).overflowX;
        if ((ox === "auto" || ox === "scroll" || ox === "hidden" || ox === "clip") && cur.getBoundingClientRect().right <= viewportWidth + 1) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };
    let shown = 0;
    for (const el of Array.from(document.body.querySelectorAll("*"))) {
      if (shown >= 5) break;
      if (!isVisible(el)) continue;
      const right = el.getBoundingClientRect().right;
      if (right > viewportWidth + 1 && !containedByScroller(el) && getComputedStyle(el).position !== "fixed") {
        shown++;
        push({
          rule: "overflow",
          message: `extends ${Math.round(right - viewportWidth)}px past the right edge`,
          selector: selectorOf(el),
          measured: Math.round(right),
          threshold: viewportWidth,
        });
      }
    }
  }

  // --- colour helpers ------------------------------------------------------
  type Rgba = [number, number, number, number];
  const parseColor = (value: string): Rgba | null => {
    const m = /rgba?\(([^)]+)\)/.exec(value);
    if (!m) return null;
    const p = m[1]!.split(/[,\s/]+/).filter(Boolean).map(Number);
    if (p.length < 3 || p.some((n) => Number.isNaN(n))) return null;
    return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
  };
  const luminance = (c: [number, number, number]): number => {
    const [r, g, b] = c.map((v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  /** Opaque background colour behind an element, or null when it cannot be known (images, gradients, unusual colour spaces). */
  const backgroundOf = (el: Element): [number, number, number] | null => {
    const layers: Rgba[] = [];
    let cur: Element | null = el;
    while (cur) {
      const s = getComputedStyle(cur);
      if (s.backgroundImage !== "none") return null;
      const c = parseColor(s.backgroundColor);
      if (!c) return null;
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
      cur = cur.parentElement;
    }
    let base: [number, number, number] = [255, 255, 255];
    for (const layer of layers.reverse()) {
      const a = layer[3];
      base = [layer[0] * a + base[0] * (1 - a), layer[1] * a + base[1] * (1 - a), layer[2] * a + base[2] * (1 - a)];
    }
    return base;
  };

  // --- text contrast and clipping -----------------------------------------
  const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "OPTION"]);
  let visited = 0;
  for (const el of Array.from(document.body.querySelectorAll("*"))) {
    if (++visited > MAX_ELEMENTS) break;
    if (skipTags.has(el.tagName)) continue;
    const hasOwnText = Array.from(el.childNodes).some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim().length > 0);
    if (!hasOwnText || !isVisible(el) || el.closest("[disabled],[aria-disabled=true]")) continue;

    const style = getComputedStyle(el);
    const fg = parseColor(style.color);
    const bg = backgroundOf(el);
    if (fg && bg) {
      const a = fg[3];
      const blended: [number, number, number] = [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
      const l1 = luminance(blended);
      const l2 = luminance(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const size = parseFloat(style.fontSize);
      const bold = Number.parseInt(style.fontWeight, 10) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const needed = large ? Math.min(3, opts.minContrast) : opts.minContrast;
      if (ratio < needed) {
        push({
          rule: "contrast",
          message: `text contrast is ${ratio.toFixed(2)}:1, needs ${needed}:1`,
          selector: selectorOf(el),
          measured: Math.round(ratio * 100) / 100,
          threshold: needed,
        });
      }
    }

    const clips = style.overflowX === "hidden" || style.overflowX === "clip";
    if (clips && style.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
      push({
        rule: "text-clipped",
        message: `text is cut off (${el.scrollWidth}px of content in ${el.clientWidth}px)`,
        selector: selectorOf(el),
        measured: el.clientWidth,
        threshold: el.scrollWidth,
      });
    }
  }

  for (const [rule, n] of Object.entries(counts)) {
    if (n > MAX_PER_RULE) {
      out.push({ rule: rule as RawFinding["rule"], message: `and ${n - MAX_PER_RULE} more ${rule} findings not listed`, selector: "(many)" });
    }
  }
  return out;
}
