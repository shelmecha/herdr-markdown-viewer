// Pure lossless Markdown block parser, formatter, task toggler, and path helpers.
// Zero Herdr host imports so `node --test` runs directly against this module.

export const MD_RE = /\.(md|markdown|mdx|mdc|qmd|rmd)$/i;
export const VIEWER_LINK_RE = /\.(?:md|markdown|mdx|mdc|qmd|rmd|jsonl|ndjson|ipynb|csv|tsv|tab|psv|svg|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|pdf|xlsx|xlsm|docx|pptx|parquet|zip|jar|whl|tar|tgz|[a-z0-9]+\.gz)$/i;
export const TASK_LINE_RE = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX/!?>-])(\][ \t]+|\]$)(.*)$/;

export const INLINE = {
  bold: ["**", "**", "bold"],
  italic: ["*", "*", "italic"],
  underline: ["<u>", "</u>", "underline"],
  strike: ["~~", "~~", "strikethrough"],
  code: ["`", "`", "code"],
  link: ["[", "](https://)", "link text"],
};

export const LINE = {
  h1: "# ",
  h2: "## ",
  h3: "### ",
  bullet: "- ",
  number: "1. ",
  task: "- [ ] ",
  quote: "> ",
};

export const MARKER = /^(\s*)(#{1,6} |- \[[ xX/!?>-]\] |[-*+] |\d+[.)] |> )?/;

const DRIVE_RE = /^[a-zA-Z]:(?:[\\/]|$)/;
const VERBATIM_UNC_RE = /^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i;
const VERBATIM_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)(?=[a-zA-Z]:[\\/])/i;
const stripVerbatimPrefix = (raw) => {
  if (VERBATIM_UNC_RE.test(raw)) return "//" + raw.slice(8);
  if (VERBATIM_DRIVE_RE.test(raw)) return raw.slice(4);
  return raw;
};
const isWinStart = (raw) => {
  const s = stripVerbatimPrefix(raw);
  return DRIVE_RE.test(s) || /^\\\\/.test(s);
};
const isWinLike = (raw) => {
  const s = stripVerbatimPrefix(raw);
  return DRIVE_RE.test(s) || /^\\\\/.test(s) || /^\/\/[^/]/.test(s);
};

// Windows paths use "\" or "/" and compare case-insensitively; POSIX paths stay literal.
export function normSlash(p, { windows = null } = {}) {
  let raw = String(p ?? "");
  const hasVerbatim = VERBATIM_UNC_RE.test(raw) || VERBATIM_DRIVE_RE.test(raw);
  const win = windows ?? (hasVerbatim || isWinStart(raw) || (!raw.startsWith("/") && raw.includes("\\")));
  if (win && hasVerbatim) raw = stripVerbatimPrefix(raw);
  if (win) return raw.replace(/\\/g, "/");
  // POSIX treats leading "//" (any run of slashes) as "/"; only an explicit `windows: false` collapses it.
  return windows === false ? raw.replace(/^\/{2,}/, "/") : raw;
}

export function normKey(p, opts = {}) {
  const raw = String(p ?? "");
  const win = opts.windows ?? isWinLike(raw);
  let clean = normSlash(raw, { windows: win });
  if (clean.length > 1 && !/^[a-zA-Z]:\/+$/.test(clean)) clean = clean.replace(/\/+$/, "");
  return (typeof opts.caseInsensitive === "boolean" ? opts.caseInsensitive : win) ? clean.toLowerCase() : clean;
}

export function joinPath(root, rel, opts = {}) {
  const base = String(root ?? "");
  const win = opts.windows ?? isWinStart(base);
  const sep = base.endsWith("/") || (win && base.endsWith("\\")) ? "" : "/";
  return `${base}${sep}${rel}`;
}

export function parentDir(p, opts = {}) {
  const clean = normSlash(p, { windows: opts.windows ?? null }).replace(/(?<=.)\/+$/, "");
  const slash = clean.lastIndexOf("/");
  if (slash < 0) return "";
  if (slash === 0 || (slash === 2 && /^[a-z]:/i.test(clean))) return clean.slice(0, slash + 1);
  return clean.slice(0, slash);
}

// Relative path of `path` inside `root`, or null when it is outside. Case-folds on Windows only.
export function relativeTo(path, root, opts = {}) {
  if (!root) return null;
  const win = opts.windows ?? (isWinLike(String(root)) || isWinLike(String(path ?? "")));
  let base = normSlash(root, { windows: win });
  if (!/^(?:[a-z]:)?\/+$/i.test(base)) base = base.replace(/\/+$/, "");
  const prefix = base.endsWith("/") ? base : base + "/";
  const full = normSlash(path, { windows: win });
  if (full.length <= prefix.length) return null;
  const same = win ? full.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() : full.startsWith(prefix);
  return same ? full.slice(prefix.length) : null;
}

// file:///C:/a/b.md, file:C:/a/b.md, file://C:/a/b.md -> C:/a/b.md
// file://srv/share/b.md and file:////srv/share/b.md -> //srv/share/b.md
export function fileUrlToPath(url, { windows = null } = {}) {
  // Strip #fragment / ?query BEFORE decoding so encoded %23 / %3F / %0A stay part of the name.
  const stripped = String(url ?? "").split("#")[0].split("?")[0];
  if (windows !== false) {
    const bareDrive = /^file:([a-zA-Z]:[\\/][^]*)$/i.exec(stripped);
    if (bareDrive) {
      let drivePath = bareDrive[1];
      try { drivePath = decodeURIComponent(drivePath); } catch { return null; }
      return drivePath.replace(/\\/g, "/");
    }
  }
  const m = /^file:(\/\/([^/]*))?(\/[^]*)?$/i.exec(stripped);
  if (!m) return null;
  const host = m[1] === undefined ? "" : m[2];
  let path = m[3] ?? "";
  try { path = decodeURIComponent(path); } catch { return null; }
  // A decoded %5C stays a literal backslash on POSIX; Windows paths cannot contain it.
  if (windows === true) path = path.replace(/\\/g, "/");
  if (windows !== false && /^[a-zA-Z]:$/.test(host)) return `${host}${path || "/"}`;
  if (host && host.toLowerCase() !== "localhost") return `//${host}${path}`;
  if (windows !== false && /^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  return path || null;
}

// vscode://file/C:/a/b.md:12:4 or cursor://file/Users/me/b.md -> local path
export function editorUrlToPath(url, { windows = null } = {}) {
  const stripped = String(url ?? "").split("#")[0].split("?")[0];
  const m = /^(?:vscode|cursor):\/\/file(\/[^]*)$/i.exec(stripped);
  if (!m) return null;
  let path = m[1];
  try { path = decodeURIComponent(path); } catch { return null; }
  path = path.replace(/(\.(?:md|markdown|mdx|mdc|qmd|rmd|jsonl|ndjson|ipynb|csv|tsv|tab|psv|svg|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|pdf|xlsx|xlsm|docx|pptx|parquet|zip|jar|whl|tar|tgz|[a-z0-9]+\.gz))(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))$/i, "$1");
  if (windows === true) path = path.replace(/\\/g, "/");
  if (windows !== false && /^\/[a-zA-Z]:(?:\/|$)/.test(path)) path = path.slice(1);
  return path || null;
}

