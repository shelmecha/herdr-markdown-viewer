// Pure Mermaid helpers (no host imports) so `node --test` can exercise them directly.
import { renderMermaidSVG } from "./vendor/beautiful-mermaid.js";

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*mermaid(?:\s+.*)?$/i;
const LINK_DEF_STRICT_RE = /^ {0,3}\[(?:[^\^\]\\\r\n]|\\.)+\]:[ \t]*(?:<[^>\r\n]*>|[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?[ \t]*$/;
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Returns the Mermaid source of a fenced `mermaid` code block, or null for any other block. */
export function extractMermaidSource(blockRaw) {
  const lines = String(blockRaw ?? "").replace(/\r\n?/g, "\n").split("\n");
  const m = OPEN_FENCE_RE.exec(lines[0]);
  if (!m) return null;
  const fenceChar = m[1][0];
  const fenceLen = m[1].length;
  const lead = /^ {0,3}/.exec(lines[0])[0].length;
  const rest = lines.slice(1);
  if (rest.length) {
    const closeRe = new RegExp("^ {0,3}" + fenceChar + "{" + fenceLen + ",}\\s*$");
    if (closeRe.test(rest[rest.length - 1])) rest.pop();
  }
  const stripRe = new RegExp("^ {0," + lead + "}");
  return rest.map((line) => line.replace(stripRe, "")).join("\n").trim();
}

/** Collects strict single-line CommonMark `[id]: url "title"` definitions outside fenced code blocks.
 *  A definition cannot interrupt a paragraph (CommonMark §4.7). */
export function extractLinkDefinitions(markdownText) {
  const s = String(markdownText ?? "");
  if (!s.includes("]:")) return "";
  const out = [];
  let fence = null;
  let canStartDef = true;
  let prevParagraph = false;
  for (const l of s.replace(/\r\n?/g, "\n").split("\n")) {
    const fm = FENCE_LINE_RE.exec(l);
    if (fence) {
      if (fm && fm[1][0] === fence.ch && fm[1].length >= fence.len && /^\s*$/.test(l.trim().slice(fm[1].length))) { fence = null; canStartDef = true; prevParagraph = false; }
      continue;
    }
    if (fm) { fence = { ch: fm[1][0], len: fm[1].length }; continue; }
    if (/^\s*$/.test(l) || /^ {0,3}#{1,6}(?:\s|$)/.test(l) || /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(l)) {
      canStartDef = true; prevParagraph = false; continue;
    }
    if (prevParagraph && /^ {0,3}(?:=+|-+)\s*$/.test(l)) { canStartDef = true; prevParagraph = false; continue; }
    if (canStartDef && LINK_DEF_STRICT_RE.test(l)) { out.push(l); canStartDef = true; prevParagraph = false; continue; }
    canStartDef = false; prevParagraph = true;
  }
  return out.join("\n");
}

/** Appends link definitions so cross-block `[x][ref]` resolve; no-op when there is nothing to link. */
export function withLinkDefs(mdText, linkDefs) {
  if (!linkDefs || !String(mdText ?? "").includes("[")) return mdText;
  return `${mdText}\n\n${linkDefs}`;
}

/** Toggles `key` in `set`, evicting the oldest entries beyond `max`. */
export function toggleBoundedSet(set, key, max = 128) {
  if (set.has(key)) { set.delete(key); return; }
  set.add(key);
  while (set.size > max) set.delete(set.values().next().value);
}

// ---------- palette ----------

export function normHex(c, fallback) {
  const parse = (v) => {
    if (typeof v !== "string") return null;
    let s = v.trim().replace(/^#/, "");
    if (/^[0-9a-f]{3}$/i.test(s)) s = s.split("").map((x) => x + x).join("");
    else if (/^[0-9a-f]{4}$/i.test(s)) s = s.slice(0, 3).split("").map((x) => x + x).join("");
    else if (/^[0-9a-f]{8}$/i.test(s)) s = s.slice(0, 6);
    if (!/^[0-9a-f]{6}$/i.test(s)) return null;
    return "#" + s.toLowerCase();
  };
  let hex = parse(c) ?? parse(fallback) ?? "#7a7f8c";
  if (hex === "#000000") hex = "#090b10";
  else if (hex === "#ffffff") hex = "#fafbfd";
  return hex;
}

export function mixHex(a, b, weightB) {
  const pa = normHex(a), pb = normHex(b);
  const w = Math.min(1, Math.max(0, Number(weightB) || 0));
  let out = "#";
  for (let i = 1; i < 7; i += 2) {
    const ca = parseInt(pa.slice(i, i + 2), 16);
    const cb = parseInt(pb.slice(i, i + 2), 16);
    out += Math.round(ca + (cb - ca) * w).toString(16).padStart(2, "0");
  }
  return out;
}

export function fnv1aHex(str) {
  // Dual 32-bit FNV-1a (distinct offset bases) -> 16 hex chars.
  let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0xdeadbeef;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    h2 = (h2 ^ (h2 >>> 13)) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

// Theme colors can already carry alpha (#rrggbbaa); adding two more hex digits to one makes an invalid color.
export function fade(color, amount) {
  let hex = typeof color === "string" ? color.trim().replace(/^#/, "") : "";
  if (/^[0-9a-f]{3,4}$/i.test(hex)) hex = hex.split("").map((x) => x + x).join("");
  if (!/^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return color;
  const base = hex.length === 8 ? parseInt(hex.slice(6), 16) / 255 : 1;
  const alpha = Math.round(Math.max(0, Math.min(1, base * amount)) * 255);
  return "#" + hex.slice(0, 6) + alpha.toString(16).padStart(2, "0");
}

export function deriveMermaidPalette(themeObj, isDark = true) {
  const th = themeObj ?? {};
  const bg = normHex(th.raised ?? th.surface ?? th.background, isDark ? "#181a22" : "#f4f6fa");
  const fg = normHex(th.foreground, isDark ? "#f2f4f8" : "#181b24");
  const accent = normHex(th.accent, isDark ? "#7aa2f7" : "#3b6df6");
  const d = (a, b) => (isDark ? a : b);
  // Blend secondary/muted labels toward foreground so sequence/edge/axis labels stay >= 5:1 legible on raised cards.
  const textSec = mixHex(bg, fg, d(0.80, 0.75));
  const textMuted = mixHex(bg, fg, d(0.68, 0.62));
  const raw = [accent, th.ansi2, th.ansi4, th.ansi5, th.ansi6, th.ansi3, th.ansi1, textSec];
  const series = raw.map((c) => normHex(c, textSec));
  const palette = {
    isDark: Boolean(isDark),
    bg,
    fg,
    accent,
    surface: mixHex(bg, fg, d(0.065, 0.04)),
    groupFill: mixHex(bg, fg, d(0.028, 0.018)),
    groupHdr: mixHex(bg, fg, d(0.085, 0.055)),
    border: mixHex(bg, fg, d(0.22, 0.18)),
    innerStroke: mixHex(bg, fg, d(0.14, 0.11)),
    line: mixHex(mixHex(bg, fg, 0.56), accent, 0.30),
    arrow: accent,
    text: fg,
    textSec,
    textMuted,
    textFaint: mixHex(bg, fg, 0.25),
    keyBadge: mixHex(bg, accent, 0.16),
    series,
    barFill: series.map((c) => mixHex(bg, c, d(0.38, 0.28))),
  };
  palette.hash = paletteHash(palette);
  return palette;
}

export function paletteHash(palette) {
  const { hash: _h, ...rest } = palette ?? {};
  return fnv1aHex(JSON.stringify(rest));
}

export function mermaidCacheKey(source, palette) {
  const norm = String(source ?? "").replace(/\r\n?/g, "\n").trim();
  // Regenerate disk assets made before the marker and label fixes.
  return "m-" + fnv1aHex("2\0" + norm + "\0" + (palette?.hash ?? paletteHash(palette)));
}

/** Stamps exact raster target dimensions onto `<svg>` while preserving `viewBox` so GPUI `resvg`
 *  anti-aliases glyphs and strokes 1:1 at display size instead of nearest-neighbor GPU downscaling. */
export function scaleSvgForDisplay(svg, dispW, dispH) {
  const w = Math.max(1, Math.round(dispW));
  const h = Math.max(1, Math.round(dispH));
  return String(svg ?? "").replace(/<svg\b([^>]*)>/, (_m, attrs) => {
    let a = attrs
      .replace(/\bwidth="[^"]*"/, `width="${w}"`)
      .replace(/\bheight="[^"]*"/, `height="${h}"`);
    if (!/\bwidth=/.test(a)) a += ` width="${w}"`;
    if (!/\bheight=/.test(a)) a += ` height="${h}"`;
    return `<svg${a}>`;
  });
}

// ---------- SVG materializer ----------

const MAX_CHARS = 48000;
const MAX_LINES = 450;

function tokenValue(name, palette) {
  switch (name) {
    case "bg": return palette.bg;
    case "fg": case "_text": return palette.text;
    case "muted": case "_text-sec": return palette.textSec;
    case "_text-muted": return palette.textMuted;
    case "_text-faint": return palette.textFaint;
    case "line": case "_line": return palette.line;
    case "accent": case "_arrow": return palette.arrow;
    case "surface": case "_node-fill": return palette.surface;
    case "border": case "_node-stroke": return palette.border;
    case "_group-fill": return palette.groupFill;
    case "_group-hdr": return palette.groupHdr;
    case "_inner-stroke": return palette.innerStroke;
    case "_key-badge": return palette.keyBadge;
  }
  let m = /^xychart-color-(\d+)$/.exec(name);
  if (m) return palette.series[Number(m[1]) % palette.series.length];
  m = /^xychart-bar-fill-(\d+)$/.exec(name);
  if (m) return palette.barFill[Number(m[1]) % palette.barFill.length];
  return null;
}

// Replace color-mix(in srgb, A p%, B [q%]) with a concrete hex (best effort).
function resolveColorMix(svg) {
  const re = /color-mix\(\s*in\s+[\w-]+\s*,\s*(#[0-9a-fA-F]{3,8})\s*(?:(\d+(?:\.\d+)?)%)?\s*,\s*(#[0-9a-fA-F]{3,8})\s*(?:(\d+(?:\.\d+)?)%)?\s*\)/g;
  return svg.replace(re, (_m, a, pa, b, pb) => {
    let wa = pa != null ? Number(pa) : pb != null ? 100 - Number(pb) : 50;
    return mixHex(a, b, 1 - wa / 100);
  });
}

function resolveVars(svg, palette) {
  const re = /var\(\s*--([\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*?))?\s*\)/g;
  for (let pass = 0; pass < 8 && svg.includes("var(--"); pass++) {
    svg = svg.replace(re, (_m, name, fb) => {
      const v = tokenValue(name, palette);
      if (v) return v;
      const f = fb != null ? fb.trim() : "";
      if (/^#[0-9a-fA-F]{3,8}$/.test(f)) return f;
      if (f && !f.includes("var(--") && !f.includes("color-mix(")) return f;
      return palette.textSec;
    });
    svg = resolveColorMix(svg);
  }
  // Safety net: nothing unresolved may survive.
  svg = svg.replace(/var\(\s*--[^)]*\)/g, palette.textSec);
  svg = resolveColorMix(svg);
  svg = svg.replace(/color-mix\([^)]*\)/g, palette.textSec);
  return svg;
}

function polishShapes(svg) {
  const stack = [];
  svg = svg.replace(/<g\b[^>]*>|<\/g>|<rect\b[^>]*>/g, (tag) => {
    if (tag.startsWith("</g")) { stack.pop(); return tag; }
    if (tag.startsWith("<g")) {
      if (/\/>$/.test(tag)) return tag;
      const cm = /\bclass="([^"]*)"/.exec(tag);
      const hit = cm ? /(^|\s)(node|subgraph)(\s|$)/.test(cm[1]) : false;
      stack.push(hit || stack[stack.length - 1] === true);
      return tag;
    }
    // <rect>
    if (/\brx="0"\s+ry="0"/.test(tag) && stack.some(Boolean)) return tag.replace(/\brx="0"\s+ry="0"/, 'rx="6" ry="6"');
    if (/\brx="2"\s+ry="2"/.test(tag)) return tag.replace(/\brx="2"\s+ry="2"/, 'rx="4" ry="4"');
    return tag;
  });
  return svg;
}

function polishText(svg) {
  return svg.replace(/<text\b[^>]*>/g, (tag) => {
    let t = tag;
    if (!/\bfont-family=/.test(t)) t = t.replace(/^<text\b/, '<text font-family="Geist, Segoe UI, sans-serif"');
    if (/\bdy="0\.35em"/.test(t)) {
      const fs = /\bfont-size="([\d.]+)(?:px)?"/.exec(t);
      if (fs) t = t.replace(/\bdy="0\.35em"/, `dy="${+(0.35 * Number(fs[1])).toFixed(3)}"`);
    }
    return t;
  });
}

function readSize(svg) {
  const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? "";
  let w, h;
  const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(root);
  if (vb) { w = Number(vb[1]); h = Number(vb[2]); }
  if (!(Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1)) {
    const wm = /\bwidth="([\d.]+)(?:px)?"/.exec(root);
    const hm = /\bheight="([\d.]+)(?:px)?"/.exec(root);
    w = wm ? Number(wm[1]) : NaN;
    h = hm ? Number(hm[1]) : NaN;
  }
  return Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1 ? { width: w, height: h } : null;
}

export function normalizeMarkersForUsvg(svg) {
  // SVG 2 `orient="auto-start-reverse"` is rejected by GPUI's `usvg`; convert to `orient="auto"`
  // and synthesize flipped `*-start` markers whenever `marker-start="url(#id)"` is used.
  const usedStarts = new Set();
  const reversedIds = new Set();
  for (const m of svg.matchAll(/\bmarker-start="url\(#([^")]+)\)"/g)) usedStarts.add(m[1]);
  svg = svg.replace(/<marker\b([^>]*?)\bid="([^"]+)"([^>]*?)>([\s\S]*?)<\/marker>/g, (full, pre, id, post, inner) => {
    const origAttrs = pre + `id="${id}"` + post;
    const attrs = origAttrs.replace(/\borient="auto-start-reverse"/g, 'orient="auto"');
    const clean = `<marker${attrs}>${inner}</marker>`;
    // Dedicated `*-start` markers (`arrowhead-start`, `arrowhead-start-<color>`) have a
    // polygon is already mirrored; they only carry `auto-start-reverse` for SVG 2 renderers, so never re-flip them.
    const preFlipped = /-start(?:-|$)/.test(id);
    if (!usedStarts.has(id) || preFlipped || !/\borient="auto-start-reverse"/.test(origAttrs)) return clean;
    reversedIds.add(id);
    const mw = Number(/\bmarkerWidth="([\d.]+)"/.exec(attrs)?.[1] ?? 8);
    const rx = Number(/\brefX="([\d.]+)"/.exec(attrs)?.[1] ?? mw);
    const startAttrs = attrs
      .replace(/\bid="[^"]+"/, `id="${id}-start"`)
      .replace(/\brefX="[^"]+"/, `refX="${+(mw - rx).toFixed(3)}"`);
    const flipPts = (pts) => pts.trim().split(/\s*,\s*|\s+/).reduce((acc, v, idx, arr) => {
      if (idx % 2 === 0 && idx + 1 < arr.length) acc.push(`${+(mw - Number(v)).toFixed(3)} ${arr[idx + 1]}`);
      return acc;
    }, []).join(", ");
    const flippedInner = inner.replace(/\bpoints="([^"]+)"/g, (_pm, pts) => `points="${flipPts(pts)}"`);
    return `${clean}<marker${startAttrs}>${flippedInner}</marker>`;
  });
  if (reversedIds.size > 0) {
    svg = svg.replace(/\bmarker-start="url\(#([^")]+)\)"/g, (m, id) => (reversedIds.has(id) ? `marker-start="url(#${id}-start)"` : m));
  }
  return svg.replace(/\borient="auto-start-reverse"/g, 'orient="auto"');
}