// Extract `#heading-slug` appearing after `.md/.markdown/.mdx`, ignoring `#L10-L20` line fragments.
export function extractMarkdownHeadingAnchor(raw) {
  const m = /\.(?:md|markdown|mdx|mdc)(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))?(?:\?[^#\s]*)?#([^\s]+)$/i.exec(String(raw ?? "").trim());
  if (!m) return null;
  const frag = m[1];
  if (/^L?\d+(?:-L?\d+)?$/i.test(frag)) return null;
  try { return decodeURIComponent(frag); } catch { return frag; }
}

export const toLF = (s) => String(s ?? "").replace(/\r\n?/g, "\n");

// Split into `{ text, eol }` lines; the last line has eol "" (no trailing terminator).
export function splitRawLinesWithEol(raw) {
  const text = String(raw ?? "");
  const lines = [];
  const re = /\r\n|\n|\r/g;
  let start = 0, m;
  while ((m = re.exec(text))) {
    lines.push({ text: text.slice(start, m.index), eol: m[0] });
    start = m.index + m[0].length;
  }
  lines.push({ text: text.slice(start), eol: "" });
  return lines;
}

// "\n" or "\r\n" for uniform files; `{ kind: "mixed", lines, defaultEol }` for any other mix
// (including lone "\r" terminators, whose default stays "\r").
export function detectEol(rawText) {
  const text = String(rawText ?? "");
  let crlf = 0, lf = 0, cr = 0;
  for (const m of text.matchAll(/\r\n|\n|\r/g)) {
    if (m[0] === "\r\n") crlf++; else if (m[0] === "\n") lf++; else cr++;
  }
  if (cr === 0 && (crlf === 0 || lf === 0)) return crlf > 0 ? "\r\n" : "\n";
  // Dominant terminator wins; ties prefer "\r\n" > "\n" > "\r".
  const defaultEol = crlf >= lf && crlf >= cr ? "\r\n" : lf >= cr ? "\n" : "\r";
  return { kind: "mixed", lines: splitRawLinesWithEol(text), defaultEol };
}

const GAP_CELLS = 65536;

// DP LCS for one small gap; falls back to a bounded greedy forward match when too large.
function alignGap(orig, next, oLo, oHi, nLo, nHi, pairs) {
  while (oLo < oHi && nLo < nHi && orig[oLo] === next[nLo]) pairs.set(oLo++, nLo++);
  while (oLo < oHi && nLo < nHi && orig[oHi - 1] === next[nHi - 1]) pairs.set(--oHi, --nHi);
  const mo = oHi - oLo, mn = nHi - nLo;
  if (mo <= 0 || mn <= 0) return;
  if (mo * mn <= GAP_CELLS) {
    const w = mn + 1;
    const dp = new Uint32Array((mo + 1) * w);
    for (let i = mo - 1; i >= 0; i--) {
      for (let j = mn - 1; j >= 0; j--) {
        dp[i * w + j] = orig[oLo + i] === next[nLo + j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < mo && j < mn) {
      if (orig[oLo + i] === next[nLo + j]) { pairs.set(oLo + i, nLo + j); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
  } else {
    let j = 0;
    for (let i = 0; i < mo && j < mn; i++) {
      const stop = Math.min(mn, j + 64);
      for (let k = j; k < stop; k++) {
        if (orig[oLo + i] === next[nLo + k]) { pairs.set(oLo + i, nLo + k); j = k + 1; break; }
      }
    }
  }
}

// Indices (into `seq`) of the longest strictly increasing subsequence, O(K log K).
function lisIndices(seq) {
  const tails = [], prev = new Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1; else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }
  const out = [];
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = prev[k]) out.push(k);
  return out.reverse();
}

// Pair unchanged lines (orig index -> next index): prefix/suffix trim, then patience
// unique-line anchors (LIS), then bounded LCS inside each gap.
function pairLines(orig, next) {
  const pairs = new Map();
  const o = orig.length, n = next.length;
  let pre = 0;
  while (pre < o && pre < n && orig[pre] === next[pre]) { pairs.set(pre, pre); pre++; }
  let suf = 0;
  while (suf < o - pre && suf < n - pre && orig[o - 1 - suf] === next[n - 1 - suf]) {
    pairs.set(o - 1 - suf, n - 1 - suf);
    suf++;
  }
  const oEnd = o - suf, nEnd = n - suf;
  if (pre >= oEnd || pre >= nEnd) return pairs;

  const countOrig = new Map(), countNext = new Map(), posNext = new Map();
  for (let i = pre; i < oEnd; i++) countOrig.set(orig[i], (countOrig.get(orig[i]) ?? 0) + 1);
  for (let j = pre; j < nEnd; j++) {
    countNext.set(next[j], (countNext.get(next[j]) ?? 0) + 1);
    posNext.set(next[j], j);
  }
  const cand = [];
  for (let i = pre; i < oEnd; i++) {
    if (countOrig.get(orig[i]) === 1 && countNext.get(orig[i]) === 1) cand.push([i, posNext.get(orig[i])]);
  }
  const anchors = lisIndices(cand.map((c) => c[1])).map((k) => cand[k]);
  let oPrev = pre, nPrev = pre;
  for (const [ai, aj] of anchors) {
    alignGap(orig, next, oPrev, ai, nPrev, aj, pairs);
    pairs.set(ai, aj);
    oPrev = ai + 1;
    nPrev = aj + 1;
  }
  alignGap(orig, next, oPrev, oEnd, nPrev, nEnd, pairs);
  return pairs;
}

// Re-apply line endings to LF text. Mixed files keep each untouched line's original
// terminator; edited or inserted lines use the file's dominant ending.
export function restoreEol(lfText, eolSpec, originalRawText = null) {
  const text = toLF(lfText ?? "");
  let spec = eolSpec;
  if ((spec === "\r\n" || spec === "\n") && typeof originalRawText === "string") {
    const detected = detectEol(originalRawText);
    if (typeof detected === "object") spec = detected;
  }
  if (spec === "\r\n") return text.replace(/\n/g, "\r\n");
  if (!spec || spec === "\n" || typeof spec !== "object" || spec.kind !== "mixed") return text;
  const orig = spec.lines ?? splitRawLinesWithEol(spec.raw);
  const next = text.split("\n");
  const pairs = pairLines(orig.map((l) => l.text), next);
  const byNext = new Map();
  for (const [i, j] of pairs) byNext.set(j, i);
  const defaultEol = spec.defaultEol || "\n";
  const n = next.length;
  const outEols = new Array(Math.max(0, n - 1));
  for (let j = 0; j < n - 1; j++) {
    const i = byNext.get(j);
    outEols[j] = (i === undefined ? "" : orig[i].eol) || defaultEol;
  }
  // "\r" + empty line + "\n" would re-parse as one "\r\n" and swallow the blank line.
  for (let j = n - 2; j >= 0; j--) {
    if (outEols[j] === "\r" && next[j + 1] === "" && j + 1 < n - 1 && outEols[j + 1].startsWith("\n")) {
      outEols[j] = outEols[j + 1];
    }
  }
  let out = "";
  for (let j = 0; j < n; j++) {
    out += next[j];
    if (j < n - 1) out += outEols[j];
  }
  return out;
}
export function resolveRelativePath(currentRel, href) {
  const rawHref = String(href ?? "").replace(/\\/g, "/");
  if (!rawHref || /^\/\//.test(rawHref)) return null;
  let baseParts = [];
  if (!rawHref.startsWith("/")) {
    baseParts = String(currentRel ?? "").replace(/\\/g, "/").split("/");
    baseParts.pop();
  }
  for (const seg of rawHref.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseParts.length === 0) return null;
      baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.length ? baseParts.join("/") : null;
}

export function trimPathSlash(p, { windows = null } = {}) {
  const clean = normSlash(p, { windows });
  if (/^(?:[a-z]:)?\/+$/i.test(clean)) return clean.replace(/\/+$/, "/");
  return clean.replace(/\/+$/, "");
}

export function baseName(p, opts = {}) {
  const clean = trimPathSlash(p, opts);
  return clean.endsWith("/") ? clean : clean.slice(clean.lastIndexOf("/") + 1);
}

function absParentDir(p, opts = {}) {
  const clean = trimPathSlash(p, opts);
  if (clean.endsWith("/")) return clean;
  if (/^\/\/[^/]+\/[^/]+$/.test(clean)) return clean;
  const slash = clean.lastIndexOf("/");
  if (slash === 0 || (slash === 2 && /^[a-z]:/i.test(clean))) return clean.slice(0, slash + 1);
  return slash < 0 ? "" : clean.slice(0, slash);
}

// Fold "." / ".." segments. UNC share roots (`//server/share`) stay intact and are never popped.
export function normalizeAbsPath(p, { windows = null } = {}) {
  const clean = normSlash(p, { windows });
  let prefix, rest, unc = false;
  // Only Windows paths have UNC share roots; on POSIX normSlash already collapsed "//" to "/".
  const u = windows === false ? null : /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/.exec(clean);
  if (u) {
    prefix = u[1];
    rest = u[2] ?? "";
    unc = true;
  } else {
    const m = /^([a-z]:\/|\/)(.*)$/i.exec(clean);
    if (!m) return null;
    prefix = m[1];
    rest = m[2];
  }
  const stack = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (unc) return stack.length ? `${prefix}/${stack.join("/")}` : prefix;
  return prefix + stack.join("/");
}

export function cleanRawLinkPath(raw, { cwd = "", homeDir = "", on = null, windows = null } = {}) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let s = raw.trim();
  if (/^(?:vscode|cursor):\/\/file\//i.test(s)) {
    if (on) return null;
    s = editorUrlToPath(s, { windows });
    if (!s) return null;
  } else if (/^file:/i.test(s)) {
    // Reject local Windows drive or SMB UNC file: URIs when targeting a POSIX remote SSH machine.
    if (on && windows === false && (/^file:(?:\/\/\/?)?[a-zA-Z]:/i.test(s) || /^file:\/\/(?!localhost(?:\/|$))[^/]+/i.test(s))) {
      return null;
    }
    s = fileUrlToPath(s, { windows });
    if (!s) return null;
    s = s.replace(/(\.(?:md|markdown|mdx|mdc|qmd|rmd|jsonl|ndjson|ipynb|csv|tsv|tab|psv|svg|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|pdf|xlsx|xlsm|docx|pptx|parquet|zip|jar|whl|tar|tgz|[a-z0-9]+\.gz))(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))$/i, "$1");
  } else {
    if (on && windows === false && (/^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s))) return null;
    s = s.replace(/(\.(?:md|markdown|mdx|mdc|qmd|rmd|jsonl|ndjson|ipynb|csv|tsv|tab|psv|svg|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|pdf|xlsx|xlsm|docx|pptx|parquet|zip|jar|whl|tar|tgz|[a-z0-9]+\.gz))(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))?(?:\?[^#\s]*)?(?:#[^\s]*)?$/i, "$1");
  }

  s = trimPathSlash(s, { windows });
  if (!s) return null;

  if (s === "~" || s.startsWith("~/")) {
    if (on || !homeDir) return null;
    const baseHome = trimPathSlash(homeDir, { windows });
    if (!baseHome) return null;
    s = s === "~" ? baseHome : `${baseHome}/${s.slice(2)}`;
  } else if (s === "$HOME" || s.startsWith("$HOME/") || s === "${HOME}" || s.startsWith("${HOME}/")) {
    if (on || !homeDir) return null;
    const baseHome = trimPathSlash(homeDir, { windows });
    if (!baseHome) return null;
    const rest = s.startsWith("${HOME}") ? s.slice(7) : s.slice(5);
    s = rest ? `${baseHome}${rest}` : baseHome;
  }

  if (/^(?:[a-z]:\/|\/)/i.test(s)) return normalizeAbsPath(s, { windows });
  if (!cwd) return null;
  const baseCwd = trimPathSlash(cwd, { windows });
  if (!/^(?:[a-z]:\/|\/)/i.test(baseCwd)) return null;
  return normalizeAbsPath(`${baseCwd}/${s}`, { windows });
}

// Parse the argument of `file-viewer.open:<arg>` into `{ root, path, anchor? }` (or null).
// Strips trailing `#fragment`, `?query`, and `:line[:col]` / `:a-b` / `(line,col)` suffixes while
// preserving literal `#` / `?` in parent directories and filenames (e.g. `notes#draft.md`,
// POSIX `notes?draft.md`). Pass `literal: true` to resolve `~` / `$HOME` / `..` without stripping suffixes.
export function parseOpenCommandArg(rawArg, { fallbackRoot = "", homeDir = "", on = null, windows = false, literal = false } = {}) {
  if (typeof rawArg !== "string") return null;
  const raw = rawArg.trim();
  if (!raw) return null;

  const winHint = Boolean(windows) || (!on && (isWinStart(raw) || isWinStart(String(fallbackRoot))));
  let anchor = null;
  let s = raw;

  if (/^file:/i.test(raw)) {
    if (literal) return null;
    if (on && !windows && (/^file:(?:\/\/\/?)?[a-zA-Z]:/i.test(raw) || /^file:\/\/(?!localhost(?:\/|$))[^/]+/i.test(raw))) {
      return null;
    }
    anchor = extractMarkdownHeadingAnchor(raw);
    const decoded = fileUrlToPath(raw, { windows: on ? Boolean(windows) : (winHint || null) });
    if (!decoded) return null;
    s = decoded.replace(/(\.(?:md|markdown|mdx|mdc|qmd|rmd|jsonl|ndjson|ipynb|csv|tsv|tab|psv|svg|png|jpe?g|gif|webp|bmp|ico|tiff?|avif|pdf|xlsx|xlsm|docx|pptx|parquet|zip|jar|whl|tar|tgz|[a-z0-9]+\.gz))(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))$/i, "$1");
  } else if (literal) {
    const lastSep = Math.max(raw.lastIndexOf("/"), winHint ? raw.lastIndexOf("\\") : -1);
    const basePart = lastSep >= 0 ? raw.slice(lastSep + 1) : raw;
    if (!basePart) return null;
    const checkBase = lastSep < 0 && DRIVE_RE.test(basePart) ? basePart.slice(2) : basePart;
    if (winHint && /[?:]/.test(checkBase)) return null;
  } else {
    const mdRe = winHint
      ? /^((?:.*[\\/])?[^\\/]*?\.(?:md|markdown|mdx|mdc))((?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))?(?:\?[^#]*)?(?:#.*)?)$/i
      : /^((?:.*\/)?[^/]*?\.(?:md|markdown|mdx|mdc))((?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))?(?:\?[^#]*)?(?:#.*)?)$/i;
    const mdMatch = mdRe.exec(raw);
    if (mdMatch) {
      s = mdMatch[1];
      anchor = mdMatch[2] ? extractMarkdownHeadingAnchor(`x.md${mdMatch[2]}`) : null;
    } else {
      const noLineFrag = raw.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "");
      const lastSep = Math.max(noLineFrag.lastIndexOf("/"), winHint ? noLineFrag.lastIndexOf("\\") : -1);
      const dirPart = lastSep >= 0 ? noLineFrag.slice(0, lastSep + 1) : "";
      let basePart = lastSep >= 0 ? noLineFrag.slice(lastSep + 1) : noLineFrag;
      if (!basePart) return null;
      const hasExt = (name) => /^.+\.[A-Za-z0-9]{1,15}$/.test(name);
      const hashIdx = basePart.lastIndexOf("#");
      if (hashIdx > 0) {
        const stem = basePart.slice(0, hashIdx);
        const frag = basePart.slice(hashIdx + 1);
        if (hasExt(stem) || !hasExt(frag)) {
          basePart = stem;
        }
      }
      if (winHint) {
        basePart = basePart.replace(/\?.*$/, "");
      } else {
        const qIdx = basePart.indexOf("?");
        if (qIdx > 0) {
          const stem = basePart.slice(0, qIdx);
          const qTail = basePart.slice(qIdx + 1);
          if (hasExt(stem) || qTail.includes("=") || !hasExt(qTail)) {
            basePart = stem;
          }
        }
      }
      const suffix = /(?::\d+(?::\d+|-\d+)?|\(\d+(?:,\d+)?\))$/.exec(basePart);
      const minIdx = lastSep < 0 && /^[a-zA-Z]:/.test(basePart) ? 2 : 1;
      if (suffix && suffix.index >= minIdx) basePart = basePart.slice(0, suffix.index);
      if (!basePart) return null;
      s = dirPart + basePart;
    }
  }

  if (s === "~" || s.startsWith("~/") || (winHint && s.startsWith("~\\")) || s === "$HOME" || s.startsWith("$HOME/") || s === "${HOME}" || s.startsWith("${HOME}/")) {
    if (on || !homeDir) return null;
    const baseHome = trimPathSlash(homeDir, { windows: winHint || null });
    if (!baseHome) return null;
    const rest = s.startsWith("${HOME}") ? s.slice(7) : s.startsWith("$HOME") ? s.slice(5) : s.slice(1);
    s = rest ? `${baseHome}${/^[\\/]/.test(rest) ? "" : "/"}${winHint ? rest.replace(/\\/g, "/") : rest}` : baseHome;
  }

  const isAbs = DRIVE_RE.test(s) || (winHint && s.startsWith("\\\\")) || s.startsWith("/");
  if (isAbs) {
    const win = Boolean(windows) || (!on && isWinStart(s));
    const abs = normalizeAbsPath(s, { windows: win });
    if (!abs) return null;
    const wopts = { windows: win };
    const path = baseName(abs, wopts);
    const root = absParentDir(abs, wopts);
    if (!root || !path) return null;
    return { root, path, ...(anchor ? { anchor } : {}) };
  }

  if (!fallbackRoot) return null;
  const win = Boolean(windows) || (!on && isWinStart(String(fallbackRoot)));
  const wopts = { windows: win };
  const base = trimPathSlash(fallbackRoot, wopts);
  const rel = normSlash(s, wopts).replace(/^(?:\.\/)+/, "");
  if (!rel || rel.endsWith("/")) return null;
  const segs = rel.split("/");
  if (segs.includes("..")) {
    const abs = /^(?:[a-z]:\/|\/)/i.test(base) ? normalizeAbsPath(`${base}/${rel}`, wopts) : null;
    if (!abs) return null;
    const inside = relativeTo(abs, base, wopts);
    if (inside) return { root: base, path: inside, ...(anchor ? { anchor } : {}) };
    const path = baseName(abs, wopts);
    const root = absParentDir(abs, wopts);
    if (!root || !path) return null;
    return { root, path, ...(anchor ? { anchor } : {}) };
  }
  return { root: base, path: rel, ...(anchor ? { anchor } : {}) };
}

function relativeUnderRoot(absPath, root, opts = {}) {
  if (!root) return null;
  const cleanRoot = trimPathSlash(root, opts);
  if (!cleanRoot) return null;
  const rel = relativeTo(absPath, cleanRoot, opts);
  return rel === null ? null : { root: cleanRoot, path: rel };
}

export function resolveTerminalMarkdownLink({ link, source, spaces = [], panes = [], homeDir = "", platform = "", wsl = false } = {}) {
  if (!link) return null;
  const isFileLink = link.kind === "file";
  const urlStr = link.kind === "url" ? String(link.url || link.raw || "") : "";
  const isEditorUrl = link.kind === "url" && /^(?:vscode|cursor):\/\/file\//i.test(urlStr);
  if (!isFileLink && !isEditorUrl) return null;

  const targetSpace = (source?.space && spaces.find((s) => s.id === source.space))
    || spaces.find((s) => s.active)
    || null;
  if (!targetSpace?.id) return null;

  const on = isEditorUrl ? null : (source?.machine !== undefined ? (source.machine ?? null) : (targetSpace.machine ?? null));
  if (isEditorUrl && source?.machine) return null;

  const tabIds = new Set((targetSpace.tabs ?? []).map((t) => t.id));
  const liveSpaceCwd = panes.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || targetSpace.folder || "";
  // Unverified relative paths require the clicked terminal's actual cwd (never guess another pane's cwd).
  const fallbackCwd = source?.cwd || "";

  const cwdHint = source?.cwd || ((targetSpace.machine ?? null) === on ? liveSpaceCwd : "") || "";
  const verified = isFileLink && typeof link.path === "string" && link.path.trim() ? link.path : "";
  const rawInput = isEditorUrl ? urlStr : String(link.raw ?? "");
  const sameMachineSpaceFolder = (targetSpace.machine ?? null) === on ? (targetSpace.folder || "") : "";
  // Determine remote host OS from verified/cwd/same-machine space paths (never from a local Windows space or URI).
  const windows = on
    ? [verified, cwdHint, sameMachineSpaceFolder].some((p) => DRIVE_RE.test(p) || /^\\\\/.test(p))
    : (/^[a-zA-Z]:[\\/]/.test(cwdHint) || /^\\\\|^\/\//.test(cwdHint) || (platform === "windows" && !wsl));
  const wopts = { windows };

  let absPath = null;
  // Verified paths are kept byte-for-byte: legitimate filenames may end in a space.
  if (verified) {
    // Herdr already verified this path on disk: keep it literal (no lexical ".." folding).
    if (/^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(verified)) {
      absPath = trimPathSlash(verified, wopts) || null;
    } else {
      const base = source?.cwd || ((targetSpace.machine ?? null) === on ? liveSpaceCwd : "");
      absPath = base ? normalizeAbsPath(`${trimPathSlash(base, wopts)}/${normSlash(verified, wopts)}`, wopts) : null;
    }
  } else {
    absPath = cleanRawLinkPath(rawInput, { cwd: fallbackCwd, homeDir, on, windows });
  }

  if (!absPath || !VIEWER_LINK_RE.test(absPath)) return null;
  const anchor = MD_RE.test(absPath) ? extractMarkdownHeadingAnchor(rawInput) : null;

  const candidateRoots = [];
  if ((targetSpace.machine ?? null) === on) {
    if (liveSpaceCwd) candidateRoots.push(liveSpaceCwd);
    if (targetSpace.folder) candidateRoots.push(targetSpace.folder);
  }
  if ((source?.machine ?? null) === on && source?.cwd) {
    candidateRoots.push(source.cwd);
  }

  for (const candidate of candidateRoots) {
    const rel = relativeUnderRoot(absPath, candidate, wopts);
    if (rel) {
      return {
        spaceId: targetSpace.id,
        spaceActive: Boolean(targetSpace.active),
        root: rel.root,
        path: rel.path,
        absPath,
        on,
        ...(anchor ? { anchor } : {}),
      };
    }
  }

  const dir = absParentDir(absPath, wopts);
  const file = baseName(absPath, wopts);
  if (!dir || !file) return null;
  return {
    spaceId: targetSpace.id,
    spaceActive: Boolean(targetSpace.active),
    root: dir,
    path: file,
    absPath,
    on,
    ...(anchor ? { anchor } : {}),
  };
}

// True when `fullPath` sits under the Files tree watcher root published on the bus.
export function isWatchedByFilesTree(fullPath, watchedRoot, opts = {}) {
  if (!watchedRoot?.root || watchedRoot.on) return false;
  const windows = opts.windows ?? (isWinLike(String(watchedRoot.root)) || isWinLike(String(fullPath ?? "")));
  return relativeTo(fullPath, watchedRoot.root, { windows }) !== null;
}

// Resolve a link clicked inside the viewer to `{ root, path }`. Links may climb above
// `entry.root` (the target then gets its own parent directory as root).
export function resolveLinkTarget(entry, href, { windows } = {}) {
  if (!entry?.root || typeof entry.path !== "string") return null;
  const wopts = { windows };
  let h = String(href ?? "").trim().split("#")[0].split("?")[0];
  if (!h) return null;
  let targetAbs;
  if (/^file:/i.test(h)) {
    const p = fileUrlToPath(h, wopts);
    targetAbs = p && normalizeAbsPath(p, wopts);
  } else {
    if (/^[a-z][a-z0-9+.-]+:/i.test(h) || h.startsWith("//")) return null;
    try { h = decodeURIComponent(h); } catch { /* keep raw */ }
    if (windows !== false) h = h.replace(/\\/g, "/");
    if (h.startsWith("/")) {
      targetAbs = normalizeAbsPath(joinPath(entry.root, h.slice(1), wopts), wopts);
    } else {
      const currentFileAbs = joinPath(entry.root, entry.path, wopts);
      const currentDirAbs = parentDir(currentFileAbs, wopts);
      targetAbs = normalizeAbsPath(joinPath(currentDirAbs, h, wopts), wopts);
    }
  }
  if (!targetAbs) return null;
  const rel = relativeTo(targetAbs, entry.root, wopts);
  if (rel !== null) return { root: entry.root, path: rel };
  const dir = parentDir(targetAbs, wopts), file = baseName(targetAbs, wopts);
  return dir && file ? { root: dir, path: file } : null;
}

export function resolveWikilinkTargets(entry, url, opts = {}) {
  const match = /^wikilink:\/\/([^#]+)(?:#(.*))?$/i.exec(url);
  if (!match) return [];
  const [, encoded, anchor] = match;
  try {
    if (!decodeURIComponent(encoded).trim() || /[\0\r\n]/.test(decodeURIComponent(encoded))) return [];
  } catch { return []; }
  const seen = new Set();
  const targets = [];
  for (const path of [encoded, encoded + ".md"]) {
    for (const href of [path, "/" + path]) {
      const target = resolveLinkTarget(entry, href, opts);
      if (!target) continue;
      const key = normKey(joinPath(target.root, target.path, opts), opts);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ ...target, ...(anchor ? { anchor } : {}) });
    }
  }
  return targets;
}

// Lossless Markdown block splitter: `doc.leading + doc.blocks.map(b => b.raw + b.sep).join("") === text`.
const QUOTE_PREFIX = /^ {0,3}> ?/;
const CALLOUT_HEADER = /^ {0,3}>[ \t]*\[!([a-z][\w-]*)\]([+-])?(?:[ \t]+(.*))?$/i;
const CALLOUT_TYPES = [
  ["note"], ["abstract", "summary", "tldr"], ["info"], ["todo"],
  ["tip", "hint", "important"], ["success", "check", "done"], ["question", "help", "faq"],
  ["warning", "caution", "attention"], ["danger", "failure", "fail", "missing", "error"],
  ["example"], ["quote", "cite"],
];

export function parseCalloutBlock(rawBlock) {
  const [header, ...bodyLines] = toLF(rawBlock).split("\n");
  const match = CALLOUT_HEADER.exec(header);
  if (!match) return null;
  const type = match[1].toLowerCase();
  const group = type === "bug" ? "danger" : CALLOUT_TYPES.find((aliases) => aliases.includes(type))?.[0] ?? "note";
  const icon = "callout-" + (type === "bug" ? type : group);
  const title = match[3]?.trim() || (type === "tldr" || type === "faq" ? type.toUpperCase() : type[0].toUpperCase() + type.slice(1));
  return {
    type, group, icon, title,
    foldable: Boolean(match[2]),
    collapsed: match[2] === "-",
    body: bodyLines.map((line) => line.replace(QUOTE_PREFIX, "")).join("\n"),
  };
}

function propertyScalars(text, list = false) {
  const values = [];
  let value = "", quote = "", quoted = false, closed = false;
  const push = () => {
    if (!quoted && !value.trim()) return false;
    values.push(quoted ? value : value.trim());
    value = ""; quoted = false; closed = false;
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (quote) {
      if (quote === "'" && ch === "'" && next === "'") { value += ch; i++; }
      else if (quote === "\"" && ch === "\\") {
        const escaped = { n: "\n", r: "\r", t: "\t", "\"": "\"", "\\": "\\" };
        if (!Object.hasOwn(escaped, next)) return null;
        value += escaped[next]; i++;
      } else if (ch === quote) { quote = ""; closed = true; }
      else value += ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) break;
    else if (list && ch === ",") { if (!push()) return null; }
    else if (closed) { if (!/\s/.test(ch)) return null; }
    else if ((ch === "'" || ch === "\"") && !value.trim()) { quote = ch; quoted = true; value = ""; }
    else if ((list && /[\[\]{}]/.test(ch)) || (ch === ":" && /\s/.test(next ?? ""))) return null;
    else value += ch;
  }
  if (quote) return null;
  push();
  return values;
}

export function parseFrontmatterProperties(rawBlock) {
  const lines = toLF(rawBlock).split("\n");
  while (lines.length > 1 && !lines.at(-1).trim()) lines.pop();
  if (lines.length < 2 || lines[0].trim() !== "---" || !/^(---|\.\.\.)$/.test(lines.at(-1).trim())) return null;
  const result = [];
  let pending = null, listIndent = null;
  for (const line of lines.slice(1, -1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const item = /^( *)-[ \t]+(.+)$/.exec(line);
    if (item && pending) {
      listIndent ??= item[1].length;
      if (listIndent !== item[1].length || /^[\[\]{}>|&*!]/.test(item[2].trim())) return null;
      const values = propertyScalars(item[2]);
      if (values?.length !== 1) return null;
      pending.isList = true;
      pending.values.push(values[0]);
      continue;
    }
    const match = /^([^ \t#][^:]*):(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!match) return null;
    const keys = propertyScalars(match[1]);
    if (keys?.length !== 1 || !keys[0].trim()) return null;
    const value = match[2]?.trim() ?? "";
    const inline = /^\[(.*)\](?:[ \t]+#.*)?$/.exec(value);
    if (!inline && /^[\[\]{}>|&*!]/.test(value)) return null;
    const values = propertyScalars(inline ? inline[1] : value, Boolean(inline));
    if (!values) return null;
    const row = { key: keys[0], values, isList: Boolean(inline) };
    result.push(row);
    pending = !inline && !values.length ? row : null;
    listIndent = null;
  }
  return result;
}

const DISPLAY_MATH = /^ {0,3}\$\$(?:[ \t]*(\S.*?)\$\$)?[ \t]*$/;
const MATH_DELIMITER = /^ {0,3}\$\$[ \t]*$/;
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*(.*)$/;

export function extractDisplayMath(rawBlock) {
  const lines = toLF(rawBlock).split("\n");
  const opener = DISPLAY_MATH.exec(lines[0]);
  if (!opener) return null;
  if (opener[1] !== undefined && lines.length === 1) return opener[1].trim();
  return opener[1] === undefined && lines.length > 1 && MATH_DELIMITER.test(lines.at(-1))
    ? lines.slice(1, -1).join("\n").trim() : null;
}

export function parseMarkdownBlocks(text, { frontmatter = true } = {}) {
  if (!text) return { leading: "", blocks: [] };
  const rawLines = splitRawLinesWithEol(text);
  const lines = rawLines.map((line) => line.text);
  const starts = new Array(lines.length);
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = pos;
    pos += lines[i].length + rawLines[i].eol.length;
  }
  const lineEnd = (idx) => starts[idx] + lines[idx].length;

  let i = 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  if (i >= lines.length) return { leading: text, blocks: [] };
  const leading = text.slice(0, starts[i]);
  const blocks = [];

  const isFenceStart = (l) => /^ {0,3}(`{3,})[^`]*$/.exec(l) || /^ {0,3}(~{3,}).*$/.exec(l);
  const isHeading = (l) => /^ {0,3}#{1,6}(\s|$)/.test(l);
  const isHr = (l) => /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(l);
  const isQuote = (l) => /^ {0,3}>/.test(l);
  const isListItem = (l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l);
  const isSetextUnderline = (l) => /^ {0,3}(?:=+|-+)\s*$/.test(l);
  const isTableSep = (l) => /^ {0,3}\|?[\s:|-]+\|[\s:|-]*$/.test(l) && l.includes("-");
  const mathDelims = text.includes("$$") ? [] : null;
  if (mathDelims) {
    for (let idx = 0; idx < lines.length; idx++) {
      if (MATH_DELIMITER.test(lines[idx])) mathDelims.push(idx);
    }
  }
  const mathEnd = (start) => {
    if (!mathDelims || !lines[start].includes("$$")) return -1;
    const opener = DISPLAY_MATH.exec(lines[start]);
    if (!opener) return -1;
    if (opener[1] !== undefined) return start;
    let lo = 0, hi = mathDelims.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (mathDelims[mid] <= start) lo = mid + 1; else hi = mid;
    }
    return lo < mathDelims.length ? mathDelims[lo] : -1;
  };
  const isFootnoteContinuation = (l) => /^(?: {4}|\t)/.test(l) && l.trim() !== "";

  while (i < lines.length) {
    const bStart = i;
    let bEnd = i;
    let kind = "paragraph";
    const line = lines[i];

    let mEnd = -1;
    if (frontmatter && i === 0 && line.trim() === "---") {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== "---" && lines[j].trim() !== "...") j++;
      if (j < lines.length) {
        kind = "frontmatter";
        bEnd = j;
      } else {
        kind = "hr";
      }
    } else if (isFenceStart(line)) {
      const m = isFenceStart(line);
      const ch = m[1][0], len = m[1].length;
      const closeRe = new RegExp(`^ {0,3}${ch}{${len},}\\s*$`);
      let j = i + 1;
      while (j < lines.length && !closeRe.test(lines[j])) j++;
      kind = "code";
      bEnd = Math.min(j, lines.length - 1);
    } else if ((mEnd = mathEnd(i)) >= i) {
      kind = "math";
      bEnd = mEnd;
    } else if (FOOTNOTE_DEFINITION.test(line)) {
      kind = "footnote";
      for (let j = i + 1; j < lines.length; j++) {
        if (isFootnoteContinuation(lines[j])) bEnd = j;
        else if (lines[j].trim()) break;
      }
    } else if (isHeading(line)) {
      kind = "heading";
    } else if (isHr(line)) {
      kind = "hr";
    } else if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      kind = "table";
      let j = i + 1;
      while (
        j + 1 < lines.length &&
        lines[j + 1].trim() !== "" &&
        lines[j + 1].includes("|") &&
        !isFenceStart(lines[j + 1]) &&
        !isHeading(lines[j + 1]) &&
        !isHr(lines[j + 1]) &&
        !isQuote(lines[j + 1])
      ) j++;
      bEnd = j;
    } else if (isQuote(line)) {
      kind = "quote";
      let j = i;
      while (j + 1 < lines.length && lines[j + 1].trim() !== "" && isQuote(lines[j + 1])) j++;
      bEnd = j;
    } else if (isListItem(line)) {
      kind = "list";
      let j = i;
      while (j + 1 < lines.length && lines[j + 1].trim() !== "") {
        const next = lines[j + 1];
        const indented = /^\s{2,}\S/.test(next);
        if (!indented && (isHr(next) || isFenceStart(next) || isHeading(next) || FOOTNOTE_DEFINITION.test(next))) break;
        if (!isListItem(next) && !indented) break;
        j++;
      }
      bEnd = j;
    } else {
      kind = "paragraph";
      let j = i;
      while (
        j + 1 < lines.length &&
        lines[j + 1].trim() !== "" &&
        !isSetextUnderline(lines[j + 1]) &&
        !isFenceStart(lines[j + 1]) &&
        !isHeading(lines[j + 1]) &&
        !isHr(lines[j + 1]) &&
        !isQuote(lines[j + 1]) &&
        !isListItem(lines[j + 1]) &&
        !FOOTNOTE_DEFINITION.test(lines[j + 1]) &&
        mathEnd(j + 1) < 0 &&
        !(lines[j + 1].includes("|") && j + 2 < lines.length && isTableSep(lines[j + 2]))
      ) {
        j++;
      }
      if (j + 1 < lines.length && isSetextUnderline(lines[j + 1])) {
        j++;
        kind = "heading";
      }
      bEnd = j;
    }

    let next = bEnd + 1;
    while (next < lines.length && lines[next].trim() === "") next++;
    const rawStart = starts[bStart];
    const rawEnd = lineEnd(bEnd);
    const sepEnd = next < lines.length ? starts[next] : text.length;
    blocks.push({
      kind,
      raw: text.slice(rawStart, rawEnd),
      sep: text.slice(rawEnd, sepEnd),
    });
    i = next;
  }

  return { leading, blocks };
}

export function serializeBlocks(doc) {
  return (doc.leading ?? "") + doc.blocks.map((b) => b.raw + b.sep).join("");
}

export const headingSlug = (text) => String(text ?? "").trim().toLowerCase()
  .replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-").replace(/-+/g, "-");

function cleanHeadingLabel(rawTitle) {
  let s = stripExtendedComments(String(rawTitle ?? ""));
  s = s.replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => (alias ?? target).trim());
  s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target, alias) => (alias ?? target).trim());
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/(\*\*|__|~~|==|\*|_)/g, "");
  return s.trim();
}

export function extractOutlineTree(parsedDoc) {
  const blocks = Array.isArray(parsedDoc) ? parsedDoc : parsedDoc?.blocks ?? [];
  let charOffset = typeof parsedDoc?.leading === "string" ? parsedDoc.leading.length : 0;
  const roots = [];
  const stack = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    const startOffset = charOffset;
    charOffset += (b?.raw?.length ?? 0) + (b?.sep?.length ?? 0);
    if (b?.kind !== "heading") continue;
    const lines = String(b.raw ?? "").split("\n");
    const first = lines[0] ?? "";
    let level = 1;
    let rawTitle = first;
    const atx = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+\s*)?$/.exec(first);
    if (atx) {
      level = atx[1].length;
      rawTitle = atx[2] ?? "";
    } else if (lines.length > 1) {
      level = /^ {0,3}=+/.test(lines[1]) ? 1 : 2;
      rawTitle = first.trim();
    }
    const text = cleanHeadingLabel(rawTitle);
    if (!text) continue;
    const node = {
      id: `h-${idx}`,
      level,
      text,
      slug: headingSlug(text),
      blockIdx: idx,
      charOffset: startOffset,
      children: [],
    };
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

export function filterOutlineTree(nodes, rawQuery) {
  const q = String(rawQuery ?? "").trim().toLowerCase();
  if (!q) return nodes ?? [];
  const walk = (list) => {
    const out = [];
    for (const node of list ?? []) {
      const selfMatch = node.text.toLowerCase().includes(q);
      const kids = walk(node.children);
      if (selfMatch || kids.length) out.push({ ...node, children: kids });
    }
    return out;
  };
  return walk(nodes);
}

export function collectParentIds(nodes, out = new Set()) {
  for (const node of nodes ?? []) {
    if (node.children?.length) {
      out.add(node.id);
      collectParentIds(node.children, out);
    }
  }
  return out;
}

function quotePrefixLength(line, depth) {
  let length = 0;
  while (depth-- > 0) {
    const match = QUOTE_PREFIX.exec(line.slice(length));
    if (!match) return -1;
    length += match[0].length;
  }
  return length;
}

function fencedRanges(text) {
  const ranges = [];
  let open = null, offset = 0;
  for (const { text: line, eol } of splitRawLinesWithEol(text)) {
    const prefix = /^(?: {0,3}> ?)*/.exec(line)[0];
    const depth = prefix.split(">").length - 1;
    if (open && depth < open.depth) {
      ranges.push([open.start, offset]);
      open = null;
    }
    const body = line.slice(prefix.length);
    const fence = /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/.exec(body);
    const end = offset + line.length + eol.length;
    if (open) {
      if (depth === open.depth && fence?.[1][0] === open.marker[0]
        && fence[1].length >= open.marker.length && !fence[2].trim()) {
        ranges.push([open.start, end]);
        open = null;
      }
    } else if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      open = { start: offset, marker: fence[1], depth };
    }
    offset = end;
  }
  if (open) ranges.push([open.start, text.length]);
  return ranges;
}

// Walk comments and code in source order so delimiters inside either stay inert.
function visitExtendedText(text, plain, comment, code) {
  const fences = fencedRanges(text);
  const ticks = [...text.matchAll(/`+/g)];
  const nextTick = new Map(), nextByLength = new Map();
  for (let i = ticks.length - 1; i >= 0; i--) {
    const { index, 0: run } = ticks[i];
    nextTick.set(index, nextByLength.get(run.length));
    nextByLength.set(run.length, index);
  }
  const tokens = /\\[\\`%$!=\[\]]|`+|%%/g;
  let start = 0, fenceIdx = 0, result = "";
  while (true) {
    while (fences[fenceIdx]?.[1] <= start) fenceIdx++;
    const fence = fences[fenceIdx];
    const token = tokens.exec(text);
    let index = token?.index ?? text.length, end, handler = code;
    if (fence && fence[0] <= index) {
      index = Math.max(start, fence[0]);
      end = fence[1];
    } else if (!token) break;
    else if (token[0] === "%%") {
      const closing = text.indexOf("%%", index + 2);
      if (closing < 0) continue;
      end = closing + 2;
      handler = comment;
    } else if (token[0][0] === "`") {
      const closing = nextTick.get(index);
      if (!(closing < (fence?.[0] ?? text.length))) continue;
      end = closing + token[0].length;
    } else end = tokens.lastIndex;
    result += plain(text.slice(start, index)) + handler(text.slice(index, end));
    tokens.lastIndex = start = end;
  }
  return result + plain(text.slice(start));
}

const unchanged = (text) => text;

export function stripExtendedComments(raw, { preserveOffsets = false } = {}) {
  const s = String(raw ?? "");
  if (!s.includes("%%")) return s;
  return visitExtendedText(s, unchanged, (comment) => preserveOffsets
    ? comment.replace(/[^\r\n]/g, "\0")
    : "", unchanged);
}

export function extractFootnoteDefinitions(text, { commentsStripped = false, parsedDoc = null } = {}) {
  const rawText = String(text ?? "");
  if (!rawText.includes("[^")) return new Map();
  const definitions = new Map();
  const addFootnote = (rawBlock) => {
    const [line, ...continuation] = toLF(rawBlock).split("\n");
    const [, id, body] = FOOTNOTE_DEFINITION.exec(line);
    if (!definitions.has(id)) definitions.set(id, [body, ...continuation.map((l) => l.replace(/^(?: {4}|\t)/, ""))].join("\n").trim());
  };
  if (commentsStripped && parsedDoc && !rawText.includes("\0")) {
    const walkBlocks = (blocks) => {
      for (const block of blocks) {
        if (block.kind === "footnote") addFootnote(block.raw);
        else if (block.kind === "quote") {
          const callout = parseCalloutBlock(block.raw);
          if (callout && callout.body.includes("[^")) {
            walkBlocks(parseMarkdownBlocks(callout.body, { frontmatter: false }).blocks);
          }
        }
      }
    };
    walkBlocks(parsedDoc.blocks ?? []);
    return definitions;
  }
  const source = (commentsStripped ? rawText : stripExtendedComments(rawText, { preserveOffsets: true })).replaceAll("\0", "");
  const collect = (raw, frontmatter) => {
    const fences = fencedRanges(raw);
    const doc = parseMarkdownBlocks(raw, { frontmatter });
    let offset = doc.leading.length, fence = 0;
    for (const block of doc.blocks) {
      while (fences[fence]?.[1] <= offset) fence++;
      if (block.kind === "footnote" && !(fences[fence]?.[0] <= offset)) {
        addFootnote(block.raw);
      } else if (block.kind === "quote") {
        const callout = parseCalloutBlock(block.raw);
        if (callout && callout.body.includes("[^")) collect(callout.body, false);
      }
      offset += block.raw.length + block.sep.length;
    }
  };
  collect(source, true);
  return definitions;
}