export function compileMermaidSvg(rawSource, palette) {
  try {
    if (typeof rawSource !== "string") return { ok: false, reason: "Empty Mermaid diagram" };
    const source = rawSource.replace(/\r\n?/g, "\n").trim();
    if (!source) return { ok: false, reason: "Empty Mermaid diagram" };
    if (source.length > MAX_CHARS || source.split("\n").length > MAX_LINES) {
      return { ok: false, reason: "Diagram too large for inline preview · showing source" };
    }
    let svg;
    try {
      svg = renderMermaidSVG(source, {
        bg: palette.bg, fg: palette.fg, line: palette.line, accent: palette.arrow,
        muted: palette.textSec, surface: palette.surface, border: palette.border,
        font: "Geist", transparent: true,
      });
    } catch (e) {
      return { ok: false, reason: "Can't render diagram yet · showing source" };
    }
    if (typeof svg !== "string" || !/<svg\b/.test(svg)) return { ok: false, reason: "Can't render diagram yet · showing source" };
    const size = readSize(svg);
    if (!size) return { ok: false, reason: "Can't render diagram yet · showing source" };

    // Protect literal label text (and drop unused data-label metadata) from the regex cleanup below.
    const stash = [];
    svg = svg.replace(/\sdata-label="[^"]*"/g, "");
    svg = svg.replace(/<text\b[\s\S]*?<\/text>/g, (blk) =>
      blk.replace(/>([^<]+)</g, (_m, txt) => `>\x00MTXT_${stash.push(txt) - 1}\x00<`));
    svg = svg.replace(/@import\s+url\([^)]*\);?/g, "");
    svg = svg.replace(/(<svg\b[^>]*?)\sstyle="--bg:[^"]*"/, "$1");
    svg = svg.replace(/svg\s*\{\s*\/\*[\s\S]*?\}/g, "");
    svg = resolveVars(svg, palette);
    svg = polishShapes(svg);
    svg = polishText(svg);
    svg = normalizeMarkersForUsvg(svg);
    svg = svg.replace(/<svg\b([^>]*)>/, (_m, attrs) => {
      const wInt = Math.ceil(size.width), hInt = Math.ceil(size.height);
      let a = attrs
        .replace(/\bwidth="[^"]*"/, `width="${wInt}"`)
        .replace(/\bheight="[^"]*"/, `height="${hInt}"`);
      if (!/\bwidth=/.test(a)) a += ` width="${wInt}"`;
      if (!/\bheight=/.test(a)) a += ` height="${hInt}"`;
      return `<svg${a}>`;
    });
    svg = svg.replace(/\x00MTXT_(\d+)\x00/g, (_m, i) => stash[Number(i)]);

    const cacheKey = mermaidCacheKey(source, palette);
    return { ok: true, cacheKey, svg, width: size.width, height: size.height };
  } catch (e) {
    return { ok: false, reason: "Can't render diagram yet · showing source" };
  }
}