const MATH_SYMBOLS = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ϵ", zeta: "ζ",
  eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν",
  xi: "ξ", omicron: "ο", pi: "π", varpi: "ϖ", rho: "ρ", sigma: "σ", varsigma: "ς", tau: "τ",
  upsilon: "υ", phi: "φ", varphi: "ϕ", chi: "χ", psi: "ψ", omega: "ω",
  Alpha: "Α", Beta: "Β", Gamma: "Γ", Delta: "Δ", Epsilon: "Ε", Zeta: "Ζ", Eta: "Η",
  Theta: "Θ", Iota: "Ι", Kappa: "Κ", Lambda: "Λ", Mu: "Μ", Nu: "Ν", Xi: "Ξ", Omicron: "Ο",
  Pi: "Π", Rho: "Ρ", Sigma: "Σ", Tau: "Τ", Upsilon: "Υ", Phi: "Φ", Chi: "Χ", Psi: "Ψ", Omega: "Ω",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈",
  times: "×", cdot: "·", pm: "±", to: "→", rightarrow: "→", Rightarrow: "⇒",
  sum: "∑", int: "∫", infty: "∞",
};
const SCRIPT_CHARS = "0123456789+-=()";
const SUPERSCRIPT = Object.fromEntries([...SCRIPT_CHARS + "in"].map((c, i) => [c, [..."⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁱⁿ"][i]]));
const SUBSCRIPT = Object.fromEntries([...SCRIPT_CHARS + "aeioxhklmnpst"].map((c, i) => [c, [..."₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑᵢₒₓₕₖₗₘₙₚₛₜ"][i]]));

export function formatMathUnicode(raw) {
  const source = String(raw ?? "");
  let pos = 0;
  const group = (depth) => {
    let out = "";
    while (pos < source.length) {
      const ch = source[pos++];
      if (ch === "}" && depth > 0) return { out, closed: true };
      if (ch === "{") {
        out += argument(depth, true) ?? ch;
      } else if (ch === "_" || ch === "^") {
        const value = argument(depth);
        const glyphs = ch === "_" ? SUBSCRIPT : SUPERSCRIPT;
        out += value && [...value].every((c) => Object.hasOwn(glyphs, c)) ? [...value].map((c) => glyphs[c]).join("")
          : value ? ch + (value.length === 1 ? value : "(" + value + ")") : ch;
      } else if (ch === "\\") {
        const command = /^[a-zA-Z]+/.exec(source.slice(pos))?.[0] ?? "";
        pos += command.length;
        if (command === "frac") {
          const start = pos, top = argument(depth), bottom = top === null ? null : argument(depth);
          if (bottom !== null) {
            const term = (value) => /^[\p{L}\p{N}]+$/u.test(value) ? value : "(" + value + ")";
            out += term(top) + "⁄" + term(bottom);
          } else { pos = start; out += "\\frac"; }
        } else if (command === "sqrt") {
          const value = argument(depth);
          out += "√" + (value === null ? "" : value.length === 1 ? value : "(" + value + ")");
        } else out += Object.hasOwn(MATH_SYMBOLS, command) ? MATH_SYMBOLS[command] : ch + command;
      } else out += ch;
    }
    return { out, closed: false };
  };
  const argument = (depth, opened = false) => {
    if (depth >= 64) return null;
    const start = pos;
    if (!opened && source[pos] !== "{") {
      return /^[\p{L}\p{N}]$/u.test(source[pos] ?? "") ? source[pos++] : null;
    }
    if (!opened) pos++;
    const { out, closed } = group(depth + 1);
    if (closed) return out;
    pos = start;
    return null;
  };
  return group(0).out;
}

const markdownLabel = (text) => text.replace(/[\\`*_\[\]<>~]/g, "\\$&");
const encodeLinkPart = (text) => encodeURIComponent(text.toWellFormed()).replace(/[()]/g, (c) => c === "(" ? "%28" : "%29");
export const footnoteAnchor = (id) => "fn-" + encodeLinkPart(id);

function transformInlineText(text, footnotes) {
  return text.replace(/(!?)\[\[([^\]\r\n]+)\]\]|\[\^([^\s\]]+)\](?!:)|==([^\r\n]+?)==|(?<!\$)\$(?![\s$,])(?=\d+(?:[ \t]*[+^_=*<>\\])|[^\d])([^$\r\n]*?[^\s$])\$(?![\p{L}\p{N}$])/gu,
    (raw, embed, wiki, id, highlight, math) => {
      if (wiki !== undefined) {
        const [targetAndHeading, ...aliasParts] = wiki.split("|");
        const [target, ...headingParts] = targetAndHeading.trim().split("#");
        const heading = headingParts.join("#").trim();
        const anchor = headingSlug(heading);
        if (!target.trim() && !anchor) return raw;
        const display = aliasParts.join("|").trim() || target.trim() || heading;
        const href = target.trim()
          ? "wikilink://" + encodeLinkPart(target.trim()) + (anchor ? "#" + encodeLinkPart(anchor) : "")
          : "#" + encodeLinkPart(anchor);
        return "[" + (embed ? "↳ " : "") + markdownLabel(display) + "](" + href + ")";
      }
      if (id !== undefined) {
        if (footnotes && !footnotes.has(id)) return raw;
        const badge = /^[0-9]+$/.test(id) ? [...id].map((digit) => SUPERSCRIPT[digit]).join("") : "⁽" + markdownLabel(id) + "⁾";
        return "[" + badge + "](#" + footnoteAnchor(id) + ")";
      }
      if (highlight !== undefined) return highlight.trim() ? "**" + highlight + "**" : raw;
      return markdownLabel(formatMathUnicode(math));
    });
}

export function transformExtendedMarkdown(raw, { footnotes } = {}) {
  const s = String(raw ?? "");
  if (!s.includes("%%") && !s.includes("[[") && !s.includes("==") && !s.includes("$")
    && (!s.includes("[^") || (footnotes && footnotes.size === 0))) {
    return s;
  }
  return visitExtendedText(s, (text) => transformInlineText(text, footnotes), () => "", unchanged);
}

// Per-line flags for fenced code inside a list block (fence lines and their body are not tasks).
export function listFenceFlags(lines) {
  const flags = new Array(lines.length).fill(false);
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (open) {
      flags[i] = true;
      if (m && m[1][0] === open.ch && m[1].length >= open.len && m[2].trim() === "") open = null;
    } else if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
      flags[i] = true;
      open = { ch: m[1][0], len: m[1].length };
    }
  }
  return flags;
}

export function toggleTaskLineInBlock(rawBlock, lineIdx, quoteDepth = 0) {
  const lines = splitRawLinesWithEol(rawBlock);
  const prefixes = lines.map(({ text }) => quotePrefixLength(text, quoteDepth));
  const bodies = lines.map(({ text }, i) => text.slice(Math.max(0, prefixes[i])));
  if (prefixes[lineIdx] < 0 || listFenceFlags(bodies)[lineIdx]) return null;
  const m = TASK_LINE_RE.exec(bodies[lineIdx] ?? "");
  if (!m || !/^[ xX]$/.test(m[2])) return null;
  const checked = m[2].toLowerCase() === "x";
  lines[lineIdx].text = lines[lineIdx].text.slice(0, prefixes[lineIdx]) + m[1] + (checked ? " " : "x") + m[3] + m[4];
  return lines.map(({ text, eol }) => text + eol).join("");
}

export function applyFormatToState(state, kind) {
  if (!state) return;
  const v = state.value(), r = state.selected_range(), a = Math.min(r.start, r.end), b = Math.max(r.start, r.end);
  if (kind === "code") {
    const sel = v.slice(a, b);
    const lead = /^`*/.exec(sel)[0].length, trail = /`*$/.exec(sel)[0].length;
    if (lead > 0 && lead === trail && sel.length >= lead * 2) {
      let inner = sel.slice(lead, sel.length - lead);
      if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim() !== "") inner = inner.slice(1, -1);
      state.replace(inner);
      state.set_selected_range({ start: a, end: a + inner.length });
    } else {
      const body = sel || INLINE.code[2];
      let maxRun = 0, run;
      const runRe = /`+/g;
      while ((run = runRe.exec(body)) !== null) if (run[0].length > maxRun) maxRun = run[0].length;
      const delim = "`".repeat(maxRun + 1);
      const pad = maxRun > 0 && (/^[` ]/.test(body) || /[` ]$/.test(body)) ? " " : "";
      state.replace(delim + pad + body + pad + delim);
      const start = a + delim.length + pad.length;
      state.set_selected_range({ start, end: start + body.length });
    }
  } else if (INLINE[kind]) {
    const [o, c, ph] = INLINE[kind], sel = v.slice(a, b);
    if (sel.length >= o.length + c.length && sel.startsWith(o) && sel.endsWith(c)) {
      const inner = sel.slice(o.length, sel.length - c.length);
      state.replace(inner);
      state.set_selected_range({ start: a, end: a + inner.length });
    } else {
      const body = sel || ph;
      state.replace(o + body + c);
      state.set_selected_range({ start: a + o.length, end: a + o.length + body.length });
    }
  } else if (kind === "rule") {
    const lineStart = b === 0 ? 0 : v.lastIndexOf("\n", b - 1) + 1;
    let lineEnd = v.indexOf("\n", b);
    if (lineEnd < 0) lineEnd = v.length;
    const empty = v.slice(lineStart, lineEnd).trim() === "";
    const prevText = lineStart > 0 && v.slice(v.lastIndexOf("\n", lineStart - 2) + 1, lineStart - 1).trim() !== "";
    state.set_selected_range({ start: lineEnd, end: lineEnd });
    state.replace(empty ? (prevText ? "\n---\n\n" : "---\n\n") : "\n\n---\n\n");
  } else if (LINE[kind]) {
    const ls = a === 0 ? 0 : v.lastIndexOf("\n", a - 1) + 1;
    let le = v.indexOf("\n", b > a ? b - 1 : b);
    if (le < 0) le = v.length;
    const lines = v.slice(ls, le).split("\n"), want = LINE[kind];
    const has = (line) => {
      const m = line.match(MARKER);
      return (m[2] ?? "") !== "" && (kind === "number" ? /^\d+\. $/.test(m[2]) : m[2] === want);
    };
    const nonEmpty = lines.filter((l) => l.trim());
    const off = nonEmpty.length > 0 && nonEmpty.every(has);
    let n = 0;
    const out = lines.map((line) => {
      if (!line.trim() && lines.length > 1) return line;
      const m = line.match(MARKER), body = line.slice(m[0].length);
      if (off) return m[1] + body;
      n++;
      return m[1] + (kind === "number" ? `${n}. ` : want) + body;
    }).join("\n");
    state.set_selected_range({ start: ls, end: le });
    state.replace(out);
    state.set_selected_range({ start: ls, end: ls + out.length });
  }
}
