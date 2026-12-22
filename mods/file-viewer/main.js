// Side-by-side Markdown & code viewer with icon-driven Preview, Visual (Live Preview), and Source modes.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState, TextView, ScrollHandle, VirtualListScrollHandle, v_virtual_list, Scrollbar } from "gpui-base";
import { appHome, home, spaces, panes, focused, checking, hc, readTextFile, writeTextFile, watchFolder, theme, settings, window, props, layout, shared, setShared, run, nextCommand, exec } from "herdr";
import {
  MD_RE,
  TASK_LINE_RE,
  INLINE,
  LINE,
  joinPath,
  normSlash,
  normKey,
  parentDir,
  toLF,
  detectEol,
  restoreEol,
  resolveLinkTarget,
  resolveWikilinkTargets,
  isWatchedByFilesTree,
  parseMarkdownBlocks,
  serializeBlocks,
  toggleTaskLineInBlock,
  listFenceFlags,
  applyFormatToState,
  parseOpenCommandArg,
  headingSlug,
  parseCalloutBlock,
  parseFrontmatterProperties,
  extractDisplayMath,
  formatMathUnicode,
  extractFootnoteDefinitions,
  footnoteAnchor,
  stripExtendedComments,
  transformExtendedMarkdown,
  extractOutlineTree,
  filterOutlineTree,
  collectParentIds,
} from "./markdown.js";
import * as fs from "fs/promises";
import * as zlib from "zlib";
import * as crypto from "crypto";
import { extractMermaidSource, extractLinkDefinitions, withLinkDefs, fnv1aHex, toggleBoundedSet, deriveMermaidPalette, fade, mermaidCacheKey, scaleSvgForDisplay, compileMermaidSvg } from "./mermaid.js";

import { dataKind, stripBom, splitJsonlLines, parseRecord, summarizeRecord, prettyJson, parseTablePage, notebookToMarkdown, filterRecords } from "./data.js";
import { binaryKind, gzInnerPath, sizeLabel, decodeText, readZip, readTar, archiveTable, openWorkbook, sheetTable, docxToMarkdown, pptxToMarkdown, imageInfo, svgSize, fitBox, parsePdfInfo, icoToPng } from "./formats.js";
import { openParquet, formatCell } from "./parquet.js";

const PAGE_LINES = 1000;
const numberLabel = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const MERMAID_CACHE_MAX = 64;
const MERMAID_RETRY_DELAY_MS = 1000;
const mermaidCompileCache = new Map();
const mermaidMemCache = new Map();
let cacheDirReady = false;

const BUS_SYM = Symbol.for("herdr.fileViewer.bus.v2");
const LANG = {
  ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js",
  toml: "yaml", jsonc: "json", jsonl: "json", ndjson: "json", geojson: "json", ipynb: "json", yml: "yaml", svelte: "html", vue: "html",
  md: "markdown", markdown: "markdown", mdx: "markdown", mdc: "markdown",
  ps1: "sh", psm1: "sh", bash: "sh", zsh: "sh",
  qmd: "markdown", rmd: "markdown", svg: "html", topojson: "json", jsonld: "json", har: "json", webmanifest: "json", map: "json",
};

// ---------- Binary previews: images, PDF, Office, Parquet, archives, .gz ----------

const MB = 1024 * 1024;
const BLOB_LIMIT = { image: 64 * MB, sheet: 64 * MB, document: 64 * MB, slides: 64 * MB, parquet: 256 * MB, archive: 256 * MB, gzip: 64 * MB };
const PARQUET_PAGE = 500;
const PREVIEW_MAX = 48;
const IMAGE_EXT = { PNG: "png", JPEG: "jpg", GIF: "gif", WebP: "webp", BMP: "bmp", TIFF: "tiff" };
// The host's zlib and crypto take an ArrayBuffer; a Uint8Array view reads as empty.
const toAB = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const inflateRaw = (u8) => new Uint8Array(zlib.inflateRawSync(toAB(u8)));
const deflate = (u8) => new Uint8Array(zlib.deflateSync(toAB(u8)));
const sha1 = (text) => crypto.createHash("sha1").update(text).digest("hex");
const viewerFail = (message) => Object.assign(new Error(message), { viewerMessage: message });
// The Parquet reader throws plain errors whose text is written for people.
const viewerMessage = (error, fallback) => error?.viewerMessage
  || (/^(?:Parquet (?:data|footer) is damaged|Encrypted Parquet|Not a Parquet file|Unsupported (?:compression|Parquet encoding))/.test(error?.message ?? "") ? error.message : fallback);
// `.gz` of a text file reads as that text file; every other binary kind has its own preview.
const blobKind = (path) => { const kind = binaryKind(path); return kind === "gzip" ? null : kind; };
const textPath = (path) => gzInnerPath(path) ?? path;
const textKind = (path) => blobKind(path) ? null : dataKind(textPath(path));
const isDataPath = (path) => Boolean(binaryKind(path) || dataKind(path));
const previewDir = () => appHome().replace(/\\/g, "/") + "/data/file-viewer/preview";
const nativePath = (path, win) => win ? path.replace(/\//g, "\\") : path;

function gunzip(bytes, limit) {
  try {
    const out = zlib.gunzipSync(toAB(bytes), { maxOutputLength: limit });
    return out instanceof Uint8Array ? out : new Uint8Array(out);
  } catch (error) {
    throw viewerFail(/larger than/i.test(String(error?.message)) ? "Unpacked file is larger than " + sizeLabel(limit) : "Not a gzip file, or the file is damaged");
  }
}

// Size and a change stamp without `fs.stat`: `dir` on Windows, `ls` elsewhere. Null when missing.
async function fileStamp(path, win) {
  if (win) {
    const r = await exec("cmd", ["/d", "/c", "dir", "/-c", "/a-d", nativePath(path, true)]);
    if (r.code !== 0) {
      if (/File Not Found|cannot find/i.test(r.stderr + r.stdout)) return null;
      throw viewerFail("Cannot read this file");
    }
    const size = Number(/^\s+1\s+\S.*?\s(\d+)\s+\S+\s*$/m.exec(r.stdout)?.[1]);
    if (!Number.isFinite(size)) throw viewerFail("Cannot read this file");
    const stamp = r.stdout.split(/\r?\n/).filter((line) => /^\S/.test(line) && line.includes(" " + size + " ")).join("|");
    return { size, stamp: stamp || String(size) };
  }
  const r = await exec("ls", ["-lnd", "--", path]);
  if (r.code !== 0) {
    if (/No such file/i.test(r.stderr)) return null;
    throw viewerFail("Cannot read this file");
  }
  const line = r.stdout.trim().split("\n")[0] ?? "";
  const size = Number(line.split(/\s+/)[4]);
  if (!Number.isFinite(size)) throw viewerFail("Cannot read this file");
  return { size, stamp: line };
}

// `fs.readFile` reads inside the home folder only; other local files are copied into app data first.
async function readBytes(path, win) {
  try {
    return await fs.readFile(path);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/os error 2|cannot find the file|no such file/i.test(message)) throw viewerFail("This file is no longer available");
    if (!/outside every granted read root/i.test(message)) throw error;
  }
  const dir = previewDir();
  await fs.mkdir(dir, { recursive: true });
  const copy = dir + "/copy-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + ".bin";
  try {
    const r = win
      ? await exec("cmd", ["/d", "/c", "copy", "/b", "/y", nativePath(path, true), nativePath(copy, true)])
      : await exec("cp", ["-f", "--", path, copy]);
    if (r.code !== 0) throw viewerFail(/cannot find|no such file/i.test(r.stdout + r.stderr) ? "This file is no longer available" : "Cannot read this file");
    return await fs.readFile(copy);
  } finally {
    try { await fs.unlink(copy); } catch {}
  }
}

// Drawn images live in app data (the host draws app-relative paths only). Keep the newest few.
async function touchPreview(name) {
  const dir = previewDir();
  let lru = [];
  try {
    const parsed = JSON.parse(localStorage.getItem("previewLru") ?? "[]");
    if (Array.isArray(parsed)) lru = parsed.filter((x) => typeof x === "string");
  } catch {}
  lru = lru.filter((x) => x !== name);
  lru.push(name);
  try {
    const names = (await fs.readdir(dir)).filter((n) => /^[0-9a-f]{40}(?:-[a-z0-9]+)?\.[a-z]+$/.test(n));
    if (names.length > PREVIEW_MAX) {
      const rank = new Map(lru.map((n, i) => [n, i]));
      const victims = names.filter((n) => n !== name).sort((a, b) => (rank.get(a) ?? -1) - (rank.get(b) ?? -1));
      for (const victim of victims.slice(0, names.length - PREVIEW_MAX)) {
        try { await fs.unlink(dir + "/" + victim); } catch {}
        lru = lru.filter((x) => x !== victim);
      }
    }
  } catch {}
  if (lru.length > PREVIEW_MAX * 2) lru = lru.slice(-PREVIEW_MAX);
  try { localStorage.setItem("previewLru", JSON.stringify(lru)); } catch {}
}

async function writePreview(name, content) {
  const dir = previewDir();
  await fs.mkdir(dir, { recursive: true });
  if (!(await fs.exists(dir + "/" + name))) await fs.writeFile(dir + "/" + name, content);
  await touchPreview(name);
  return "data/file-viewer/preview/" + name;
}

// Column widths and number alignment from the first 200 rows.
function tableColumns(header, rows) {
  const sample = rows.slice(0, 200);
  const columns = rows.reduce((n, row) => Math.max(n, row.length), header.length);
  return Array.from({ length: columns }, (_, i) => {
    const values = sample.map(row => row[i] ?? "");
    const filled = values.filter(v => v.trim());
    const width = Math.max(6, Math.min(40, Math.max((header[i] ?? "").length, ...values.map(v => v.length))));
    return { width: width * 8 + 16, numeric: filled.length > 0 && filled.every(v => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim())) };
  });
}

// All-icon Lucide Markdown formatting toolbar: [kind, tooltip, svgName, iconSize].
const TOOLS = [
  ["bold", "Bold", "bold", 14],
  ["italic", "Italic", "italic", 14],
  ["underline", "Underline", "underline", 14],
  ["strike", "Strikethrough", "strikethrough", 14],
  null,
  ["h1", "Heading 1", "heading-1", 15],
  ["h2", "Heading 2", "heading-2", 15],
  ["h3", "Heading 3", "heading-3", 15],
  null,
  ["bullet", "Bullet list", "list", 14],
  ["number", "Numbered list", "list-ordered", 14],
  ["task", "Checklist", "list-checks", 14],
  ["quote", "Blockquote", "quote", 14],
  null,
  ["code", "Inline code", "code", 14],
  ["link", "Link", "link", 14],
  ["rule", "Horizontal divider", "minus", 14],
];

function getBus() {
  const bus = globalThis[BUS_SYM] ??= {
    bySpace: {},
    hydrated: false,
    viewerShown: null,
    cache: new Map(),
    wakeViewer: null,
    wakeFiles: null,
    onDiskChange: null,
  };
  bus.watchGen ??= 0;
  bus.watchEpoch ??= 0;
  bus.watchedRoot ??= null;
  bus.freshAt ??= new Map();
  bus.cacheEpoch ??= new Map();
  bus.navToken ??= 0;
  bus.navTokenBySpace ??= {};
  bus.lastSeq ??= 0;
  bus.loadedBySpace ??= {};
  return bus;
}

// Strictly increasing across link.js, Files and the viewer, even within one millisecond.
function nextBusSeq(bus) {
  const now = Date.now();
  bus.lastSeq = now > bus.lastSeq ? now : bus.lastSeq + 1;
  return bus.lastSeq;
}

function readSharedSpaceMaxSeq(spaceId) {
  if (!spaceId) return 0;
  let max = 0;
  try {
    const intents = shared("fileViewer.linkIntentBySpace");
    if (intents && typeof intents === "object" && !Array.isArray(intents)) {
      max = Math.max(max, Number(intents[spaceId]) || 0);
    }
    const legacy = shared("fileViewer.openLink");
    if (legacy && typeof legacy === "object" && legacy.spaceId === spaceId) {
      max = Math.max(max, Number(legacy.seq) || 0);
    }
    const map = shared("fileViewer.openLinks");
    if (map && typeof map === "object" && !Array.isArray(map)) {
      max = Math.max(max, Number(map[spaceId]?.seq) || 0);
    }
  } catch {}
  return max;
}

function writeSharedSpaceIntent(spaceId, seq) {
  if (!spaceId || checking()) return;
  try {
    const prev = shared("fileViewer.linkIntentBySpace");
    const next = prev && typeof prev === "object" && !Array.isArray(prev) ? { ...prev } : {};
    if (seq > (Number(next[spaceId]) || 0)) {
      next[spaceId] = seq;
      setShared("fileViewer.linkIntentBySpace", next);
    }
  } catch {}
}

// Longest Back trail kept per Space.
const BACK_LIMIT = 50;

function mintSpaceNavSeq(bus, spaceId) {
  const prev = Math.max(
    Number(bus.bySpace[spaceId]?.seq) || 0,
    Number(bus.latestLinkSeqBySpace?.[spaceId]) || 0,
    readSharedSpaceMaxSeq(spaceId),
  );
  const seq = Math.max(nextBusSeq(bus), prev + 1);
  bus.lastSeq = Math.max(bus.lastSeq ?? 0, seq);
  writeSharedSpaceIntent(spaceId, seq);
  return seq;
}

function cacheDrop(bus, k) {
  bus.cache.delete(k);
  bus.freshAt?.delete(k);
  bus.cacheEpoch?.delete(k);
}

const activeSpace = () => spaces().find((s) => s.active);

// Bounded cache: evicting the oldest text also evicts its freshAt / cacheEpoch metadata.
function cachePut(bus, k, text, epoch = bus.watchEpoch, fresh = false) {
  if (typeof text !== "string" || text.length > 512000 || text.includes("\0")) return;
  if (bus.cache.has(k)) bus.cache.delete(k);
  bus.cache.set(k, text);
  bus.cacheEpoch.set(k, epoch);
  if (fresh) bus.freshAt.set(k, Date.now());
  while (bus.cache.size > 28) {
    const oldest = bus.cache.keys().next().value;
    if (oldest === undefined) break;
    cacheDrop(bus, oldest);
  }
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const KIND_LABELS = {
  heading: "Heading",
  paragraph: "Paragraph",
  list: "List",
  code: "Code block",
  table: "Table",
  quote: "Quote",
  frontmatter: "Properties",
  math: "Math",
  footnote: "Footnote",
  hr: "Divider",
};

const CALLOUT_COLORS = {
  note: "accent", abstract: "ansi6", info: "ansi4", todo: "ansi4", tip: "ansi6",
  success: "ansi2", question: "ansi3", warning: "ansi3", danger: "ansi1", example: "ansi5", quote: "muted",
};
const TASK_STATES = {
  "-": ["–", "Cancelled", "muted"],
  "/": ["◐", "In progress", "accent"],
  ">": ["›", "Deferred", "muted"],
  "!": ["!", "Important", "ansi3"],
  "?": ["?", "Question", "ansi6"],
};

export default class FileViewer extends View {
  init(_props, cx) {
    this.alive = true;
    this.loadedKey = null;
    this.loadedEntry = null;
    this.pendingSwitch = null;
    this.confirmClose = false;
    this.loading = false;
    this.fileError = null;
    this.diskText = null;
    this.eol = "\n";
    this.workingText = "";
    this.parsedDoc = { leading: "", blocks: [] };
    this.parsedDocDirty = false;
    this.presentation = null;
    this.outlineCache = null;
    this.sourceEditor = null;
    this.blockEditor = null;
    this.activeBlock = null;
    this.canEdit = false;
    this.dirty = false;
    this.note = null;
    this.viewMode = "preview"; // "preview" | "edit"
    this.editStyle = "visual"; // "visual" | "source"
    this.softWrap = true;
    this.lastSpaceId = undefined;
    this.consumedLinkIdsBySpace = {};
    this.docSeq = 0;
    this.page = null;
    this.pageHistory = [];
    this.tableHead = null;
    this.tableCarry = new Map();
    this.data = null;
    this.hasDataPreview = false;
    this.listRatio = 0.4;
    this.splitHeight = 0;
    this.recordScrollPending = false;
    this.viewerWidth = null;
    this.viewerHeight = null;
    this.blobStamp = null;
    this.mermaidSourceOpen = new Set();
    this.mermaidZoomActual = new Set();
    this.calloutFoldState = new Map();
    this.propertiesFoldState = new Set();
    this.mathSourceOpen = new Set();
    this.outlineOpen = false;
    this.outlineSearchOpen = false;
    this.outlineQuery = "";
    this.outlineCollapsed = new Set();
    this.activeOutlineId = null;
    this.outlineSearchState = null;
    this.outlineWidth = 232;
    this.outlineDrag = null;
    this.wikiLinkGeneration = 0;
    this.spaceBuffers = new Map();
    this.activeSpaceId = null;
    this.loadedSpaceId = null;
    this.loadSeq = 0;
    this.loadedSeqStamp = 0;
    this.fileWatch = null;
    this.fileWatchToken = null;
    this.sourceReadonly = null;
    this.saving = false;
    this.queuedAfterSave = null;
    this.externalChange = null;
    this.pendingDiskReload = false;
    this.windowActive = true;
    this.focusHandle = null;
    this.refreshToken = 0;
    this.anchorBlock = null;
    this.visualScroll = null;
    this.previewScroll = null;
    try {
      this.visualScroll = ScrollHandle.new();
      this.previewScroll = ScrollHandle.new();
    } catch {}

    if (checking()) return;
    this.listFocus = cx?.focus_handle?.();
    this.focusHandle = typeof cx?.focus_handle === "function" ? cx.focus_handle() : null;
    try {
      const ratio = Number(localStorage.getItem("recordListRatio"));
      if (ratio >= 0.15 && ratio <= 0.85) this.listRatio = ratio;
      const savedStyle = localStorage.getItem("editStyle");
      if (savedStyle === "visual" || savedStyle === "source") this.editStyle = savedStyle;
      this.outlineOpen = localStorage.getItem("outlineOpen") === "1";
      const savedOutlineW = Number(localStorage.getItem("outlineWidth") ?? "0");
      if (Number.isFinite(savedOutlineW) && savedOutlineW >= 160 && savedOutlineW <= 480) this.outlineWidth = Math.round(savedOutlineW);
      const savedIds = JSON.parse(localStorage.getItem("consumedLinkIdsBySpace") ?? "{}");
      if (savedIds && typeof savedIds === "object" && !Array.isArray(savedIds)) {
        const cleanIds = {};
        for (const [sid, id] of Object.entries(savedIds)) {
          if (typeof id === "string" && id) cleanIds[sid] = id;
        }
        this.consumedLinkIdsBySpace = cleanIds;
      }
      // Migrate pre-linkId numeric consumedLinkSeq from earlier builds if matching current legacy openLink.
      const savedLegacySeq = Number(localStorage.getItem("consumedLinkSeq") ?? "0");
      const curLegacy = shared("fileViewer.openLink");
      if (curLegacy && typeof curLegacy === "object" && curLegacy.spaceId) {
        const legSid = String(curLegacy.spaceId);
        const legSeq = Number(curLegacy.seq) || 0;
        if (!this.consumedLinkIdsBySpace[legSid] && savedLegacySeq > 0 && legSeq > 0 && legSeq <= savedLegacySeq) {
          this.consumedLinkIdsBySpace[legSid] = this.reqLinkId(curLegacy);
        }
      }
    } catch {}

    const bus = getBus();
    if (!bus.hydrated) {
      bus.hydrated = true;
      try {
        const stored = JSON.parse(localStorage.getItem("bySpace") ?? "{}");
        if (stored && typeof stored === "object" && !Array.isArray(stored)) {
          const resetSeqStored = {};
          for (const [sid, val] of Object.entries(stored)) {
            if (val && typeof val === "object") resetSeqStored[sid] = { ...val, seq: 0 };
          }
          bus.bySpace = { ...resetSeqStored, ...bus.bySpace };
        }
      } catch {}
    }
    if (bus.viewerShown === null) {
      bus.viewerShown = !findNode(layout(), "viewer")?.hidden;
    }

    this.startWakeLoop(cx);
    this.startDiskWatchBridge(cx);
    this.listenCommands(cx);
    cx.timer.every(800, (cx) => this.syncSpaceVisibility(cx));
  }

  close() {
    this.alive = false;
    this.listFocus?.release();
    const bus = getBus();
    if (bus.wakeViewer === this.wakeFn) bus.wakeViewer = null;
    if (bus.onDiskChange === this.diskFn) bus.onDiskChange = null;
    this.fileWatchToken = null;
    try { this.fileWatch?.cancel(); } catch {}
    this.fileWatch = null;
    this.wakeResolve?.();
    this.diskResolve?.(null);
    this.releaseEditors();
    try { this.visualScroll?.release(); } catch {}
    try { this.previewScroll?.release(); } catch {}
    try { this.outlineSearchState?.release(); } catch {}
    this.visualScroll = null;
    this.previewScroll = null;
    this.outlineSearchState = null;
  }

  releaseEditors() {
    this.detailEditor?.release();
    this.detailEditor = null;
    this.recordFilter?.release();
    this.recordFilter = null;
    this.recordScroll?.release();
    this.recordScroll = null;
    this.data = null;
    this.splitDrag = null;
    this.recordCopied = false;
    this.pathCopied = false;
    this.sourceEditor?.release();
    this.sourceEditor = null;
    this.blockEditor?.release();
    this.blockEditor = null;
    this.activeBlock = null;
  }

  isSpaceDirty(spaceId) {
    if (!spaceId) return false;
    if (this.loadedSpaceId === spaceId && this.dirty && this.loadedEntry) return true;
    const snap = this.spaceBuffers.get(spaceId);
    return Boolean(snap?.dirty && snap?.loadedEntry);
  }

  reqLinkId(rawReq) {
    if (!rawReq || typeof rawReq !== "object") return "";
    if (typeof rawReq.linkId === "string" && rawReq.linkId) return rawReq.linkId;
    const seq = Number(rawReq.seq) || 0;
    return seq > 0 ? `seq:${seq}` : "";
  }

  persistConsumedLinkSeq() {
    if (checking()) return;
    try {
      localStorage.setItem("consumedLinkIdsBySpace", JSON.stringify(this.consumedLinkIdsBySpace));
    } catch {}
  }

  markSpaceLinkConsumed(spaceId, idOrReq) {
    const id = typeof idOrReq === "string" ? idOrReq : this.reqLinkId(idOrReq);
    if (!spaceId || !id) return;
    if (this.consumedLinkIdsBySpace[spaceId] !== id) {
      this.consumedLinkIdsBySpace[spaceId] = id;
      this.persistConsumedLinkSeq();
    }
  }

  persistBySpace() {
    if (checking()) return false;
    const bus = getBus();
    const out = { ...bus.bySpace };
    // Keep a Space's dirty file in localStorage until the user confirms Discard or Save & Open.
    if (this.loadedSpaceId && this.dirty && this.loadedEntry) {
      out[this.loadedSpaceId] = this.loadedEntry;
    }
    for (const [sid, snap] of this.spaceBuffers.entries()) {
      if (snap?.dirty && snap?.loadedEntry) out[sid] = snap.loadedEntry;
    }
    try {
      localStorage.setItem("bySpace", JSON.stringify(out));
      return true;
    } catch {
      return false;
    }
  }

  startWakeLoop(cx) {
    const bus = getBus();
    this.wakeFn = () => this.wakeResolve?.();
    bus.wakeViewer = this.wakeFn;
    cx.spawn(async (cx) => {
      while (this.alive) {
        await new Promise((r) => { this.wakeResolve = r; });
        this.wakeResolve = null;
        if (!this.alive) break;
        this.persistBySpace();
        cx.notify();
      }
    });
  }

  copyCurrentPath(fullPath, cx) {
    if (!fullPath) return;
    this.copyWithFeedback(fullPath, "pathCopied", cx);
  }

  copyWithFeedback(text, flag, cx) {
    cx.write_to_clipboard(text);
    this[flag] = true;
    const stamp = Symbol(flag), load = this.loadSeq;
    this[flag + "Stamp"] = stamp;
    cx.notify();
    cx.spawn(async (acx) => {
      await acx.sleep(1400);
      if (!this.alive || this.loadSeq !== load || this[flag + "Stamp"] !== stamp) return;
      this[flag] = false;
      acx.notify();
    });
  }

  startDiskWatchBridge(cx) {
    const bus = getBus();
    const pendingPaths = new Set();
    this.diskFn = (paths) => {
      if (Array.isArray(paths)) {
        for (const p of paths) pendingPaths.add(p);
      }
      this.diskResolve?.();
    };
    bus.onDiskChange = this.diskFn;
    cx.spawn(async (cx) => {
      while (this.alive) {
        if (pendingPaths.size === 0) {
          await new Promise((r) => { this.diskResolve = r; });
        }
        this.diskResolve = null;
        const paths = [...pendingPaths];
        pendingPaths.clear();
        if (!this.alive || paths.length === 0) continue;
        if (!this.loadedEntry || this.loadedEntry.on || this.page || this.loading) continue;
        const entryBefore = this.loadedEntry, seqBefore = this.loadSeq, keyBefore = this.loadedKey;
        const myRefresh = ++this.refreshToken, epochBefore = bus.watchEpoch;
        const wopts = { windows: this.isWinEntry(entryBefore) };
        const fullPath = joinPath(entryBefore.root, entryBefore.path, wopts);
        const caseOpts = this.caseOpts(entryBefore);
        const full = normKey(fullPath, caseOpts);
        const rootNorm = normKey(entryBefore.root, caseOpts);
        const dirNorm = normKey(parentDir(fullPath, wopts), caseOpts);
        const hit = paths.some((p) => {
          const np = normKey(p, caseOpts);
          return np === full || np === rootNorm || np === dirNorm;
        });
        if (!hit) continue;
        if (binaryKind(entryBefore.path)) {
          // A folder event may be about another file: reload only when this file's stamp changed.
          this.refreshBlob(cx, paths.some((p) => normKey(p, caseOpts) === full));
          continue;
        }
        try {
          const fresh = await readTextFile(fullPath, { on: null });
          if (!this.alive || this.loadSeq !== seqBefore || this.loadedKey !== keyBefore || this.refreshToken !== myRefresh) continue;
          if (!this.dirty && this.blockEditor === null) {
            this.applyFreshText(fresh, entryBefore, cx, epochBefore);
          } else {
            this.applyExternalDiskSnapshot(fresh, entryBefore, cx, epochBefore);
          }
        } catch {}
      }
    });
  }

  applyExternalDiskSnapshot(fresh, entry, cx, epoch = getBus().watchEpoch) {
    if (!entry || this.page) return;
    if (!entry.on) {
      const bus = getBus();
      const ck = this.cacheKey(entry);
      if (fresh === null) cacheDrop(bus, ck);
      else if (typeof fresh === "string") cachePut(bus, ck, fresh, epoch, true);
    }
    if (fresh === this.diskText) {
      const changed = Boolean(this.externalChange) || this.pendingDiskReload;
      this.externalChange = null;
      this.pendingDiskReload = false;
      if (changed) cx.notify();
      return;
    }
    this.externalChange = {
      kind: fresh === null ? "deleted" : "modified",
      diskText: typeof fresh === "string" ? fresh : null,
      dismissed: false,
    };
    if (!this.dirty && this.blockEditor !== null) {
      this.pendingDiskReload = true;
    }
    cx.notify();
  }

  checkDiskChangeWhileEditing(cx) {
    if (!this.loadedEntry || this.page || this.loading || checking()) return;
    if (binaryKind(this.loadedEntry.path)) return this.refreshBlob(cx, false);
    const entry = this.loadedEntry, seqBefore = this.loadSeq, keyBefore = this.loadedKey;
    const myRefresh = ++this.refreshToken, epochBefore = getBus().watchEpoch;
    const fullPath = joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) });
    cx.spawn(async (cx) => {
      let fresh;
      try { fresh = await readTextFile(fullPath, { on: entry.on ?? null }); } catch { return; }
      if (!this.alive || this.loadSeq !== seqBefore || this.loadedKey !== keyBefore || this.refreshToken !== myRefresh) return;
      if (!this.dirty && this.blockEditor === null) {
        this.applyFreshText(fresh, entry, cx, epochBefore);
      } else {
        this.applyExternalDiskSnapshot(fresh, entry, cx, epochBefore);
      }
    });
  }

  // Windows-style path semantics apply to local Windows hosts (not WSL) and drive/UNC roots.
  isWinEntry(entry) {
    if (!entry) return false;
    const rootStr = String(entry.root ?? "");
    if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/\/[^/])/.test(rootStr)) return !entry.on || /^[a-zA-Z]:[\\/]|^\\\\/.test(rootStr);
    if (entry.on) return false;
    return window()?.platform === "windows" && !settings()?.wsl;
  }

  // Case-sensitive on remotes and POSIX hosts (matches the Files favorites keys).
  caseOpts(entry) {
    const win = this.isWinEntry(entry);
    return { windows: win, caseInsensitive: win };
  }

  // One key per physical file: `/repo` + `docs/a.md` equals `/repo/docs` + `a.md`.
  canonicalKey(entry) {
    if (!entry?.path) return null;
    const full = joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) });
    return `${entry.on ?? ""}|${normKey(full, this.caseOpts(entry))}`;
  }

  cacheKey(entry) {
    return this.canonicalKey(entry);
  }

  publishLoaded(cx) {
    const bus = getBus();
    bus.loadedBySpace ??= {};
    const sid = this.loadedSpaceId ?? this.activeSpaceId;
    if (sid) {
      if (this.loadedEntry) bus.loadedBySpace[sid] = this.loadedEntry;
      else delete bus.loadedBySpace[sid];
    }
    bus.wakeFiles?.();
  }

  // Apply a freshly read disk text to a CLEAN buffer (watch event, Space return, re-click).
  applyFreshText(fresh, entry, cx, epoch = getBus().watchEpoch) {
    if (this.page) return;
    const clearDoc = (message) => {
      this.releaseEditors();
      this.diskText = null;
      this.workingText = "";
      this.parsedDoc = { leading: "", blocks: [] };
      this.canEdit = false;
      this.fileError = message;
      this.loading = false;
      this.docSeq++;
      cx.notify();
    };
    if (fresh === null) return clearDoc("This file is no longer available");
    if (typeof fresh !== "string") return;
    if (fresh.includes("\0")) return clearDoc("Binary file · no text preview");
    if (fresh === this.diskText && !this.fileError) return;
    if (!entry.on) {
      const bus = getBus();
      const ck = this.cacheKey(entry);
      cachePut(bus, ck, fresh, epoch, true);
    }
    this.fileError = null;
    this.externalChange = null;
    this.pendingDiskReload = false;
    this.loading = false;
    this.applyLoadedText(fresh, false, cx);
    if (this.sourceEditor && this.sourceReadonly !== !this.canEdit) {
      this.sourceEditor.release();
      this.sourceEditor = null;
    }
    if (this.sourceEditor) {
      this.sourceEditor.set_value(this.workingText);
    } else if ((!MD_RE.test(entry.path) && this.viewMode === "edit") || (this.viewMode === "edit" && (this.editStyle === "source" || !this.canEdit))) {
      this.ensureSourceEditor();
    }
    cx.notify();
  }

  refreshCleanBufferFromDisk(cx) {
    if (!this.loadedEntry || this.page || this.loading || this.dirty || this.blockEditor !== null || checking()) return;
    if (binaryKind(this.loadedEntry.path)) return this.refreshBlob(cx, false);
    const entry = this.loadedEntry, seqBefore = this.loadSeq, keyBefore = this.loadedKey;
    // Overlapping clean refreshes must never resolve out of order.
    const myRefresh = ++this.refreshToken, epochBefore = getBus().watchEpoch;
    const fullPath = joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) });
    cx.spawn(async (cx) => {
      let fresh;
      try { fresh = await readTextFile(fullPath, { on: entry.on ?? null }); } catch { return; }
      if (!this.alive || this.dirty || this.blockEditor !== null || this.loadSeq !== seqBefore || this.loadedKey !== keyBefore || this.refreshToken !== myRefresh) return;
      this.applyFreshText(fresh, entry, cx, epochBefore);
    });
  }

  // Binary previews have no text to compare: reload when the size and time stamp change.
  refreshBlob(cx, force) {
    const entry = this.loadedEntry;
    if (!entry || entry.on || this.loading || checking()) return;
    const seq = this.loadSeq, key = this.loadedKey, win = this.isWinEntry(entry);
    const path = joinPath(entry.root, entry.path, { windows: win });
    cx.spawn(async (acx) => {
      let stat;
      try { stat = await fileStamp(path, win); } catch { return; }
      if (!this.alive || this.loadSeq !== seq || this.loadedKey !== key || this.loading) return;
      if (!force && stat && stat.stamp === this.blobStamp && !this.fileError) return;
      this.loadEntry(entry, acx, { bypassCache: true, keepPage: this.data?.kind === "pdf" ? this.data.page : undefined });
      acx.notify();
    });
  }

  // Watch the open local file's folder so files outside the Files tree still live-reload.
  watchOpenFileDir(entry, cx) {
    try { this.fileWatch?.cancel(); } catch {}
    this.fileWatch = null;
    const token = this.fileWatchToken = Symbol("fileWatch");
    if (!entry?.root || !entry?.path || entry.on || this.page || checking()) return;
    const keyForEntry = this.loadedKey;
    const wopts = { windows: this.isWinEntry(entry) };
    const fullPath = joinPath(entry.root, entry.path, wopts), dirPath = parentDir(fullPath, wopts);
    const caseOpts = this.caseOpts(entry);
    const fullNorm = normKey(fullPath, caseOpts), dirNorm = normKey(dirPath, caseOpts);
    cx.spawn(async (acx) => {
      while (this.alive && this.fileWatchToken === token && this.loadedKey === keyForEntry) {
        let paths;
        try {
          const pending = watchFolder(dirPath);
          this.fileWatch = pending;
          paths = await pending;
        } catch {
          await acx.sleep(1500);
          continue;
        }
        if (!this.alive || this.fileWatchToken !== token || this.loadedKey !== keyForEntry) return;
        if (Array.isArray(paths) && paths.some((p) => { const n = normKey(p, caseOpts); return n === fullNorm || n === dirNorm; })) {
          this.diskFn?.(paths);
        } else {
          await acx.sleep(1500);
        }
      }
    });
  }

  syncToActiveSpace(cx) {
    if (checking()) return activeSpace()?.id ?? this.loadedSpaceId;
    const bus = getBus();
    this.syncOpenLinkRequest(bus);
    const space = activeSpace();
    const sid = space?.id ?? null;
    if (sid !== this.activeSpaceId) {
      const requestedKey = sid ? this.canonicalKey(bus.bySpace[sid]) : null;
      this.switchSpace(sid, requestedKey, cx);
    }
    return sid;
  }

  listenCommands(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (!this.alive) break;
        if (cmd === "next-page" || cmd === "prev-page") {
          const step = cmd === "next-page" ? 1 : -1, data = this.data;
          if (data?.kind === "pdf") this.showPdfPage(data.page + step, cx);
          else if (data?.pager && (step > 0 ? data.pager.next : data.pager.prev)) this.turnTable(data, { step }, cx);
          continue;
        }
        if (cmd === "back") {
          this.syncToActiveSpace(cx);
          this.goBack(cx);
          continue;
        }
        if (blobKind(this.loadedEntry?.path) && ["toggle-mode", "preview", "edit-source", "edit-visual", "activate-first"].includes(cmd)) continue;
        if (textKind(this.loadedEntry?.path) && ["toggle-mode", "preview", "edit-source", "edit-visual", "activate-first"].includes(cmd)) {
          if (cmd === "edit-source" || (cmd === "toggle-mode" && this.viewMode === "preview")) this.showDataSource(cx);
          else if (cmd === "preview" || cmd === "toggle-mode") this.showDataPreview(cx);
          continue;
        }
        if (cmd === "toggle-mode") {
          if (this.viewMode === "preview") {
            this.enterEditMode(this.editStyle, cx);
          } else {
            this.ensureParsedDoc();
            this.commitActiveBlock();
            this.sourceEditor?.blur();
            this.viewMode = "preview";
            cx.notify();
          }
        } else if (cmd === "edit-visual") {
          this.enterEditMode("visual", cx);
        } else if (cmd === "edit-source") {
          this.enterEditMode("source", cx);
        } else if (cmd === "preview") {
          this.ensureParsedDoc();
          this.commitActiveBlock();
          this.sourceEditor?.blur();
          this.viewMode = "preview";
          cx.notify();
        } else if (cmd === "activate-first") {
          this.enterEditMode("visual", cx);
          this.ensureParsedDoc();
          if (this.parsedDoc.blocks.length > 0) this.activateBlock(0, cx);
        } else if (cmd === "close") {
          const sid = this.syncToActiveSpace(cx);
          this.closeViewer(false, cx, sid);
        } else if (cmd.startsWith("open:")) {
          const rawArg = cmd.slice(5).trim();
          const space = spaces().find((s) => s.active);
          if (!space) continue;
          const sid = space.id;
          const allPanes = panes();
          const f = focused();
          const pane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
          const tabPane = !pane?.cwd && f?.tab ? allPanes.find((p) => p.tab === f.tab && p.cwd) : null;
          const fallbackRoot = pane?.cwd || f?.cwd || tabPane?.cwd || space?.folder;
          const on = space?.machine ?? null;
          const win = !on && window()?.platform === "windows" && !settings()?.wsl;
          let homeDir = "";
          try { homeDir = home() ?? ""; } catch { /* ignore */ }
          const parseOpts = { fallbackRoot: fallbackRoot ?? "", homeDir, on, windows: Boolean(win) };
          const parsed = parseOpenCommandArg(rawArg, parseOpts);
          if (!parsed) continue;
          const literal = parseOpenCommandArg(rawArg, { ...parseOpts, literal: true });
          const bus = getBus();
          this.syncOpenLinkRequest(bus);
          ++bus.navToken;
          const spaceNav = (bus.navTokenBySpace[sid] = (bus.navTokenBySpace[sid] ?? 0) + 1);
          const openSeq = mintSpaceNavSeq(bus, sid);
          const intentAtStart = Number(shared("fileViewer.linkIntentBySpace")?.[sid]) || 0;
          const openLinkIdAtStart = this.reqLinkId(shared("fileViewer.openLinks")?.[sid]);

          const commitOpen = (target) => {
            if (!findNode(layout(), "viewer") || !spaces().some((s) => s.id === sid)) return;
            bus.bySpace[sid] = { ...target, on, seq: openSeq };
            this.persistBySpace();
            if (spaces().find((s) => s.active)?.id === sid) {
              const viewerHidden = Boolean(findNode(layout(), "viewer")?.hidden);
              if (!bus.viewerShown || viewerHidden) {
                bus.viewerShown = true;
                run("layout.show", { id: "viewer" });
              }
            }
            bus.wakeFiles?.();
            cx.notify();
          };

          const needsProbe = Boolean(
            literal && (literal.root !== parsed.root || literal.path !== parsed.path || parsed.anchor),
          );
          if (!needsProbe) {
            commitOpen(parsed);
            continue;
          }

          const watchGenAtStart = bus.watchGen;
          const watchEpochAtStart = bus.watchEpoch;
          cx.spawn(async () => {
            let chosen = parsed;
            let litText = null;
            const litEntry = { ...literal, on };
            try {
              const litFull = joinPath(litEntry.root, litEntry.path, { windows: this.isWinEntry(litEntry) });
              const probe = await readTextFile(litFull, { on });
              if (probe !== null) {
                if (typeof probe === "string") litText = probe;
                chosen = literal;
              }
            } catch (err) {
              const code = typeof err?.code === "string" ? err.code.toUpperCase() : "";
              const msg = String(err?.message ?? err ?? "");
              const absentOrDir = code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR"
                || /^(?:[A-Za-z]*Error:\s*)?(?:not a regular file|is a directory|no such file(?:\s+or\s+directory)?|(?:ENOENT|EISDIR|ENOTDIR)\b)/i.test(msg);
              if (!absentOrDir) {
                chosen = literal;
              }
            }
            if (!this.alive) return;
            const curIntent = Number(shared("fileViewer.linkIntentBySpace")?.[sid]) || 0;
            const curOpenLinkId = this.reqLinkId(shared("fileViewer.openLinks")?.[sid]);
            this.syncOpenLinkRequest(bus);
            if (
              bus.navTokenBySpace[sid] !== spaceNav
              || (Number(bus.bySpace[sid]?.seq) || 0) >= openSeq
              || (Number(bus.latestLinkSeqBySpace?.[sid]) || 0) > openSeq
              || curIntent > intentAtStart
              || curOpenLinkId !== openLinkIdAtStart
            ) {
              return;
            }
            if (
              litText !== null && !on && !litText.includes("\0")
              && bus.watchGen === watchGenAtStart && bus.watchEpoch === watchEpochAtStart
            ) {
              cachePut(bus, this.cacheKey(litEntry), litText, watchEpochAtStart, true);
            }
            commitOpen(chosen);
          });
        }
      }
    });
  }

  syncOpenLinkRequest(bus) {
    if (checking()) return;
    const applyOne = (sid, rawReq) => {
      if (!sid || !rawReq || typeof rawReq !== "object" || !rawReq.root || !rawReq.path) return;
      const id = this.reqLinkId(rawReq);
      if (!id || this.consumedLinkIdsBySpace[sid] === id) return;
      const rawSeq = Number(rawReq.seq) || 0;
      const currentIntent = Number(shared("fileViewer.linkIntentBySpace")?.[sid]) || 0;
      if (rawSeq > 0 && currentIntent > rawSeq) {
        return;
      }
      const cur = bus.bySpace[sid];
      const curSeq = Number(cur?.seq) || 0;
      const alreadyOnBus = cur && this.reqLinkId(cur) === id;
      if (!alreadyOnBus) {
        const adoptedSeq = Math.max(rawSeq, nextBusSeq(bus), curSeq + 1);
        bus.bySpace[sid] = {
          root: String(rawReq.root),
          path: String(rawReq.path),
          on: typeof rawReq.on === "string" ? rawReq.on : null,
          seq: adoptedSeq,
          linkId: id,
          ...(typeof rawReq.anchor === "string" && rawReq.anchor ? { anchor: rawReq.anchor } : {}),
        };
        bus.lastSeq = Math.max(bus.lastSeq ?? 0, adoptedSeq);
      }
      const savedOk = this.persistBySpace();
      const dirtyKey = this.loadedSpaceId === sid && this.dirty && this.loadedEntry
        ? this.loadedKey
        : (this.spaceBuffers.get(sid)?.dirty ? this.spaceBuffers.get(sid).loadedKey : null);
      const awaitingDirtyConfirm = Boolean(dirtyKey && this.canonicalKey(bus.bySpace[sid]) !== dirtyKey);
      if (savedOk && !awaitingDirtyConfirm) {
        this.markSpaceLinkConsumed(sid, id);
      }
      bus.wakeFiles?.();
    };

    const map = shared("fileViewer.openLinks");
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [sid, req] of Object.entries(map)) applyOne(sid, req);
    }
    const legacy = shared("fileViewer.openLink");
    if (legacy && typeof legacy === "object" && legacy.spaceId) {
      applyOne(String(legacy.spaceId), legacy);
    }
  }

  syncSpaceVisibility(cx) {
    if (checking()) return;
    const active = window()?.active !== false;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (refocused && cx && this.loadedEntry) {
      if (!this.dirty && this.blockEditor === null) this.refreshCleanBufferFromDisk(cx);
      else this.checkDiskChangeWhileEditing(cx);
    }
    const bus = getBus();
    this.syncOpenLinkRequest(bus);
    const viewerNode = findNode(layout(), "viewer");
    if (viewerNode) bus.viewerShown = !viewerNode.hidden;
    const space = spaces().find((s) => s.active);
    if (!space || space.id === this.lastSpaceId) return;
    const switching = this.lastSpaceId !== undefined;
    this.lastSpaceId = space.id;
    const wantShown = Boolean(bus.bySpace[space.id]?.path);
    if (switching && wantShown !== Boolean(bus.viewerShown)) {
      bus.viewerShown = wantShown;
      run(wantShown ? "layout.show" : "layout.hide", { id: "viewer" });
      bus.wakeFiles?.();
    }
  }

  editorSyntax() {
    const t = theme();
    return {
      keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6,
      heading: t.ansi4, strong: t.foreground, emphasis: t.ansi3, code: t.ansi2, quote: t.dim, list: t.ansi5, link: t.ansi6,
    };
  }

  ensureSourceEditor() {
    if (this.sourceEditor || !this.loadedEntry) return;
    const name = textPath(this.loadedEntry.path);
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "txt";
    const s = settings();
    const fontFamily = s?.font_family || s?.font;
    this.sourceReadonly = !this.canEdit;
    this.sourceEditor = EditorState.new({
      language: LANG[ext] ?? ext,
      readonly: !this.canEdit,
      soft_wrap: this.softWrap,
      ...(fontFamily ? { font_family: String(fontFamily) } : {}),
      value: this.workingText,
      syntax: this.editorSyntax(),
    });
    if (this.canEdit) {
      this.sourceEditor.on("change", (_e, cx) => {
        if (!this.sourceEditor) return;
        this.workingText = this.sourceEditor.value();
        if (isDataPath(this.loadedEntry?.path)) {
          this.parsedDocDirty = false;
        } else if (this.viewMode === "edit" && this.editStyle === "source" && !this.outlineOpen) {
          this.parsedDocDirty = true;
        } else {
          this.parsedDoc = parseMarkdownBlocks(this.workingText);
          this.parsedDocDirty = false;
        }
        this.docSeq++;
        const nextDirty = toLF(this.workingText) !== toLF(this.diskText);
        const changed = nextDirty !== this.dirty || Boolean(this.note);
        this.dirty = nextDirty;
        this.note = null;
        if (changed) cx.notify();
      });
    }
  }

  ensureParsedDoc() {
    if (this.parsedDocDirty && !isDataPath(this.loadedEntry?.path)) {
      this.parsedDoc = parseMarkdownBlocks(this.workingText);
      this.parsedDocDirty = false;
    }
    return this.parsedDoc;
  }

  commitActiveBlock(cx = null) {
    if (this.activeBlock === null || !this.blockEditor) return;
    this.blockEditor.blur();
    this.blockEditor.release();
    this.blockEditor = null;
    this.activeBlock = null;
    this.parsedDoc = parseMarkdownBlocks(this.workingText);
    this.parsedDocDirty = false;
    this.docSeq++;
    if (this.pendingDiskReload && !this.dirty && cx) {
      this.pendingDiskReload = false;
      this.refreshCleanBufferFromDisk(cx);
    }
  }

  // Map a block index through `commitActiveBlock()`, which re-parses and may split/merge blocks.
  resolveIdxAfterCommit(idx) {
    if (this.activeBlock === null || !this.blockEditor) return idx;
    const doc = this.parsedDoc;
    if (!doc.blocks[idx]) return idx;
    doc.blocks[this.activeBlock].raw = this.blockEditor.value();
    this.workingText = serializeBlocks(doc);
    const [off] = this.blockOffsets(doc, idx);
    this.commitActiveBlock();
    return this.blockIndexAtOffset(off);
  }

  // [start, rawEnd, sepEnd] character offsets of a block inside the serialized document.
  blockOffsets(doc, idx) {
    let start = (doc.leading ?? "").length;
    for (let k = 0; k < idx; k++) start += doc.blocks[k].raw.length + doc.blocks[k].sep.length;
    const b = doc.blocks[idx];
    return [start, start + b.raw.length, start + b.raw.length + b.sep.length];
  }

  blockIndexAtOffset(off) {
    const { leading, blocks } = this.parsedDoc;
    let pos = (leading ?? "").length;
    if (off < pos) return -1;
    for (let k = 0; k < blocks.length; k++) {
      const len = blocks[k].raw.length + blocks[k].sep.length;
      if (off < pos + len) return k;
      pos += len;
    }
    return blocks.length - 1;
  }

  activateBlock(idx, cx) {
    if (!this.canEdit) return;
    this.ensureParsedDoc();
    if (this.activeBlock === idx && this.blockEditor) {
      this.blockEditor.focus();
      return;
    }
    idx = this.resolveIdxAfterCommit(idx);
    this.commitActiveBlock();
    const block = this.parsedDoc.blocks[idx];
    if (!block) return;
    this.activeBlock = idx;
    const s = settings();
    const fontFamily = s?.font_family || s?.font;
    let lang = "markdown";
    if (block.kind === "code") {
      const m = /^ {0,3}(?:`{3,}|~{3,})\s*([a-z0-9_+-]+)/i.exec(block.raw);
      if (m) lang = LANG[m[1].toLowerCase()] ?? m[1].toLowerCase();
    }
    this.blockEditor = EditorState.new({
      language: lang,
      readonly: false,
      line_numbers: false,
      folding: false,
      soft_wrap: true,
      ...(fontFamily ? { font_family: String(fontFamily) } : {}),
      value: block.raw,
      syntax: this.editorSyntax(),
    });
    this.blockEditor.on("change", (_e, cx) => {
      if (!this.blockEditor || this.activeBlock === null) return;
      const cur = this.parsedDoc.blocks[this.activeBlock];
      if (!cur) return;
      const prevLines = cur.raw.split("\n").length;
      cur.raw = this.blockEditor.value();
      const nextLines = cur.raw.split("\n").length;
      this.workingText = serializeBlocks(this.parsedDoc);
      if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
      const nextDirty = toLF(this.workingText) !== toLF(this.diskText);
      const changed = nextDirty !== this.dirty || prevLines !== nextLines || Boolean(this.note);
      this.dirty = nextDirty;
      this.note = null;
      if (changed) cx.notify();
    });
    this.blockEditor.focus();
    cx.notify();
  }

  appendAndEditBlock(initialText, cx) {
    if (!this.canEdit) return;
    this.commitActiveBlock();
    const blocks = this.parsedDoc.blocks;
    if (blocks.length > 0) {
      const last = blocks[blocks.length - 1];
      if (!last.sep.includes("\n\n")) last.sep = "\n\n";
    }
    blocks.push({ kind: "paragraph", raw: initialText ?? "", sep: "\n" });
    this.workingText = serializeBlocks(this.parsedDoc);
    if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
    this.dirty = toLF(this.workingText) !== toLF(this.diskText);
    this.activateBlock(blocks.length - 1, cx);
  }

  insertBlockBelow(idx, cx) {
    if (!this.canEdit) return;
    if (idx === this.activeBlock && this.blockEditor) {
      // Locate the edited block by character offsets: committing may split it into several blocks.
      const doc = this.parsedDoc;
      doc.blocks[idx].raw = this.blockEditor.value();
      this.workingText = serializeBlocks(doc);
      const [, rawEnd] = this.blockOffsets(doc, idx);
      this.commitActiveBlock();
      idx = this.blockIndexAtOffset(Math.max(0, rawEnd - 1));
      if (rawEnd === 0) idx = -1;
    } else {
      idx = this.resolveIdxAfterCommit(idx);
      this.commitActiveBlock();
    }
    const blocks = this.parsedDoc.blocks;
    const target = blocks[idx];
    if (target && !target.sep.includes("\n\n")) target.sep = "\n\n";
    blocks.splice(idx + 1, 0, { kind: "paragraph", raw: "", sep: "\n\n" });
    this.workingText = serializeBlocks(this.parsedDoc);
    if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
    this.dirty = toLF(this.workingText) !== toLF(this.diskText);
    this.activateBlock(idx + 1, cx);
  }

  deleteBlock(idx, cx) {
    if (!this.canEdit) return;
    if (idx === this.activeBlock && this.blockEditor) {
      const doc = this.parsedDoc;
      doc.blocks[idx].raw = this.blockEditor.value();
      const text = serializeBlocks(doc);
      const [start, , end] = this.blockOffsets(doc, idx);
      this.commitActiveBlock(cx);
      this.workingText = text.slice(0, start) + text.slice(end);
      this.parsedDoc = parseMarkdownBlocks(this.workingText);
    } else {
      idx = this.resolveIdxAfterCommit(idx);
      this.commitActiveBlock(cx);
      if (!this.parsedDoc.blocks[idx]) return;
      this.parsedDoc.blocks.splice(idx, 1);
      this.workingText = serializeBlocks(this.parsedDoc);
    }
    if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
    this.dirty = toLF(this.workingText) !== toLF(this.diskText);
    this.docSeq++;
    this.focusHandle?.focus();
    cx.notify();
  }

  toggleTaskCheckbox(blockIdx, lineIdx, cx, quoteDepth = 0) {
    if (!this.canEdit) return;
    this.ensureParsedDoc();
    // Committing the active block re-parses and may split/merge blocks (a heading above a task
    // list can turn into a list item and merge with it): track the task line by character offset.
    let offset = null;
    if (this.activeBlock !== null && this.blockEditor) {
      const doc = this.parsedDoc;
      if (doc.blocks[blockIdx] && doc.blocks[this.activeBlock]) {
        doc.blocks[this.activeBlock].raw = this.blockEditor.value();
        this.workingText = serializeBlocks(doc);
        const lines = doc.blocks[blockIdx].raw.split("\n");
        offset = this.blockOffsets(doc, blockIdx)[0];
        for (let k = 0; k < lineIdx && k < lines.length; k++) offset += lines[k].length + 1;
      }
    }
    this.commitActiveBlock(cx);
    if (offset !== null) {
      blockIdx = this.blockIndexAtOffset(offset);
      const resolved = this.parsedDoc.blocks[blockIdx];
      if (!resolved) return;
      const rel = offset - this.blockOffsets(this.parsedDoc, blockIdx)[0];
      if (rel < 0 || rel > resolved.raw.length) return;
      lineIdx = resolved.raw.slice(0, rel).split("\n").length - 1;
    }
    const block = this.parsedDoc.blocks[blockIdx];
    if (!block) return;
    const nextRaw = toggleTaskLineInBlock(block.raw, lineIdx, quoteDepth);
    if (nextRaw === null) return;
    block.raw = nextRaw;
    this.workingText = serializeBlocks(this.parsedDoc);
    if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
    this.dirty = toLF(this.workingText) !== toLF(this.diskText);
    this.note = null;
    this.docSeq++;
    this.focusHandle?.focus();
    cx.notify();
  }

  enterEditMode(style, cx) {
    this.ensureParsedDoc();
    this.commitActiveBlock();
    if (style === "visual" || style === "source") {
      this.editStyle = style;
      if (!checking()) {
        try { localStorage.setItem("editStyle", style); } catch {}
      }
    }
    if (this.editStyle === "source") {
      this.commitActiveBlock();
      this.ensureSourceEditor();
      if (this.sourceEditor && this.sourceEditor.value() !== this.workingText) {
        this.sourceEditor.set_value(this.workingText);
      }
    } else {
      this.sourceEditor?.blur();
      this.parsedDoc = parseMarkdownBlocks(this.workingText);
      this.parsedDocDirty = false;
    }
    this.viewMode = "edit";
    cx.notify();
  }

  applyLoadedText(rawText, resetMode, cx = null) {
    this.commitActiveBlock();
    this.eol = detectEol(rawText);
    this.diskText = rawText;
    const lf = toLF(rawText);
    const truncated = lf.length > 400000;
    // Lengths are UTF-16 units. Do not cut between the two halves of a surrogate pair (an emoji).
    const lastUnit = lf.charCodeAt(399999);
    const cut = lastUnit >= 0xd800 && lastUnit <= 0xdbff ? 399999 : 400000;
    this.workingText = truncated ? lf.slice(0, cut) + "\n… (file truncated)" : lf;
    this.canEdit = !this.page && !this.loadedEntry?.on && !truncated && !binaryKind(this.loadedEntry?.path);
    const kind = textKind(this.loadedEntry?.path);
    this.parsedDoc = kind ? { leading: "", blocks: [] } : parseMarkdownBlocks(this.workingText);
    this.parsedDocDirty = false;
    this.presentation = null;
    this.outlineCache = null;
    this.dirty = false;
    this.note = null;
    this.externalChange = null;
    this.pendingDiskReload = false;
    this.docSeq++;
    this.hasDataPreview = false;
    if (kind && cx) {
      this.prepareData(kind, cx, resetMode);
      return;
    }
    if (resetMode && this.loadedEntry) {
      this.viewMode = MD_RE.test(this.loadedEntry.path) ? "preview" : "edit";
    }
    if (this.loadedEntry && MD_RE.test(this.loadedEntry.path) && !checking()) {
      this.markdownPresentation();
    }
  }

  snapshotBuffer() {
    this.ensureParsedDoc();
    return {
      loadedKey: this.loadedKey, loadedEntry: this.loadedEntry, diskText: this.diskText, eol: this.eol,
      workingText: this.workingText, parsedDoc: this.parsedDoc, dirty: this.dirty, canEdit: this.canEdit,
      viewMode: this.viewMode, editStyle: this.editStyle, fileError: this.fileError, note: this.note,
      page: this.page, pageHistory: this.pageHistory, hasDataPreview: this.hasDataPreview,
      tableHead: this.tableHead, tableCarry: this.tableCarry,
      externalChange: this.externalChange, loadedSeqStamp: this.loadedSeqStamp,
    };
  }

  restoreBuffer(saved, cx) {
    this.releaseEditors();
    this.loadSeq++;
    this.loadedSpaceId = this.activeSpaceId;
    Object.assign(this, {
      loadedKey: saved.loadedKey, loadedEntry: saved.loadedEntry, diskText: saved.diskText, eol: saved.eol,
      workingText: saved.workingText, parsedDoc: saved.parsedDoc, dirty: saved.dirty, canEdit: saved.canEdit,
      viewMode: saved.viewMode, editStyle: saved.editStyle, fileError: saved.fileError, note: saved.note,
      page: saved.page, pageHistory: saved.pageHistory, hasDataPreview: saved.hasDataPreview,
      tableHead: saved.tableHead ?? null, tableCarry: saved.tableCarry ?? new Map(),
      externalChange: saved.externalChange ?? null, loadedSeqStamp: saved.loadedSeqStamp,
    });
    this.parsedDocDirty = false;
    this.pendingDiskReload = false;
    this.presentation = null;
    this.outlineCache = null;
    this.loading = false;
    this.docSeq++;
    const entry = this.loadedEntry;
    if (entry && !this.fileError && textKind(entry.path)) {
      // Space restoration runs inside render; allocate native state in the next task.
      const seq = this.loadSeq;
      cx.spawn(async (acx) => {
        await acx.sleep(0);
        if (!this.alive || this.loadSeq !== seq) return;
        this.prepareData(textKind(entry.path), acx, false);
        if (this.viewMode === "edit") this.ensureSourceEditor();
        acx.notify();
      });
    } else if (entry && !this.fileError && (!MD_RE.test(entry.path) || (this.viewMode === "edit" && this.editStyle === "source"))) {
      this.ensureSourceEditor();
    }
    this.watchOpenFileDir(entry, cx);
    this.publishLoaded(cx);
    if (entry && !this.dirty) this.refreshCleanBufferFromDisk(cx);
    else if (entry && this.dirty) this.checkDiskChangeWhileEditing(cx);
  }

  // Keep each Space's open file, unsaved edits and mode across Space switches.
  switchSpace(spaceId, requestedKey, cx) {
    this.commitActiveBlock();
    // Binary previews hold large native state; they reload when the Space comes back.
    if (this.activeSpaceId && this.loadedEntry && (this.diskText !== null || this.fileError) && !binaryKind(this.loadedEntry.path)) {
      this.spaceBuffers.set(this.activeSpaceId, this.snapshotBuffer());
    }
    this.releaseEditors();
    this.activeSpaceId = spaceId;
    this.page = null;
    this.hasDataPreview = false;
    this.pendingSwitch = null;
    this.confirmClose = false;
    const saved = spaceId ? this.spaceBuffers.get(spaceId) : null;
    if (saved && (saved.loadedKey === requestedKey || saved.dirty)) {
      this.restoreBuffer(saved, cx);
      return;
    }
    if (spaceId) this.spaceBuffers.delete(spaceId);
    this.loadSeq++;
    this.loadedKey = null;
    this.loadedEntry = null;
    this.loadedSpaceId = spaceId;
    this.diskText = null;
    this.workingText = "";
    this.parsedDoc = { leading: "", blocks: [] };
    this.parsedDocDirty = false;
    this.presentation = null;
    this.outlineCache = null;
    this.canEdit = false;
    this.dirty = false;
    this.note = null;
    this.fileError = null;
    this.externalChange = null;
    this.pendingDiskReload = false;
    this.loading = false;
    this.docSeq++;
    this.watchOpenFileDir(null, cx);
    this.publishLoaded(cx);
  }

  loadEntry(entry, cx, { bypassCache = false, keepPage } = {}) {
    const reqSeq = ++this.loadSeq;
    this.page = null;
    this.pageHistory = [];
    this.tableHead = null;
    this.tableCarry = new Map();
    this.hasDataPreview = false;
    this.loadedSpaceId = activeSpace()?.id ?? null;
    this.releaseEditors();
    this.pendingSwitch = null;
    this.confirmClose = false;
    this.fileError = null;
    this.diskText = null;
    this.workingText = "";
    this.parsedDoc = { leading: "", blocks: [] };
    this.parsedDocDirty = false;
    this.presentation = null;
    this.outlineCache = null;
    this.canEdit = false;
    this.dirty = false;
    this.note = null;
    this.externalChange = null;
    this.pendingDiskReload = false;

    const nextKey = this.canonicalKey(entry);
    this.loadedKey = nextKey;
    this.loadedEntry = entry?.path ? { ...entry } : null;
    this.loadedSeqStamp = entry?.seq ?? 0;
    this.docSeq++;
    this.watchOpenFileDir(this.loadedEntry, cx);
    this.publishLoaded(cx);
    if (this.loadedEntry && this.loadedSpaceId) {
      if (this.persistBySpace() && entry?.linkId) {
        this.markSpaceLinkConsumed(this.loadedSpaceId, entry.linkId);
      }
    }

    if (!entry?.path || !entry?.root || checking()) {
      this.loading = false;
      return;
    }

    if (binaryKind(entry.path)) {
      this.loadBlob(entry, reqSeq, cx, keepPage);
      return;
    }

    const isMd = MD_RE.test(entry.path);
    this.viewMode = isMd ? "preview" : "edit";

    // Remote files have no folder watcher, so they are never cached.
    const bus = getBus();
    const useCache = !entry.on;
    const ck = this.cacheKey(entry);
    const watchedRoot = bus.watchedRoot;
    const epochAtStart = bus.watchEpoch;
    // Reuse cached text only when it was just prefetched, or the Files watcher has covered it
    // since the current watch root began (a stale epoch means the watcher missed changes).
    const recentlyFetched = (Date.now() - (bus.freshAt?.get(ck) ?? 0)) < 1500;
    const watchedByTree = Boolean(watchedRoot) && !watchedRoot.linuxSkipIgnored
      && isWatchedByFilesTree(joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) }), watchedRoot, { windows: this.isWinEntry(entry) })
      && bus.cacheEpoch?.get(ck) === bus.watchEpoch;
    const cached = useCache && !entry.on && !bypassCache && (recentlyFetched || watchedByTree) ? bus.cache.get(ck) : undefined;

    if (!dataKind(entry.path) && typeof cached === "string" && cached.length <= 16000) {
      bus.freshAt?.delete(ck);
      this.applyLoadedText(cached, true);
      this.loading = false;
      if (entry.anchor) this.openAnchor(entry.anchor, cx);
      this.restoreBackPosition(entry);
      if (!isMd) {
        cx.spawn(async (cx) => {
          if (!this.alive || this.loadSeq !== reqSeq) return;
          this.ensureSourceEditor();
          cx.notify();
        });
      }
      this.refreshCleanBufferFromDisk(cx);
      return;
    }

    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const path = joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) });
        let text;
        try {
          text = await readTextFile(path, { on: entry.on });
        } catch (readError) {
          if (!this.alive || this.loadSeq !== reqSeq) return;
          const result = dataKind(entry.path) === "notebook"
            ? await this.readAllPages(path, entry.on, readError)
            : await this.readPage(path, entry.on, 1, readError);
          if (!this.alive || this.loadSeq !== reqSeq) return;
          this.page = result.page;
          text = result.text;
          this.watchOpenFileDir(null, cx);
          cacheDrop(bus, ck);
        }
        if (!this.alive || this.loadSeq !== reqSeq) return;
        if (text === null) {
          this.fileError = "This file is no longer available";
          return;
        }
        if (text.includes("\0")) {
          this.fileError = "Binary file · no text preview";
          return;
        }
        if (useCache && !this.page) cachePut(bus, ck, text, epochAtStart);
        this.applyLoadedText(text, true, cx);
        if (entry.anchor) this.openAnchor(entry.anchor, cx);
        this.restoreBackPosition(entry);
        if (!isMd && this.viewMode === "edit") this.ensureSourceEditor();
      } catch (error) {
        if (this.alive && this.loadSeq === reqSeq) this.fileError = error?.viewerMessage || "Cannot preview this file (binary, too large, or unreadable)";
      } finally {
        if (this.alive && this.loadSeq === reqSeq) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  // Images, PDF, Office files, Parquet, archives and `.gz` text read as bytes, never as text.
  loadBlob(entry, reqSeq, cx, keepPage) {
    const kind = binaryKind(entry.path);
    const win = this.isWinEntry(entry);
    const path = joinPath(entry.root, entry.path, { windows: win });
    const live = () => this.alive && this.loadSeq === reqSeq;
    this.viewMode = "preview";
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        if (entry.on) throw viewerFail("This file type previews only on this computer, not on " + entry.on);
        const stat = await fileStamp(path, win);
        if (!live()) return;
        if (!stat) throw viewerFail("This file is no longer available");
        this.blobStamp = stat.stamp;
        if (kind === "pdf") return await this.openPdf(path, stat, keepPage ?? 1, reqSeq, cx, win);
        const limit = BLOB_LIMIT[kind];
        if (stat.size > limit) throw viewerFail("File is too large to preview (" + sizeLabel(stat.size) + " · limit " + sizeLabel(limit) + ")");
        const bytes = await readBytes(path, win);
        if (!live()) return;
        if (kind === "gzip") {
          const text = decodeText(gunzip(bytes, 64 * MB));
          if (text.includes("\0")) throw viewerFail("Binary file · no text preview");
          this.applyLoadedText(text, true, cx);
          if (this.viewMode === "edit") this.ensureSourceEditor();
          return;
        }
        this.docSeq++;
        const data = this.data = { kind, seq: this.docSeq, size: stat.size };
        if (kind === "image") {
          await this.buildImage(data, bytes, path, stat);
          if (!live()) return;
        }
        else if (kind === "document" || kind === "slides") {
          data.kind = "notebook";
          data.label = (kind === "document" ? "Word document" : "PowerPoint deck") + " · " + sizeLabel(stat.size) + " · text only";
          data.markdown = kind === "document" ? docxToMarkdown(bytes, inflateRaw) : pptxToMarkdown(bytes, inflateRaw);
          if (!data.markdown.trim()) data.empty = kind === "document" ? "This document has no text" : "This deck has no text";
          this.parsedDoc = parseMarkdownBlocks(data.markdown);
          this.parsedDocDirty = false;
          this.markdownPresentation();
        } else if (kind === "sheet") {
          data.kind = "table";
          data.book = openWorkbook(bytes, inflateRaw);
          data.tabs = data.book.sheets.map((sheet) => sheet.name + (sheet.hidden ? " (hidden)" : ""));
          const first = data.book.sheets.findIndex((sheet) => !sheet.hidden);
          this.showSheet(data, first < 0 ? 0 : first);
        } else if (kind === "parquet") {
          data.kind = "table";
          data.parquet = openParquet(bytes, {
            gzip: (u8) => new Uint8Array(zlib.gunzipSync(toAB(u8))),
            zstd: (u8) => new Uint8Array(zlib.zstdDecompressSync(toAB(u8))),
          });
          this.showParquetRows(data, 0);
        } else if (kind === "archive") {
          data.kind = "table";
          const zip = /\.(?:zip|jar|whl)$/i.test(entry.path);
          const listing = zip ? readZip(bytes, 20000) : readTar(/\.(?:tgz|gz)$/i.test(entry.path) ? gunzip(bytes, 256 * MB) : bytes);
          const table = archiveTable(listing);
          this.setTable(data, table.header, table.rows, table.summary);
          if (!table.rows.length) data.empty = "This archive is empty";
        }
        this.hasDataPreview = true;
      } catch (error) {
        if (live()) {
          const office = { sheet: "an Excel workbook", document: "a Word document", slides: "a PowerPoint deck" }[kind];
          this.data = null;
          this.hasDataPreview = false;
          this.fileError = office && /^Not a zip file/.test(error?.viewerMessage ?? "")
            ? "Not " + office + ", or the file is damaged"
            : viewerMessage(error, "Cannot preview this file");
        }
      } finally {
        if (live()) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  async buildImage(data, bytes, path, stat) {
    const info = imageInfo(bytes, path);
    if (!info) throw viewerFail("Not an image, or the file is damaged");
    data.label = info.format + (info.width ? " · " + numberLabel(info.width) + " × " + numberLabel(info.height) : "") + " · " + sizeLabel(stat.size);
    let content = bytes, ext = IMAGE_EXT[info.format];
    if (info.format === "ICO") {
      const icon = icoToPng(bytes, deflate);
      if (!icon) throw viewerFail("Cannot read this icon file");
      content = icon.bytes;
      ext = "png";
      Object.assign(info, { width: icon.width, height: icon.height });
    }
    if (!ext) {
      data.message = info.format + " images cannot be drawn here";
      return;
    }
    data.width = info.width;
    data.height = info.height;
    data.image = await writePreview(sha1(path + "|" + stat.stamp) + "." + ext, content);
  }

  setTable(data, header, rows, label) {
    data.table = { header, rows, truncated: false };
    data.columns = tableColumns(header, rows);
    data.label = label;
    data.rowOffset ??= 0;
  }

  showSheet(data, index) {
    const table = sheetTable(data.book, index);
    data.tab = index;
    data.empty = !table.header.length && !table.rows.length ? "This sheet is empty" : null;
    data.rowOffset = 0;
    this.setTable(data, table.header, table.rows, numberLabel(table.rows.length) + " rows · " + table.header.length + " columns"
      + (table.truncated ? " · first 5,000 shown" : "") + (table.wide ? " · first 200 columns" : ""));
  }

  showParquetRows(data, start) {
    const pq = data.parquet;
    const rows = pq.numRows ? pq.readRows(start, Math.min(PARQUET_PAGE, pq.numRows - start)).map((row) => row.map(formatCell)) : [];
    data.rowOffset = start;
    data.empty = pq.numRows ? null : "This file has no rows";
    data.pager = { prev: start > 0, next: start + rows.length < pq.numRows, start };
    this.setTable(data, pq.columns.map((col) => col.name), rows, (pq.numRows
      ? "Rows " + numberLabel(start + 1) + "–" + numberLabel(start + rows.length) + " of " + numberLabel(pq.numRows)
      : "0 rows") + " · " + pq.columns.length + " columns");
  }

  // `step` pages Parquet rows (-1 or 1); `sheet` picks a workbook sheet.
  turnTable(data, { step = 0, sheet = null }, cx) {
    if (this.data !== data) return;
    try {
      if (sheet !== null) this.showSheet(data, sheet);
      else if (data.parquet) this.showParquetRows(data, Math.max(0, data.pager.start + step * PARQUET_PAGE));
    } catch (error) {
      this.data = null;
      this.hasDataPreview = false;
      this.fileError = viewerMessage(error, "Cannot read this part of the file");
    }
    cx.notify();
  }

  async openPdf(path, stat, page, reqSeq, cx, win) {
    let r;
    try {
      r = await exec("pdfinfo", [path]);
    } catch (error) {
      if (/program not found|cannot run/i.test(String(error?.message))) throw viewerFail("PDF preview needs Poppler: install it and put pdfinfo and pdftoppm on PATH");
      throw error;
    }
    if (!this.alive || this.loadSeq !== reqSeq) return;
    if (r.code !== 0) {
      if (/password/i.test(r.stderr)) throw viewerFail("This PDF is password-protected");
      if (/Couldn't open/i.test(r.stderr)) throw viewerFail("This file is no longer available");
      throw viewerFail("Not a PDF file, or the file is damaged");
    }
    const info = parsePdfInfo(r.stdout);
    if (!info.pages) throw viewerFail("This PDF has no pages");
    this.docSeq++;
    this.data = { kind: "pdf", seq: this.docSeq, path, key: sha1(path + "|" + stat.stamp), info, size: stat.size,
      page: Math.max(1, Math.min(info.pages, page)), win };
    this.hasDataPreview = true;
    this.showPdfPage(this.data.page, cx);
  }

  showPdfPage(page, cx) {
    const data = this.data;
    if (data?.kind !== "pdf" || page < 1 || page > data.info.pages) return;
    data.page = page;
    data.image = null;
    data.error = null;
    cx.notify();
    cx.spawn(async (acx) => {
      try {
        const name = data.key + "-p" + page + ".png", dir = previewDir();
        await fs.mkdir(dir, { recursive: true });
        if (!(await fs.exists(dir + "/" + name))) {
          const r = await exec("pdftoppm", ["-png", "-r", "144", "-f", String(page), "-l", String(page), "-singlefile",
            data.path, nativePath(dir + "/" + name.slice(0, -4), data.win)]);
          if (r.code !== 0) throw viewerFail(/password/i.test(r.stderr) ? "This PDF is password-protected" : "Cannot draw this page");
        }
        await touchPreview(name);
        // The page's pixel size gives its shape; pages of one PDF can differ.
        const head = await fs.readFile(dir + "/" + name);
        if (this.data !== data || data.page !== page) return;
        const size = imageInfo(head, name);
        data.image = "data/file-viewer/preview/" + name;
        data.width = size?.width ?? data.info.width * 2;
        data.height = size?.height ?? data.info.height * 2;
      } catch (error) {
        if (this.data !== data || data.page !== page) return;
        data.error = /program not found|cannot run/i.test(String(error?.message))
          ? "PDF preview needs Poppler: install it and put pdfinfo and pdftoppm on PATH"
          : error?.viewerMessage || "Cannot draw this page";
      }
      if (this.alive && this.data === data) acx.notify();
    });
  }

  // `afterSave(cx, spaceId, live)` runs once the write lands; `live` is false when the user
  // switched Spaces while the write was in flight.
  save(cx, afterSave, { expectedOverride = undefined } = {}) {
    if (this.page) return;
    // A second Ctrl+S during an in-flight write would send a stale `expected` and report a false conflict.
    if (this.saving) {
      if (afterSave) this.queuedAfterSave = afterSave;
      return;
    }
    if (this.activeBlock !== null && this.blockEditor) {
      const cur = this.parsedDoc.blocks[this.activeBlock];
      if (cur && cur.raw !== this.blockEditor.value()) {
        cur.raw = this.blockEditor.value();
        this.workingText = serializeBlocks(this.parsedDoc);
        if (this.sourceEditor) this.sourceEditor.set_value(this.workingText);
        this.dirty = toLF(this.workingText) !== toLF(this.diskText);
      }
    } else if (this.sourceEditor && this.editStyle === "source") {
      const val = this.sourceEditor.value();
      if (val !== this.workingText) {
        this.workingText = val;
        this.parsedDocDirty = true;
        this.docSeq++;
        this.dirty = toLF(this.workingText) !== toLF(this.diskText);
      }
    }
    if (!this.canEdit || !this.dirty || !this.loadedEntry) {
      afterSave?.(cx, this.loadedSpaceId ?? this.activeSpaceId, true, this.loadedKey);
      return;
    }
    const { root, path, on } = this.loadedEntry;
    const keyAtStart = this.loadedKey;
    const spaceIdAtStart = this.loadedSpaceId ?? this.activeSpaceId ?? activeSpace()?.id;
    const workingLF = toLF(this.workingText);
    const outText = restoreEol(workingLF, this.eol);
    const expected = expectedOverride !== undefined ? expectedOverride : this.diskText;
    const entryAtStart = this.loadedEntry;
    const wopts = { windows: this.isWinEntry(entryAtStart) };
    const fullPath = joinPath(root, path, wopts);
    const epochAtStart = getBus().watchEpoch;
    this.saving = true;
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(fullPath, outText, expected);
        const bus = getBus();
        if (!on) cachePut(bus, this.cacheKey(entryAtStart), outText, epochAtStart, true);
        // Update the parked buffer of the Space that started the save.
        const buf = this.spaceBuffers.get(spaceIdAtStart);
        if (buf && buf.loadedKey === keyAtStart) {
          buf.diskText = outText;
          buf.eol = detectEol(outText);
          buf.dirty = toLF(buf.workingText) !== toLF(outText);
          buf.note = "Saved";
          buf.externalChange = null;
        }
        // And the live buffer, even after an A -> B -> A switch that bumped `loadSeq`.
        const live = this.activeSpaceId === spaceIdAtStart && this.loadedKey === keyAtStart;
        if (live) {
          this.diskText = outText;
          this.eol = detectEol(outText);
          this.dirty = toLF(this.workingText) !== toLF(outText);
          this.note = "Saved";
          this.externalChange = null;
          this.pendingDiskReload = false;
        }
        const stillDirty = live ? this.dirty : Boolean(buf?.dirty);
        const queued = this.queuedAfterSave;
        this.queuedAfterSave = null;
        if (!stillDirty) {
          afterSave?.(cx, spaceIdAtStart, live, keyAtStart);
          if (queued && queued !== afterSave) queued(cx, spaceIdAtStart, live, keyAtStart);
        }
      } catch (err) {
        this.queuedAfterSave = null;
        const bus = getBus();
        if (!on) cacheDrop(bus, this.cacheKey(entryAtStart));
        let diskNow = undefined;
        try { diskNow = await readTextFile(fullPath, { on: on ?? null }); } catch {}
        const snap = this.spaceBuffers.get(spaceIdAtStart);
        const live = this.activeSpaceId === spaceIdAtStart && this.loadedKey === keyAtStart;
        if (diskNow !== undefined && diskNow !== expected) {
          const ext = {
            kind: diskNow === null ? "deleted" : "modified",
            diskText: typeof diskNow === "string" ? diskNow : null,
            dismissed: false,
          };
          if (snap?.loadedKey === keyAtStart) { snap.externalChange = ext; snap.note = null; }
          if (live) { this.externalChange = ext; this.note = null; }
        } else {
          const rawMsg = String(err?.message ?? err ?? "").replace(/^(?:[A-Za-z]*Error:\s*)+/, "").trim();
          const message = rawMsg ? `Save failed: ${rawMsg}` : "Could not save file";
          if (snap?.loadedKey === keyAtStart) snap.note = message;
          if (live) this.note = message;
        }
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  closeViewer(force, cx, targetSpaceId = this.loadedSpaceId, expectedKey = undefined) {
    const bus = getBus();
    const spaceId = targetSpaceId ?? this.activeSpaceId ?? activeSpace()?.id;
    const targetDirty = spaceId && this.loadedSpaceId && spaceId !== this.loadedSpaceId
      ? Boolean(this.spaceBuffers.get(spaceId)?.dirty)
      : this.dirty;
    if (targetDirty && !force) {
      if (!spaceId || !this.loadedSpaceId || spaceId === this.loadedSpaceId) this.confirmClose = true;
      cx.notify();
      return;
    }
    // Save & Close: a newer file opened in that Space while the write ran must survive.
    if (expectedKey !== undefined && spaceId) {
      const current = bus.bySpace[spaceId];
      if (current?.path && this.canonicalKey(current) !== expectedKey) {
        this.confirmClose = false;
        cx.notify();
        return;
      }
    }
    const liveOwner = this.loadedSpaceId ?? this.activeSpaceId;
    const ownsLiveBuffer = !spaceId || !liveOwner || spaceId === liveOwner;
    const oldKey = !ownsLiveBuffer ? this.canonicalKey(bus.bySpace[spaceId]) : this.loadedKey;
    if (oldKey) {
      const prefix = `${oldKey}#`;
      for (const set of [this.mermaidSourceOpen, this.mermaidZoomActual]) {
        for (const key of set) if (key.startsWith(prefix)) set.delete(key);
      }
    }
    if (spaceId) {
      ++bus.navToken;
      bus.navTokenBySpace[spaceId] = (bus.navTokenBySpace[spaceId] ?? 0) + 1;
      mintSpaceNavSeq(bus, spaceId);
    }
    const currentActiveId = spaces().find((s) => s.active)?.id ?? null;
    if (!ownsLiveBuffer) {
      // Closing a Space other than the one currently loaded in `this.*` (including A -> edit B -> A
      // before render() parked B): never erase `this.*`'s live buffer.
      delete bus.bySpace[spaceId];
      delete bus.loadedBySpace?.[spaceId];
      this.spaceBuffers.delete(spaceId);
      this.persistBySpace();
      if (currentActiveId === (spaceId ?? null)) {
        bus.viewerShown = false;
        run("layout.hide", { id: "viewer" });
      }
      bus.wakeFiles?.();
      cx.notify();
      return;
    }
    this.confirmClose = false;
    this.pendingSwitch = null;
    this.dirty = false;
    if (spaceId) {
      delete bus.bySpace[spaceId];
      delete bus.loadedBySpace?.[spaceId];
      this.spaceBuffers.delete(spaceId);
      this.persistBySpace();
    }
    this.loadEntry(null, cx);
    // Herdr may already be showing another Space whose render has not reached us yet: read the live
    // active Space, never `this.activeSpaceId`, before hiding the shared viewer panel.
    if (currentActiveId === (spaceId ?? null)) {
      bus.viewerShown = false;
      run("layout.hide", { id: "viewer" });
    }
    bus.wakeFiles?.();
    cx.notify();
  }

  revealCurrentFile(cx) {
    const entry = this.loadedEntry, space = activeSpace();
    if (!entry?.path || !entry.root || !space || this.loadedSpaceId !== space.id) return;
    if (findNode(layout(), "files")?.hidden) run("layout.show", { id: "files" });
    const bus = getBus();
    const seq = nextBusSeq(bus);
    const request = {
      id: `${seq}-${Math.random().toString(36).slice(2, 8)}`,
      seq, spaceId: space.id, root: entry.root, path: entry.path,
      fullPath: joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) }), on: entry.on ?? null,
    };
    bus.revealRequest = request;
    try { setShared("fileViewer.revealRequest", request); } finally { bus.wakeFiles?.(); }
  }

  openLink(url, cx, blockId) {
    if (!url) return;
    const generation = ++this.wikiLinkGeneration;
    if (/^https?:\/\//i.test(url)) {
      cx.open_url(url);
      return;
    }
    if (url.startsWith("#")) {
      this.openAnchor(url.slice(1), cx);
      return;
    }
    if (!this.loadedEntry) return;
    const entry = this.loadedEntry;
    const space = activeSpace();
    if (!space) return;
    const windows = this.isWinEntry(entry);
    if (/^wikilink:\/\//i.test(url)) {
      const candidates = resolveWikilinkTargets(entry, url, { windows });
      const bus = getBus(), nav = bus.navTokenBySpace[space.id], load = this.loadSeq;
      const current = () => this.alive && this.wikiLinkGeneration === generation && this.loadSeq === load
        && activeSpace()?.id === space.id && bus.navTokenBySpace[space.id] === nav;
      cx.spawn(async (cx) => {
        for (const target of candidates) {
          let result;
          try {
            result = await readTextFile(joinPath(target.root, target.path, { windows }), { on: entry.on ?? null });
          } catch {}
          if (!current()) return;
          if (typeof result === "string") {
            this.navigateToLink(target, target.anchor, entry, space, cx, blockId);
            return;
          }
        }
      });
      return;
    }
    const hashIdx = url.indexOf("#");
    const anchor = hashIdx >= 0 ? url.slice(hashIdx + 1).trim() : "";
    const clean = url.split("#")[0].split("?")[0];
    if (!clean) return;
    const target = resolveLinkTarget(entry, clean, { windows });
    if (!target) return;
    this.navigateToLink(target, anchor, entry, space, cx, blockId);
  }

  // `blockId` starts with the index of the Markdown block that holds the clicked link.
  navigateToLink(target, anchor, entry, space, cx, blockId) {
    let back = Array.isArray(entry.back) ? entry.back : [];
    if (this.canonicalKey({ root: target.root, path: target.path, on: entry.on }) !== this.canonicalKey(entry)) {
      const block = Number.parseInt(blockId, 10);
      back = [...back, { root: entry.root, path: entry.path, on: entry.on ?? null, ...(block >= 0 && !this.page ? { block } : {}) }].slice(-BACK_LIMIT);
    }
    this.requestEntry({
      root: target.root,
      path: target.path,
      on: entry.on,
      ...(anchor ? { anchor } : {}),
      ...(back.length ? { back } : {}),
    }, space, cx);
  }

  // The file whose link opened the current one, or null when it was opened from Files or a terminal.
  backTarget() {
    const back = this.loadedEntry?.back;
    return Array.isArray(back) && back.at(-1)?.path ? back.at(-1) : null;
  }

  goBack(cx) {
    const target = this.backTarget(), space = activeSpace();
    if (!target || !space || this.loadedSpaceId !== space.id) return;
    const back = this.loadedEntry.back.slice(0, -1);
    this.requestEntry({ ...target, ...(back.length ? { back } : {}) }, space, cx);
  }

  // Return to the block that holds the link, once: a later reload keeps the reader's own position.
  restoreBackPosition(entry) {
    if (!(entry.block >= 0) || !MD_RE.test(entry.path)) return;
    if (this.loadedEntry) delete this.loadedEntry.block;
    try { this.previewScroll?.scroll_to_item(entry.block); } catch {}
  }

  requestEntry(entry, space, cx) {
    const bus = getBus();
    const seq = mintSpaceNavSeq(bus, space.id);
    ++bus.navToken;
    bus.navTokenBySpace[space.id] = (bus.navTokenBySpace[space.id] ?? 0) + 1;
    bus.bySpace[space.id] = { ...entry, seq };
    this.persistBySpace();
    bus.wakeFiles?.();
    cx.notify();
  }

  // `#heading-slug` links: jump to the heading block (activating it in Visual mode).
  openAnchor(rawSlug, cx) {
    if (isDataPath(this.loadedEntry?.path)) return;
    this.ensureParsedDoc();
    let slug = String(rawSlug ?? "");
    try { slug = decodeURIComponent(slug); } catch {}
    const visual = this.viewMode === "edit" && this.editStyle === "visual";
    const footnotes = this.markdownPresentation().footnotes;
    if (slug.startsWith("fn-") && footnotes.has(slug.slice(3))) {
      if (visual && this.canEdit) this.commitActiveBlock();
      const scroll = visual ? this.visualScroll : this.viewMode === "preview" ? this.previewScroll : null;
      scroll?.scroll_to_item(this.parsedDoc.blocks.length + [...this.markdownPresentation().footnotes.keys()].indexOf(slug.slice(3)) + 1);
      cx.notify();
      return;
    }
    slug = headingSlug(slug.replace(/-/g, " "));
    if (!slug) return;
    let idx = this.parsedDoc.blocks.findIndex((b) => b.kind === "heading"
      && headingSlug(b.raw.split("\n")[0].replace(/^ {0,3}#{1,6}\s*/, "").replace(/\s+#+\s*$/, "")) === slug);
    if (idx < 0) return;
    this.anchorBlock = idx;
    // Consume the anchor in every mode: scroll Preview / Visual straight to the heading block.
    if (visual && this.canEdit) {
      this.activateBlock(idx, cx);
      if (this.activeBlock !== null) idx = this.activeBlock;
    }
    try {
      if (visual) this.visualScroll?.scroll_to_item(idx);
      else if (this.viewMode === "preview") this.previewScroll?.scroll_to_item(idx);
    } catch {}
    this.anchorBlock = null;
    cx.notify();
  }

  ensureOutlineSearchState() {
    if (this.outlineSearchState || checking()) return;
    try {
      const state = InputState.new({ placeholder: "Search...", value: this.outlineQuery });
      state.on("change", (_e, cx) => {
        this.outlineQuery = state.value();
        cx.notify();
      });
      this.outlineSearchState = state;
    } catch {}
  }

  clampOutlineWidth(width) {
    const maxW = Math.max(220, Math.min(480, Math.floor((this.viewerWidth ?? 640) * 0.55)));
    return Math.round(Math.max(160, Math.min(maxW, Number(width) || 232)));
  }

  toggleOutline(cx) {
    this.outlineOpen = !this.outlineOpen;
    this.outlineDrag = null;
    try { localStorage.setItem("outlineOpen", this.outlineOpen ? "1" : "0"); } catch {}
    if (!this.outlineOpen) this.outlineSearchState?.blur();
    cx.notify();
  }

  toggleOutlineSearch(cx) {
    this.outlineSearchOpen = !this.outlineSearchOpen;
    if (this.outlineSearchOpen) {
      this.ensureOutlineSearchState();
      this.outlineSearchState?.focus();
    } else {
      this.outlineQuery = "";
      this.outlineSearchState?.set_value("");
      this.outlineSearchState?.blur();
    }
    cx.notify();
  }

  jumpToOutlineNode(node, cx) {
    if (!node) return;
    this.activeOutlineId = node.id;
    const visual = this.viewMode === "edit" && this.editStyle === "visual";
    if (visual) {
      this.commitActiveBlock();
      try { this.visualScroll?.scroll_to_item(node.blockIdx, "top"); } catch {}
    } else if (this.viewMode === "preview") {
      try { this.previewScroll?.scroll_to_item(node.blockIdx, "top"); } catch {}
    } else if (this.sourceEditor) {
      try {
        this.sourceEditor.set_selected_range({ start: node.charOffset, end: node.charOffset });
        this.sourceEditor.focus();
      } catch {}
    }
    cx.notify();
  }

  renderOutlineNodes(nodes, queryActive, t, cx) {
    return nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const collapsed = !queryActive && this.outlineCollapsed.has(node.id);
      const isActive = this.activeOutlineId === node.id;
      const row = h_flex().id(`outline-row-${node.id}`).w_full().min_w(0).items_start().gap(4).px(4).py(4).rounded(5).cursor_pointer()
        .when(isActive, (el) => el.bg(t.selected).text_color(t.foreground))
        .when(!isActive, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => this.jumpToOutlineNode(node, cx))
        .child(
          hasChildren
            ? div().id(`outline-fold-${node.id}`).size(16).mt(1).flex_none().rounded(4).flex().items_center().justify_center().cursor_pointer()
                .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label(collapsed ? "Expand section" : "Collapse section")
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  if (this.outlineCollapsed.has(node.id)) this.outlineCollapsed.delete(node.id);
                  else this.outlineCollapsed.add(node.id);
                  cx.notify();
                })
                .child(svg(`mods/file-viewer/${collapsed ? "chevron-right" : "chevron-down"}.svg`).size(11).flex_none())
            : div().w(4).flex_none()
        )
        .child(div().flex_1().min_w(0).text_size(12.5).when(isActive, (el) => el.font_medium()).child(node.text));

      if (!hasChildren || collapsed) return row;
      return v_flex().id(`outline-branch-${node.id}`).w_full().min_w(0).gap(2)
        .child(row)
        .child(
          v_flex().w_full().min_w(0).ml(11).pl(10).gap(2).border_l_1().border_color(t.border)
            .children(this.renderOutlineNodes(node.children, queryActive, t, cx))
        );
    });
  }

  renderOutlinePane(t, cx) {
    this.ensureParsedDoc();
    if (this.outlineCache?.docSeq !== this.docSeq) {
      this.outlineCache = { docSeq: this.docSeq, tree: extractOutlineTree(this.parsedDoc) };
    }
    const fullTree = this.outlineCache.tree;
    const parentIds = collectParentIds(fullTree);
    const allCollapsed = parentIds.size > 0 && [...parentIds].every((id) => this.outlineCollapsed.has(id));
    const queryActive = Boolean(this.outlineQuery.trim());
    const visibleTree = filterOutlineTree(fullTree, this.outlineQuery);

    const toolBtn = (id, iconName, active, tip, onClick) =>
      div().id(id).size(24).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
        .accessibility_label(tip)
        .tooltip(tip)
        .when(active, (el) => el.bg(t.selected).text_color(t.accent))
        .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(svg(`mods/file-viewer/${iconName}.svg`).size(13.5).flex_none());

    const topBar = h_flex().h(32).flex_none().px(10).gap(4).items_center()
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.muted).child("Outline"))
      .child(toolBtn("outline-search-toggle", "search", this.outlineSearchOpen, this.outlineSearchOpen ? "Hide search" : "Search headings", (_e, cx) => this.toggleOutlineSearch(cx)))
      .when(parentIds.size > 0, (bar) =>
        bar.child(toolBtn(
          "outline-collapse-all",
          allCollapsed ? "expand-all" : "collapse-all",
          false,
          allCollapsed ? "Expand all headings" : "Collapse all headings",
          (_e, cx) => {
            if (allCollapsed) this.outlineCollapsed.clear();
            else this.outlineCollapsed = new Set(parentIds);
            cx.notify();
          }
        ))
      );

    return v_flex().id("viewer-outline").w(this.clampOutlineWidth(this.outlineWidth)).h_full().min_h(0).flex_none().bg(t.background)
      .child(topBar)
      .child(div().h(1).w_full().flex_none().bg(t.border))
      .when(this.outlineSearchOpen, (panel) => {
        this.ensureOutlineSearchState();
        return panel.child(
          h_flex().mx(8).mt(8).mb(2).h(28).px(8).gap(6).items_center().rounded(5).bg(t.raised).border_1().border_color(t.border)
            .child(svg("mods/file-viewer/search.svg").size(13).flex_none().text_color(t.dim))
            .when(Boolean(this.outlineSearchState), (box) =>
              box.child(div().flex_1().min_w(0).child(Input.new(this.outlineSearchState)))
            )
            .when(Boolean(this.outlineQuery), (box) =>
              box.child(
                div().id("outline-search-clear").size(18).flex_none().rounded(4).flex().items_center().justify_center().cursor_pointer()
                  .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Clear search")
                  .on_click((_e, cx) => {
                    this.outlineQuery = "";
                    this.outlineSearchState?.set_value("");
                    cx.notify();
                  })
                  .child(svg("mods/file-viewer/close.svg").size(12).flex_none())
              )
            )
        );
      })
      .child(
        v_flex().id("outline-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").px(8).pt(this.outlineSearchOpen ? 6 : 12).pb(8).gap(2)
          .when(visibleTree.length > 0, (list) => list.children(this.renderOutlineNodes(visibleTree, queryActive, t, cx)))
          .when(visibleTree.length === 0, (list) =>
            list.child(div().px(8).py(12).text_size(12).text_color(t.dim).child(queryActive ? "No matching headings" : "No headings"))
          )
      );
  }
  formatToolbarAction(kind, cx) {
    if (!this.canEdit) return;
    if (this.editStyle === "source") {
      this.ensureSourceEditor();
      if (!this.sourceEditor) return;
      applyFormatToState(this.sourceEditor, kind);
      this.sourceEditor.focus();
      cx.notify();
      return;
    }
    if (this.activeBlock === null || !this.blockEditor) {
      const seed = LINE[kind] ? `${LINE[kind]}` : kind === "rule" ? "---" : "";
      this.appendAndEditBlock(seed, cx);
      if (INLINE[kind] && this.blockEditor) applyFormatToState(this.blockEditor, kind);
      cx.notify();
      return;
    }
    applyFormatToState(this.blockEditor, kind);
    this.blockEditor.focus();
    cx.notify();
  }

  renderToolbar(t) {
    return h_flex().flex_none().flex_wrap().gap(2).px(10).py(5).items_center()
      .children(TOOLS.map((tool) => tool === null
        ? div().w(1).h(14).mx(4).bg(t.border)
        : div().id(`vfmt-${tool[0]}`).size(26).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
          .text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .accessibility_label(tool[1])
          .tooltip(tool[1])
          .on_click((_e, cx) => this.formatToolbarAction(tool[0], cx))
          .child(svg(`mods/file-viewer/fmt-${tool[2]}.svg`).size(tool[3]).flex_none())
      ));
  }

  getMermaidGeometry(source, palette, cx) {
    if (typeof source !== "string" || !source.trim()) return { ok: false, reason: "Empty Mermaid diagram" };
    const baseKey = mermaidCacheKey(source, palette);
    const hit = mermaidCompileCache.get(baseKey);
    if (hit) {
      mermaidCompileCache.delete(baseKey);
      mermaidCompileCache.set(baseKey, hit);
      return hit;
    }
    if (checking() || !cx) {
      const res = compileMermaidSvg(source, palette);
      const entry = res.ok
        ? { ok: true, baseKey, svg: res.svg, width: res.width, height: res.height }
        : { ok: false, reason: res.reason };
      mermaidCompileCache.set(baseKey, entry);
      while (mermaidCompileCache.size > MERMAID_CACHE_MAX) mermaidCompileCache.delete(mermaidCompileCache.keys().next().value);
      return entry;
    }
    const pending = { ok: true, status: "compiling", baseKey };
    mermaidCompileCache.set(baseKey, pending);
    while (mermaidCompileCache.size > MERMAID_CACHE_MAX) mermaidCompileCache.delete(mermaidCompileCache.keys().next().value);
    cx.spawn(async (acx) => {
      const res = compileMermaidSvg(source, palette);
      const entry = res.ok
        ? { ok: true, baseKey, svg: res.svg, width: res.width, height: res.height }
        : { ok: false, reason: res.reason };
      mermaidCompileCache.delete(baseKey);
      mermaidCompileCache.set(baseKey, entry);
      while (mermaidCompileCache.size > MERMAID_CACHE_MAX) mermaidCompileCache.delete(mermaidCompileCache.keys().next().value);
      if (this.alive) acx.notify();
    });
    return pending;
  }

  ensureMermaidAsset(geom, dispW, dispH, assetKey, cx) {
    const cached = mermaidMemCache.get(assetKey);
    if (cached) {
      mermaidMemCache.delete(assetKey);
      // Let the failure render as source before a later redraw retries the write.
      if (cached.status !== "error" || Date.now() < cached.retryAfter) {
        mermaidMemCache.set(assetKey, cached);
        return { ready: cached.status === "ready", status: cached.status, relPath: cached.relPath };
      }
    }
    // `herdr-app check` must not touch the disk.
    if (checking()) return { ready: false, status: "writing" };

    const fileName = assetKey + ".svg";
    const svgOut = scaleSvgForDisplay(geom.svg, dispW, dispH);
    const fresh = { status: "writing", relPath: "data/file-viewer/mermaid/" + fileName };
    mermaidMemCache.set(assetKey, fresh);
    while (mermaidMemCache.size > MERMAID_CACHE_MAX) mermaidMemCache.delete(mermaidMemCache.keys().next().value);
    cx.spawn(async (cx) => {
      try {
        const dir = appHome().replace(/\\/g, "/") + "/data/file-viewer/mermaid";
        if (!cacheDirReady) { await fs.mkdir(dir, { recursive: true }); cacheDirReady = true; }
        const file = `${dir}/${fileName}`;
        let validOnDisk = false;
        if (await fs.exists(file)) {
          const current = await fs.readFile(file, "utf8").catch(() => "");
          validOnDisk = typeof current === "string" && current.trimEnd().endsWith("</svg>");
        }
        if (!validOnDisk) {
          try {
            await fs.writeFile(file, svgOut);
          } catch {
            // The cache directory may have been removed since it was created.
            cacheDirReady = false;
            await fs.mkdir(dir, { recursive: true });
            cacheDirReady = true;
            await fs.writeFile(file, svgOut);
          }
        }
        try {
          let lru = [];
          try {
            const parsed = JSON.parse(localStorage.getItem("mermaidLru") ?? "[]");
            if (Array.isArray(parsed)) lru = parsed.filter((x) => typeof x === "string");
          } catch { /* ignore */ }
          lru = lru.filter((x) => x !== fileName);
          lru.push(fileName);
          const names = (await fs.readdir(dir)).filter((n) => /^m-[0-9a-f]+(?:-w\d+)?\.svg$/.test(n));
          if (names.length > MERMAID_CACHE_MAX) {
            const rank = new Map(lru.map((n, i) => [n, i]));
            const removable = names
              .filter((n) => n !== fileName && !mermaidMemCache.has(n.slice(0, -4)))
              .sort((a, b) => (rank.get(a) ?? -1) - (rank.get(b) ?? -1));
            const dropCount = Math.max(0, names.length - MERMAID_CACHE_MAX);
            for (const victim of removable.slice(0, dropCount)) {
              try { await fs.unlink(`${dir}/${victim}`); } catch { /* skip */ }
              lru = lru.filter((x) => x !== victim);
            }
          }
          if (lru.length > MERMAID_CACHE_MAX * 2) lru = lru.slice(-MERMAID_CACHE_MAX);
          try { localStorage.setItem("mermaidLru", JSON.stringify(lru)); } catch { /* ignore */ }
        } catch { /* pruning is best effort */ }
        fresh.status = "ready";
      } catch {
        fresh.status = "error";
        fresh.retryAfter = Date.now() + MERMAID_RETRY_DELAY_MS;
      }
      if (this.alive) cx.notify();
    });
    return { ready: false, status: "writing" };
  }

  mermaidCardKey(mSrc, seen) {
    const hash = fnv1aHex(mSrc);
    const occurrence = seen.get(hash) ?? 0;
    seen.set(hash, occurrence + 1);
    return `${this.loadedKey ?? ""}#${hash}:${occurrence}`;
  }

  renderMermaidCard(block, idx, mermaidSrc, t, opts, cx) {
    const visualEditable = Boolean(opts?.visualEditable);
    const editBlockIndex = opts?.editBlockIndex ?? idx;
    const fontFamily = opts?.fontFamily;
    const key = opts.cardKey;
    const lum = (hex) => {
      const m = /^#?([0-9a-f]{6})/i.exec(String(hex ?? ""));
      if (!m) return 0;
      const n = parseInt(m[1], 16);
      return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    };
    const isDark = lum(t.background ?? t.raised) < 0.5;
    const palette = deriveMermaidPalette(t, isDark);
    const geom = this.getMermaidGeometry(mermaidSrc, palette, cx);
    const showSource = this.mermaidSourceOpen.has(key);
    const zoom100 = this.mermaidZoomActual.has(key);

    let needsScaleDown = false, dispW = 0, dispH = 0, assetState = { ready: false, status: "error" };
    if (geom.ok && geom.status === "compiling") {
      assetState = { ready: false, status: "compiling" };
      dispH = 88;
    } else if (geom.ok) {
      // `on_size_change` reports logical px directly (`gpui-kit.d.ts:746`).
      const rawAvailW = Math.max(200, Math.floor((this.viewerWidth ?? 520) - 74));
      const fitW = Math.max(200, Math.floor(rawAvailW / 8) * 8);
      needsScaleDown = geom.width > fitW;
      dispW = zoom100 || !needsScaleDown ? Math.round(geom.width) : fitW;
      dispH = Math.max(24, Math.round(geom.height * (dispW / geom.width)));
      const assetKey = zoom100 || !needsScaleDown ? geom.baseKey : `${geom.baseKey}-w${dispW}`;
      assetState = this.ensureMermaidAsset(geom, dispW, dispH, assetKey, cx);
    }
    const asset = geom.ok ? { ok: true, ...assetState } : geom;
    const btn = (id) => div().id(id).size(22).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer();
    const wantSource = !asset.ok || showSource || asset.status === "error";

    const header = h_flex().h(28).flex_none().px(12).gap(6).items_center()
      .child(div().text_size(11).font_medium().text_color(t.dim).child("Mermaid"))
      .child(
        div().flex_1().min_w(0).when(!asset.ok, (el) =>
          el.child(div().truncate().text_size(11).text_color(t.muted).child(asset.reason))
        )
      )
      .child(
        h_flex().gap(3).items_center()
          .when(asset.ok && !showSource && needsScaleDown, (el) =>
            el.child(
              div().id(`mermaid-zoom-${idx}`).px(6).h(20).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
                .text_size(10.5).font_medium().text_color(zoom100 ? t.accent : t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label(zoom100 ? "Fit diagram to panel width" : "View at 100% scale")
                .tooltip(zoom100 ? "Fit diagram to panel width" : "View at 100% scale (scroll horizontally)")
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  toggleBoundedSet(this.mermaidZoomActual, key);
                  cx.notify();
                })
                .child(zoom100 ? "Fit" : "1:1")
            )
          )
          .when(asset.ok, (el) =>
            el.child(
              btn(`mermaid-src-${idx}`)
                .text_color(showSource ? t.accent : t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label(showSource ? "Show diagram" : "View Mermaid source")
                .tooltip(showSource ? "Show diagram" : "View Mermaid source")
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  toggleBoundedSet(this.mermaidSourceOpen, key);
                  cx.notify();
                })
                .child(svg("mods/file-viewer/mode-source.svg").size(13).flex_none())
            )
          )
          .when(visualEditable, (el) =>
            el.child(
              btn(`mermaid-edit-${idx}`)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .accessibility_label("Edit Mermaid block")
                .tooltip("Edit Mermaid block")
                .on_click((_e, cx) => { cx.stop_propagation(); this.activateBlock(editBlockIndex, cx); })
                .child(svg("mods/file-viewer/mode-visual.svg").size(13).flex_none())
            )
          )
      );

    let body;
    if (wantSource) {
      const lines = mermaidSrc.split("\n");
      body = v_flex().id(`mermaid-code-${idx}`).w_full().px(14).py(14).gap(2)
        .when(visualEditable, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); this.activateBlock(editBlockIndex, cx); }))
        .children(lines.map((line) =>
          div().w_full().min_w(0).text_size(12).text_color(t.foreground)
            .when(Boolean(fontFamily), (d) => d.font_family(String(fontFamily)))
            .child(line === "" ? " " : line)
        ));
    } else if (!asset.ready) {
      body = v_flex().w_full().h(dispH + 32).items_center().justify_center().text_size(11.5).text_color(t.dim).child("Rendering diagram…");
    } else if (zoom100 && needsScaleDown) {
      body = h_flex().id(`mermaid-scroll-${idx}`).w_full().h(dispH + 36).overflow_x_scrollbar().px(16).py(16)
        .when(!visualEditable, (el) => el.cursor_pointer().tooltip("Click to fit diagram to panel width").on_click((_e, cx) => {
          cx.stop_propagation();
          this.mermaidZoomActual.delete(key);
          cx.notify();
        }))
        .child(image(asset.relPath).w(dispW).h(dispH).flex_none());
    } else {
      body = h_flex().id(`mermaid-fit-${idx}`).w_full().px(16).py(16).items_center().justify_center()
        .when(visualEditable, (el) => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); this.activateBlock(editBlockIndex, cx); }))
        .when(!visualEditable && needsScaleDown, (el) => el.cursor_pointer().tooltip("Click to zoom 1:1 (scroll horizontally)").on_click((_e, cx) => {
          cx.stop_propagation();
          if (!this.mermaidZoomActual.has(key)) toggleBoundedSet(this.mermaidZoomActual, key);
          cx.notify();
        }))
        .child(image(asset.relPath).w(dispW).h(dispH).flex_none());
    }

    return v_flex().id("mermaid-card-" + idx).w_full().min_w(0).rounded(10).bg(t.raised ?? t.surface).border_1().border_color(t.border).overflow_hidden()
      .child(header)
      .child(div().h(1).w_full().flex_none().bg(t.border))
      .child(body);
  }

  renderActiveBlock(block, idx, t, fontFamily, fontSize) {
      const lineCount = Math.max(1, block.raw.split("\n").length);
      const editorHeight = Math.max(54, Math.min(360, lineCount * 22 + 20));
      const badge = KIND_LABELS[block.kind] ?? "Block";
      const miniBtn = (id, icon, label, hoverColor, onClick) =>
        div().id(id).size(22).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
          .text_color(t.muted)
          .hover((st) => st.bg(t.hover).text_color(hoverColor))
          .accessibility_label(label)
          .tooltip(label)
          .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
          .child(svg(`mods/file-viewer/${icon}.svg`).size(13).flex_none());

      return v_flex().id(`vblock-active-${idx}`).w_full().rounded(8).bg(t.raised).border_1().border_color(t.accent + "70").overflow_hidden()
        .on_click((_e, cx) => cx.stop_propagation())
        .on_key_down((e, cx) => {
          if (e.keystroke === "escape") {
            cx.stop_propagation();
            this.commitActiveBlock(cx);
            this.focusHandle?.focus();
            cx.notify();
          }
        })
        .child(
          h_flex().h(28).px(8).gap(6).items_center().justify_between()
            .child(div().pl(2).text_size(11).text_color(t.dim).child(badge))
            .child(
              h_flex().gap(2).items_center()
                .child(miniBtn(`vb-add-${idx}`, "plus", "Insert block below", t.foreground, (cx) => this.insertBlockBelow(idx, cx)))
                .child(miniBtn(`vb-del-${idx}`, "trash", "Delete block", t.ansi1, (cx) => this.deleteBlock(idx, cx)))
                .child(
                  div().id(`vb-done-${idx}`).size(22).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
                    .bg(t.selected).text_color(t.foreground)
                    .hover((st) => st.bg(t.hover))
                    .accessibility_label("Done editing block (Esc)")
                    .tooltip("Done (Esc)")
                    .on_click((_e, cx) => { cx.stop_propagation(); this.commitActiveBlock(cx); this.focusHandle?.focus(); cx.notify(); })
                    .child(svg("mods/file-viewer/check.svg").size(13).flex_none())
                )
            )
        )
        .child(div().h(1).w_full().flex_none().bg(t.border))
        .child(
          fontFamily
            ? Editor.new(this.blockEditor).font_family(String(fontFamily)).text_size(Number(fontSize)).h(editorHeight).w_full()
            : Editor.new(this.blockEditor).text_size(Number(fontSize)).h(editorHeight).w_full()
        );
  }

  markdownPresentation() {
    this.ensureParsedDoc();
    const text = this.data?.kind === "notebook" ? this.data.markdown : this.workingText;
    if (this.presentation && this.presentation.text === text && this.presentation.docSeq === this.docSeq) {
      return this.presentation;
    }
    const doc = this.parsedDoc;
    const first = doc.blocks[0];
    const start = first?.kind === "frontmatter" ? first.raw.length + first.sep.length : 0;
    const bodyText = text.slice(start);
    const hasComments = bodyText.includes("%%");
    const visible = hasComments
      ? text.slice(0, start) + stripExtendedComments(bodyText, { preserveOffsets: true })
      : text;
    const hasNul = hasComments && visible.includes("\0");
    let blockOffsets = null;
    if (hasNul) {
      blockOffsets = new Array(doc.blocks.length);
      let offset = doc.leading.length;
      for (let i = 0; i < doc.blocks.length; i++) {
        blockOffsets[i] = offset;
        offset += doc.blocks[i].raw.length + doc.blocks[i].sep.length;
      }
    }
    const linkDefs = extractLinkDefinitions(hasNul ? visible.slice(start).replaceAll("\0", "") : bodyText);
    const footnotes = extractFootnoteDefinitions(visible, { commentsStripped: true, parsedDoc: hasNul ? null : doc });
    this.presentation = {
      text,
      docSeq: this.docSeq,
      visible,
      hasNul,
      blockOffsets,
      linkDefs,
      footnotes,
      blockCache: new Array(doc.blocks.length),
    };
    return this.presentation;
  }

  getBlockView(presentation, block, idx) {
    let cached = presentation.blockCache[idx];
    if (cached) return cached;
    const raw = presentation.hasNul
      ? presentation.visible.slice(presentation.blockOffsets[idx], presentation.blockOffsets[idx] + block.raw.length).replaceAll("\0", "")
      : block.raw;
    const trimmed = raw.trim();
    let callout = null, mermaid = null, mathFormula = null, properties = null, listInfo = null, mdText = null;
    if (trimmed) {
      if (block.kind === "quote") callout = parseCalloutBlock(raw);
      else if (block.kind === "code") mermaid = extractMermaidSource(raw);
      else if (block.kind === "frontmatter") properties = parseFrontmatterProperties(raw);
      else if (block.kind === "math") mathFormula = extractDisplayMath(raw) ?? raw;
      else if (block.kind === "list") {
        const lines = toLF(raw).split("\n"), fences = listFenceFlags(lines);
        if (lines.some((line, index) => !fences[index] && TASK_LINE_RE.test(line))) {
          listInfo = { lines, fences };
        }
      }
      if (!callout && mermaid === null && block.kind !== "frontmatter" && block.kind !== "math" && block.kind !== "footnote" && !listInfo) {
        mdText = block.kind === "code"
          ? raw
          : withLinkDefs(transformExtendedMarkdown(raw, { footnotes: presentation.footnotes }), presentation.linkDefs);
      }
    }
    cached = { raw, trimmed, callout, mermaid, mathFormula, properties, listInfo, mdText };
    presentation.blockCache[idx] = cached;
    return cached;
  }

  markdownText(id, raw, state, transform = true) {
    const text = transform ? withLinkDefs(transformExtendedMarkdown(raw, { footnotes: state.footnotes }), state.linkDefs) : raw;
    return TextView.markdown(`md-${state.visual ? "visual" : "preview"}-${this.docSeq}-${id}`, text)
      .selectable(!state.visual).on_link_click((url, cx) => this.openLink(url, cx, id));
  }

  markdownPrebuiltText(id, text, state) {
    return TextView.markdown(`md-${state.visual ? "visual" : "preview"}-${this.docSeq}-${id}`, text)
      .selectable(!state.visual).on_link_click((url, cx) => this.openLink(url, cx, id));
  }

  cardButton(id, icon, label, t, action) {
    return div().id(id).size(24).flex_none().rounded(4).flex().items_center().justify_center()
      .cursor_pointer().hover((st) => st.bg(t.hover)).accessibility_label(label).tooltip(label)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(`mods/file-viewer/${icon}.svg`).size(13).flex_none());
  }

  renderCallout(callout, id, state, startLine, depth) {
    const { t } = state;
    const key = `${this.loadedKey}#${id}:${callout.type}`;
    const collapsed = callout.foldable && (this.calloutFoldState.get(key) ?? callout.collapsed);
    const color = t[CALLOUT_COLORS[callout.group]] ?? t.accent;
    const header = h_flex().px(12).py(8).gap(8).items_center().text_color(color)
      .child(svg(`mods/file-viewer/${callout.icon}.svg`).size(14).flex_none())
      .child(div().flex_1().min_w(0).font_semibold().text_color(color).child(callout.title));
    if (callout.foldable) header.child(this.cardButton(
      "callout-fold-" + id, collapsed ? "chevron-right" : "chevron-down",
      (collapsed ? "Expand " : "Collapse ") + callout.title, t,
      (cx) => { this.calloutFoldState.set(key, !collapsed); cx.notify(); },
    ));
    const card = v_flex().id("callout-" + id).w_full().min_w(0).rounded(8)
      .border_1().border_color(color + "38").bg(color + "14").child(header);
    if (!collapsed && callout.body.trim()) {
      const doc = parseMarkdownBlocks(callout.body, { frontmatter: false });
      let line = startLine + 1 + doc.leading.split("\n").length - 1;
      const children = doc.blocks.map((block, index) => {
        const child = this.renderRichBlock(block, block.raw, id + "-" + index, state, line, depth + 1);
        line += (block.raw + block.sep).split("\n").length - 1;
        return child;
      });
      card.child(v_flex().w_full().min_w(0).px(12).pb(10).gap(8).children(children));
    }
    return card;
  }

  renderProperties(block, id, state, prebuiltRows = undefined) {
    const { t } = state;
    const key = `${this.loadedKey}#${id}`;
    const collapsed = this.propertiesFoldState.has(key);
    const card = v_flex().id("properties-" + id).w_full().min_w(0).rounded(8)
      .bg(t.raised ?? t.surface).border_1().border_color(t.border)
      .child(h_flex().px(12).py(6).gap(8).items_center().text_color(t.muted)
        .child(div().flex_1().font_semibold().child("Properties"))
        .child(this.cardButton("properties-fold-" + id, collapsed ? "chevron-right" : "chevron-down",
          collapsed ? "Expand properties" : "Collapse properties", t, (cx) => {
            if (collapsed) this.propertiesFoldState.delete(key); else this.propertiesFoldState.add(key);
            cx.notify();
          })));
    if (collapsed) return card;
    const rows = prebuiltRows !== undefined ? prebuiltRows : parseFrontmatterProperties(block.raw);
    const body = v_flex().px(12).pb(8).gap(4).text_size(12);
    if (rows === null) body.child(div().text_color(t.muted).child(toLF(block.raw).split("\n").slice(1, -1).join("\n") || "—"));
    else if (!rows.length) body.child(div().text_color(t.muted).child("No properties"));
    else for (const { key, values, isList } of rows) {
      const chips = isList || key.toLowerCase() === "tags";
      const value = div().flex().flex_wrap().min_w(0).flex_1().gap(4);
      if (!values.length) value.child(div().text_color(t.dim).child("—"));
      else for (const text of values) value.child(div().min_w(0)
        .when(chips, (el) => el.px(7).py(2).rounded(5).bg(t.selected)).child(text || "''"));
      body.child(h_flex().gap(10).items_start()
        .child(div().w(104).flex_none().truncate().tooltip(key).text_color(t.muted).child(key))
        .child(value));
    }
    return card.child(body);
  }

  renderMath(block, formula, id, { t }) {
    const key = `${this.loadedKey}#${id}`;
    const source = this.mathSourceOpen.has(key);
    return h_flex().id("math-" + id).w_full().min_w(0).px(12).py(8).gap(8).items_start()
      .rounded(8).bg(t.raised ?? t.surface).border_1().border_color(t.border)
      .child(div().flex_1().min_w(0).text_size(source ? 12 : 15).child(source ? block.raw : formatMathUnicode(formula)))
      .child(this.cardButton("math-source-" + id, "mode-source", source ? "Show formula" : "View math source", t, (cx) => {
        if (source) this.mathSourceOpen.delete(key); else this.mathSourceOpen.add(key);
        cx.notify();
      }));
  }

  renderTaskList(lines, fences, id, state, startLine, depth) {
    const { t, topIndex } = state;
    const list = v_flex().w_full().min_w(0).gap(5);
    let plainStart = 0;
    const addPlain = (end) => {
      if (end > plainStart) list.child(div().pl(23).w_full().min_w(0)
        .child(this.markdownText(id + "-lines-" + plainStart, lines.slice(plainStart, end).join("\n"), state)));
    };
    for (const [idx, line] of lines.entries()) {
      const task = !fences[idx] && TASK_LINE_RE.exec(line);
      if (!task) continue;
      addPlain(idx);
      plainStart = idx + 1;
      const status = TASK_STATES[task[2]];
      const checked = task[2].toLowerCase() === "x";
      const interactive = this.canEdit && this.data?.kind !== "notebook";
      const label = status?.[1] ?? (interactive ? (checked ? "Mark task incomplete" : "Mark task complete")
        : checked ? "Completed" : "Incomplete");
      const box = div().id(`task-${id}-${idx}`).mt(2).size(15).flex_none().rounded(4).flex()
        .items_center().justify_center().text_size(11).font_semibold().accessibility_label(label).tooltip(label)
        .when(checked, (el) => el.bg(t.accent).text_color(t.accent_foreground)
          .child(svg("mods/file-viewer/check.svg").size(10).flex_none()))
        .when(!checked, (el) => el.bg(t.raised ?? t.surface).border_1().border_color(t.border))
        .when(Boolean(status), (el) => el.text_color(t[status[2]] ?? t.muted).child(status[0]))
        .when(!status && interactive, (el) => el.cursor_pointer().hover((st) => st.border_color(t.accent))
          .on_click((_e, cx) => { cx.stop_propagation(); this.toggleTaskCheckbox(topIndex, startLine + idx, cx, depth); }));
      const indent = Math.min(8, task[1].match(/^[ \t]*/)[0].replaceAll("\t", "    ").length);
      list.child(h_flex().w_full().min_w(0).pl(indent * 6).gap(8).items_start().child(box)
        .child(div().flex_1().min_w(0).opacity(checked ? 0.56 : 1)
          .child(this.markdownText(id + "-task-" + idx, task[4] || " ", state))));
    }
    addPlain(lines.length);
    return list;
  }

  renderRichBlock(block, raw, id, state, startLine = 0, depth = 0, view = null) {
    const { t, visual, fontFamily, cx, topIndex } = state;
    if (view ? !view.trimmed : !raw.trim()) return visual && this.canEdit
      ? div().text_size(11).text_color(t.dim).child("Comment") : div().h(0);
    if (block.kind === "quote") {
      const callout = view ? view.callout : parseCalloutBlock(raw);
      if (callout) return this.renderCallout(callout, id, state, startLine, depth);
    }
    if (block.kind === "code") {
      const mermaid = view ? view.mermaid : extractMermaidSource(raw);
      if (mermaid !== null) return this.renderMermaidCard(block, id, mermaid, t,
        { visualEditable: visual && this.canEdit, editBlockIndex: topIndex, fontFamily, cardKey: this.mermaidCardKey(mermaid, state.mermaidSeen) }, cx);
    }
    if (block.kind === "frontmatter") return this.renderProperties(block, id, state, view ? view.properties : undefined);
    if (block.kind === "math") return this.renderMath(block, view ? view.mathFormula : (extractDisplayMath(raw) ?? raw), id, state);
    if (block.kind === "footnote") return visual && this.canEdit
      ? div().text_size(11).text_color(t.dim).child("Footnote " + (/\[\^([^\]]+)\]/.exec(raw)?.[1] ?? "")) : div().h(0);
    if (block.kind === "hr" && visual) return div().py(6).child(div().h(1).w_full().bg(t.border));
    if (block.kind === "list") {
      if (view) {
        if (view.listInfo) return this.renderTaskList(view.listInfo.lines, view.listInfo.fences, id, state, startLine, depth);
      } else {
        const lines = toLF(raw).split("\n"), fences = listFenceFlags(lines);
        if (lines.some((line, index) => !fences[index] && TASK_LINE_RE.test(line))) {
          return this.renderTaskList(lines, fences, id, state, startLine, depth);
        }
      }
    }
    if (view && view.mdText !== null) return this.markdownPrebuiltText(id, view.mdText, state);
    return this.markdownText(id, raw, state, block.kind !== "code");
  }

  renderMarkdownRows(state) {
    const presentation = this.markdownPresentation();
    state = { ...state, ...presentation, mermaidSeen: new Map() };
    const rows = this.parsedDoc.blocks.map((block, idx) => {
      const view = this.getBlockView(presentation, block, idx);
      if (state.visual && this.activeBlock === idx && this.blockEditor) {
        if (view.mermaid !== null) this.mermaidCardKey(view.mermaid, state.mermaidSeen);
        return this.renderActiveBlock(block, idx, state.t, state.fontFamily, state.fontSize);
      }
      const editable = state.visual && this.canEdit;
      return div().id("md-row-" + idx).w_full().min_w(0)
        .when(editable, (el) => el.px(8).py(4).rounded(6).cursor_pointer()
          .hover((st) => st.bg(fade(state.t.hover, 0.4)))
          .on_click((_e, cx) => { cx.stop_propagation(); this.activateBlock(idx, cx); }))
        .child(this.renderRichBlock(block, view.raw, String(idx), { ...state, topIndex: idx }, 0, 0, view));
    });
    if (state.footnotes.size) {
      rows.push(div().mt(10).pt(10).border_t_1().border_color(state.t.border).font_semibold().child("Footnotes"));
      for (const [id, body] of state.footnotes) {
        rows.push(h_flex().id(footnoteAnchor(id)).w_full().min_w(0).gap(8).items_start().px(8)
          .child(div().flex_none().font_medium().text_color(state.t.muted).child(id))
          .child(div().flex_1().min_w(0).child(this.markdownText(footnoteAnchor(id), body || " ", state))));
      }
    }
    return rows;
  }

  async readPage(path, machine, first, originalError) {
    const args = ["file", "read", path, "--offset", String(first), "--limit", String(PAGE_LINES)];
    if (machine) args.push("--on", machine);
    let result;
    try {
      result = await hc(args);
      if (result.code !== 0) throw new Error(result.stderr || "File read failed");
    } catch (error) {
      const message = String(error?.message ?? error);
      const fail = (text) => Object.assign(new Error(text), { viewerMessage: text });
      if (/not_text|not UTF-?8|binary|nul byte/i.test(message)) throw fail("Binary file · no text preview");
      if (/not_found|no file /i.test(message)) throw fail("This file is no longer available");
      if (/over 8 MB|too large|exceed/i.test(message)) throw fail("File is too large to preview");
      throw originalError ?? error;
    }
    const text = result.stdout;
    if (text.includes("\0")) throw Object.assign(new Error("binary"), { viewerMessage: "Binary file · no text preview" });
    const meta = /^\[hc\] lines ([\d,]+)[-–]([\d,]+) of ([\d,]+)\s*$/m.exec(result.stderr);
    if (meta) {
      const [start, last, total] = meta.slice(1).map(s => Number(s.replaceAll(",", "")));
      if (start !== first || last < start || last > total) throw Object.assign(new Error("page"), { viewerMessage: "File changed on disk · reload" });
      return { text, page: { first: start, last, total } };
    }
    if (first !== 1) throw Object.assign(new Error("page"), { viewerMessage: "File changed on disk · reload" });
    const total = text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
    return { text, page: { first: 1, last: total, total } };
  }

  // A notebook is one JSON document, so it needs every line: join the pages (about 48 MB at most).
  async readAllPages(path, machine, originalError) {
    let text = "", next = 1, total = 0;
    for (let call = 0; call < 6; call++) {
      const args = ["file", "read", path, "--offset", String(next)];
      if (machine) args.push("--on", machine);
      const result = await hc(args);
      if (result.code !== 0) return this.readPage(path, machine, 1, originalError);
      text += result.stdout;
      const meta = /^\[hc\] lines ([\d,]+)[-–]([\d,]+) of ([\d,]+)\s*$/m.exec(result.stderr);
      if (!meta) {
        total = text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
        return { text, page: { first: 1, last: total, total, whole: true } };
      }
      const [, last, all] = meta.slice(1).map(n => Number(n.replaceAll(",", "")));
      total = all;
      if (last >= all) return { text, page: { first: 1, last: all, total: all, whole: true } };
      next = last + 1;
    }
    return this.readPage(path, machine, 1, originalError);
  }

  changePage(first, cx) {
    if (!this.page || this.loading) return;
    const entry = this.loadedEntry, old = this.page;
    const seq = ++this.loadSeq;
    const path = joinPath(entry.root, entry.path, { windows: this.isWinEntry(entry) });
    this.loading = true;
    cx.notify();
    cx.spawn(async (acx) => {
      try {
        const { text, page } = await this.readPage(path, entry.on, first);
        if (!this.alive || seq !== this.loadSeq) return;
        if (first > old.first) this.pageHistory.push(old.first);
        else if (first < old.first) this.pageHistory.pop();
        this.releaseEditors();
        this.page = page;
        this.fileError = null;
        this.applyLoadedText(text, false, acx);
        if (this.viewMode === "edit") this.ensureSourceEditor();
      } catch (err) {
        if (this.alive && seq === this.loadSeq) this.fileError = err?.viewerMessage || "Cannot read this page";
      } finally {
        if (this.alive && seq === this.loadSeq) {
          this.loading = false;
          acx.notify();
        }
      }
    });
  }

  renderPageStrip(t) {
    const { first, last, total, whole } = this.page;
    return h_flex().h(28).flex_none().px(12).gap(4).border_b_1().border_color(t.border)
      .child(div().flex_1().truncate().font_family("monospace").text_size(11.5).text_color(t.dim)
        .child(whole ? numberLabel(total) + " lines · large file, read-only"
          : "Lines " + numberLabel(first) + "–" + numberLabel(last) + " of " + numberLabel(total)))
      .child(this.dataButton("prev-page", "chevron-left", "Previous page", t, !this.loading && first > 1,
        cx => this.changePage(this.pageHistory.at(-1) ?? Math.max(1, first - PAGE_LINES), cx)))
      .child(this.dataButton("next-page", "chevron-right", "Next page", t, !this.loading && last < total,
        cx => this.changePage(last + 1, cx)))
      .child(this.dataButton("reload-page", "discard", "Reload", t, !this.loading,
        cx => this.fileError || whole ? this.loadEntry(this.loadedEntry, cx, { bypassCache: true }) : this.changePage(first, cx)));
  }

  dataButton(id, icon, label, t, enabled, action) {
    return div().id(id).size(24).flex_none().rounded(5).flex().items_center().justify_center()
      .accessibility_label(label).tooltip(label).text_color(enabled ? t.muted : t.dim)
      .when(!enabled, el => el.opacity(0.45))
      .when(enabled, el => el.cursor_pointer().hover(st => st.bg(t.hover))
        .on_click((_e, cx) => action(cx)))
      .child(svg("mods/file-viewer/" + icon + ".svg").size(14));
  }

  showDataSource(cx) {
    this.viewMode = "edit";
    this.ensureSourceEditor();
    cx.notify();
  }

  showDataPreview(cx) {
    const kind = textKind(this.loadedEntry?.path);
    if (!kind || this.loading || this.fileError) return;
    if (this.data?.seq !== this.docSeq) this.prepareData(kind, cx, false, this.hasDataPreview);
    if (!this.hasDataPreview) return;
    this.sourceEditor?.blur();
    this.viewMode = "preview";
    this.focusHandle?.focus();
    cx.notify();
  }

  prepareData(kind, cx, resetMode, edited = false) {
    // Source can be clipped. Inspect the complete raw page until an editable buffer changes.
    const text = this.dirty ? this.workingText : (this.diskText ?? this.workingText);
    const previous = this.data;
    const data = this.data = { kind, seq: this.docSeq };
    this.hasDataPreview = true;
    if (kind === "json") {
      // The Preview control is decided when the file loads, so it never appears or leaves while typing.
      const pretty = prettyJson(text);
      if (edited) this.setDetail(pretty ?? "Invalid JSON · open Source to fix it", true);
      else {
        this.hasDataPreview = pretty !== null && pretty !== toLF(stripBom(text)).trimEnd();
        if (this.hasDataPreview) this.setDetail(pretty, true);
      }
    } else if (kind === "notebook") {
      data.markdown = notebookToMarkdown(text);
      if (data.markdown !== null) {
        this.parsedDoc = parseMarkdownBlocks(data.markdown);
        this.parsedDocDirty = false;
        this.markdownPresentation();
      }
    } else if (kind === "svg") {
      // Drawn from a copy in app data, written per display size (see `svgAsset`).
      this.hasDataPreview = /<svg\b/i.test(text);
      if (this.hasDataPreview) {
        const size = svgSize(text);
        Object.assign(data, { svgText: text, svgKey: sha1(text), assets: new Map(), pending: new Set(), natural: size });
        data.label = "SVG" + (size.width ? " · " + numberLabel(size.width) + " × " + numberLabel(size.height) : "") + " · " + sizeLabel(text.length);
      }
    } else if (kind === "table") {
      const name = textPath(this.loadedEntry.path);
      const delimiter = /\.(?:tsv|tab)$/i.test(name) ? "\t" : /\.psv$/i.test(name) ? "|" : null;
      // Later pages of a large file reuse the first page's header and delimiter.
      const page = this.page;
      const first = page?.first ?? 1;
      const head = first > 1 ? this.tableHead : null;
      // A quoted field can hold a line break, so a row can start on one page and end on the next.
      // The unfinished row is held back here and put before the next page's text.
      const more = Boolean(page) && !page.whole && page.last < page.total;
      const part = parseTablePage(text, { first, more, head, held: head ? this.tableCarry.get(first) : null, delimiter });
      if (part.next) this.tableCarry.set(page.last + 1, part.next);
      data.table = { header: part.header, rows: part.rows, delimiter: part.delimiter, truncated: part.truncated };
      data.rowOffset = part.before;
      if (first === 1 || !this.tableHead?.header) this.tableHead = part.head;
      data.columns = tableColumns(data.table.header, data.table.rows);
    } else {
      data.lines = splitJsonlLines(text, this.page?.first ?? 1);
      data.memo = new Map();
      data.invalid = 0;
      this.recordScroll ??= VirtualListScrollHandle.new();
      if (!this.recordFilter) {
        this.recordFilter = InputState.new({ placeholder: "Filter records" });
        this.recordFilter.on("change", (_e, ecx) => this.filterData(ecx));
      }
      // A disk refresh (a log that grows) keeps the selected line and the scroll position.
      const keep = previous?.kind === "jsonl" ? previous.lines[previous.indices?.[previous.selection]]?.line : undefined;
      this.filterData(cx, keep);
      this.countInvalid(data, cx);
    }
    if (!this.hasDataPreview) this.viewMode = "edit";
    else if (resetMode) this.viewMode = "preview";
  }

  countInvalid(data, cx) {
    const load = this.loadSeq;
    cx.spawn(async (acx) => {
      let next = 0, invalid = 0;
      while (next < data.lines.length) {
        await acx.sleep(1);
        if (!this.alive || this.loadSeq !== load || this.data !== data || this.docSeq !== data.seq) return;
        const start = Date.now();
        do {
          const row = data.lines[next++];
          if (!(data.memo.get(row.line) ?? parseRecord(row.raw)).ok) invalid++;
        } while (next < data.lines.length && Date.now() - start < 6);
        if (invalid !== data.invalid) { data.invalid = invalid; acx.notify(); }
      }
    });
  }

  filterData(cx, keepLine) {
    const data = this.data;
    if (data?.kind !== "jsonl") return;
    const line = keepLine ?? data.lines[data.indices?.[data.selection]]?.line;
    data.query = this.recordFilter.value();
    data.indices = filterRecords(data.lines, data.query);
    const retained = line === undefined ? -1 : data.indices.findIndex(i => data.lines[i].line === line);
    this.selectRecord(retained < 0 ? 0 : retained, keepLine !== undefined && retained >= 0 ? false : true);
    cx.notify();
  }

  setDetail(text, cap = false) {
    const note = "\n… (record truncated)";
    const value = cap && text.length > 400000 ? text.slice(0, 400000 - note.length) + note : text;
    if (!this.detailEditor) this.detailEditor = EditorState.new({ language: "json", readonly: true, soft_wrap: true,
      folding: true, line_numbers: false, value, syntax: this.editorSyntax() });
    else this.detailEditor.set_value(value);
  }

  selectRecord(index, scroll) {
    const data = this.data;
    data.selection = Math.max(0, Math.min(index, data.indices.length - 1));
    const row = data.lines[data.indices[data.selection]];
    this.recordCopied = false;
    if (!row) return;
    this.setDetail(prettyJson(row.raw) ?? row.raw, true);
    // Count UTF-8 bytes without depending on browser TextEncoder in QuickJS.
    let bytes = 0;
    for (const c of row.raw) {
      const n = c.codePointAt(0);
      bytes += n <= 0x7f ? 1 : n <= 0x7ff ? 2 : n <= 0xffff ? 3 : 4;
    }
    data.size = bytes < 1024 ? bytes + " B" : (bytes / 1024).toFixed(1) + " KB";
    if (scroll === "reveal") this.revealRecord(data.selection);
    else if (scroll) this.centerRecord();
  }

  centerRecord() {
    // The list is 0px tall until its first size report; a scroll request made then lands a row off.
    this.recordScrollPending = !this.splitHeight;
    if (this.recordScrollPending) return;
    const index = this.data?.selection ?? 0;
    this.recordScroll.scroll_to_item(index, index > 0 ? "center" : "top");
  }

  revealRecord(index) {
    // "top" is the list's nearest-edge reveal: it moves only when the row is outside the viewport.
    this.recordScroll.scroll_to_item(index, "top");
  }

  recordKey(e, cx) {
    const data = this.data;
    if (!this.listFocus?.is_focused() || !data.indices.length) return;
    const step = Math.max(1, Math.floor(this.recordScroll.viewport_size().height / 28));
    const moves = { up: -1, down: 1, pageup: -step, pagedown: step, home: -data.indices.length, end: data.indices.length };
    if (!(e.keystroke in moves)) return;
    cx.stop_propagation();
    this.selectRecord(data.selection + moves[e.keystroke], "reveal");
    cx.notify();
  }

  recordRow(data, index, t, gutter) {
    const { line, raw } = data.lines[data.indices[index]];
    let info = data.memo.get(line);
    if (!info) {
      const parsed = parseRecord(raw);
      info = parsed.ok ? { ok: true, ...summarizeRecord(parsed.value) }
        : { ok: false, label: "invalid", time: "", preview: raw.slice(0, 200) };
      data.memo.set(line, info);
    }
    return h_flex().id("record-" + line).h(28).px(12).gap(8).items_center().min_w(0)
      .when(index === data.selection, el => el.bg(t.selected))
      .when(index !== data.selection, el => el.hover(st => st.bg(t.hover)))
      .child(div().w(gutter).flex_none().text_right().font_family("monospace").text_color(t.dim).child(String(line)))
      .child(div().max_w(160).px(5).rounded(5).bg(t.raised).text_size(11.5).truncate()
        .text_color(info.ok ? t.muted : t.ansi1).child(info.label))
      .when(Boolean(info.time), el => el.child(div().flex_none().font_family("monospace").text_color(t.dim).child(info.time)))
      .child(div().flex_1().min_w(0).truncate().child(info.preview));
  }

  renderDataPreview(state) {
    const { t } = state, data = this.data;
    if (data.kind === "json") return Editor.new(this.detailEditor).flex_1().min_h(0);
    if (data.kind === "table") return this.renderTable(data, t);
    if (data.kind === "image" || data.kind === "pdf" || data.kind === "svg") return this.renderImage(data, t, state.cx);
    if (data.kind === "notebook") {
      if (data.markdown === null) return div().p(12).text_color(t.dim)
        .child(this.page ? "Notebook preview needs the complete file. Open Source to read this page." : "Invalid notebook · open Source to inspect the JSON");
      return v_flex().flex_1().min_h(0)
        .when(Boolean(data.label), (el) => el.child(this.infoStrip("doc-info", data.label, t)))
        .when(Boolean(data.empty), (el) => el.child(div().px(20).py(16).text_size(12.5).text_color(t.dim).child(data.empty)))
        .when(!data.empty, (el) => el.child(v_flex().id("viewer-notebook").flex_1().min_h(0).overflow_y_scrollbar().px(20).py(16).gap(10)
          .children(this.renderMarkdownRows(state))));
    }
    const total = numberLabel(data.lines.length);
    const count = data.query ? numberLabel(data.indices.length) + " of " + total : total + " records";
    const selected = data.lines[data.indices[data.selection]];
    const gutter = String(data.lines.at(-1)?.line ?? 1).length * 8;
    if (this.recordScrollPending && this.splitHeight > 0) this.centerRecord();
    return v_flex().flex_1().min_h(0).text_size(12)
      .child(h_flex().h(32).px(12).gap(6).flex_none().border_b_1().border_color(t.border)
        .child(svg("mods/file-viewer/search.svg").size(14).text_color(t.dim))
        .child(div().flex_1().min_w(0).on_key_down((e, cx) => {
          if (e.keystroke === "escape") {
            cx.stop_propagation();
            this.recordFilter.set_value("");
            this.filterData(cx);
          }
        }).child(Input.new(this.recordFilter)))
        .child(div().font_family("monospace").text_color(t.dim).child(count))
        .when(data.invalid > 0, el => el.child(div().font_family("monospace").text_color(t.ansi1).child(" · " + numberLabel(data.invalid) + " invalid"))))
      .when(!selected, el => el.child(div().p(12).text_color(t.dim)
        .child(data.query ? 'No records match "' + data.query + '"' : "No records")))
      .when(Boolean(selected), el => el.child(v_flex().flex_1().min_h(0)
        .on_size_change(({ height }, cx) => {
          if (this.splitHeight === height) return;
          this.splitHeight = height;
          cx.notify();
        })
        .child(v_flex().id("record-list-focus").relative().min_h(0).overflow_hidden().flex_none()
          .h(Math.max(0, this.splitHeight / (settings()?.zoom || 1) - 5) * this.listRatio)
          .track_focus(this.listFocus).on_key_down((e, cx) => this.recordKey(e, cx))
          .child(v_virtual_list("record-list", data.indices.length, 28,
            i => String(data.lines[data.indices[i]].line),
            range => data.indices.slice(range.start, range.end).map((_, i) => this.recordRow(data, range.start + i, t, gutter)))
            .size_full().track_scroll(this.recordScroll)
            .on_item_click((key, cx) => {
              if (this.data !== data) return;
              const i = data.indices.findIndex(index => String(data.lines[index].line) === key);
              if (i < 0) return;
              this.listFocus.focus();
              this.selectRecord(i, false);
              cx.notify();
            }))
          .child(Scrollbar.vertical("record-list").absolute().inset_0()))
        .child(div().id("record-splitter").h(5).flex_none().flex().items_center().cursor_row_resize()
          .tooltip("Drag to resize record list")
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            this.splitDrag = { y: e.position.y, ratio: this.listRatio };
          })
          .on_window_mouse_move((e, cx) => {
            if (!this.splitDrag || !this.splitHeight) return;
            this.listRatio = Math.max(0.15, Math.min(0.85,
              this.splitDrag.ratio + (e.position.y - this.splitDrag.y) / this.splitHeight));
            cx.notify();
          })
          .on_window_mouse_up("left", () => {
            if (!this.splitDrag) return;
            this.splitDrag = null;
            localStorage.setItem("recordListRatio", String(this.listRatio));
          }).child(div().h(1).w_full().bg(t.border)))
        .child(h_flex().h(28).flex_none().px(12).gap(4)
          .child(div().flex_1().font_family("monospace").text_color(t.dim)
            .child("Line " + numberLabel(selected.line) + " · " + data.size))
          .when(this.recordCopied, bar => bar.child(div().text_size(11.5).text_color(t.dim).child("Copied")))
          .child(this.dataButton("copy-record", this.recordCopied ? "check" : "copy",
            this.recordCopied ? "Copied" : "Copy record", t, true, cx => this.copyWithFeedback(selected.raw, "recordCopied", cx))))
        .child(Editor.new(this.detailEditor).flex_1().min_h(0))));
  }

  // One 28px line of file facts, with optional buttons on the right.
  infoStrip(id, label, t, buttons = []) {
    return h_flex().id(id).h(28).flex_none().px(12).gap(4).items_center().border_b_1().border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().font_family("monospace").text_size(11.5).text_color(t.dim).child(label))
      .children(buttons);
  }

  // The host draws an SVG at the size its own width and height give, so each display size gets its own file.
  svgAsset(data, box, cx) {
    const key = box.width + "x" + box.height;
    const ready = data.assets.get(key);
    if (ready) return (data.shown = ready);
    if (!data.pending.has(key) && !checking()) {
      data.pending.add(key);
      cx.spawn(async (acx) => {
        try {
          const rel = await writePreview(data.svgKey + "-" + key + ".svg", scaleSvgForDisplay(data.svgText, box.width, box.height));
          data.assets.set(key, rel);
        } catch {
          data.error = "Cannot draw this SVG";
        }
        if (this.alive && this.data === data) acx.notify();
      });
    }
    return data.shown ?? null;
  }

  renderImage(data, t, cx) {
    const pdf = data.kind === "pdf";
    // Whole multiples of 8 so a small resize does not write a new SVG file.
    const availW = Math.max(120, Math.floor(((this.viewerWidth ?? 520) - 34) / 8) * 8);
    const availH = Math.max(120, Math.floor(((this.viewerHeight ?? 480) - 112) / 8) * 8);
    if (data.kind === "svg" && !data.error) {
      const box = fitBox(data.natural.width ?? 300, data.natural.height ?? 150, availW, availH);
      Object.assign(data, { width: box.width, height: box.height, image: this.svgAsset(data, box, cx) });
    }
    let body;
    const note = (text, color = t.dim) => div().px(8).py(16).text_size(12.5).text_color(color).child(text);
    if (data.message) body = note(data.message);
    else if (data.error) body = note(data.error, t.ansi1);
    else if (!data.image) body = note(pdf ? "Drawing page " + numberLabel(data.page) + "…" : "Loading image…");
    else {
      // PDF pages are drawn at 144 dpi: two thirds of the pixel width is the page's size at 96 dpi.
      const box = pdf ? fitBox(data.width * 2 / 3, data.height * 2 / 3, availW, Infinity)
        : fitBox(data.width, data.height, availW, availH);
      body = image(data.image).w(box.width).h(box.height).flex_none();
    }
    const label = pdf
      ? "Page " + numberLabel(data.page) + " of " + numberLabel(data.info.pages) + (data.info.title ? " · " + data.info.title : "") + " · " + sizeLabel(data.size)
      : data.label ?? "";
    const buttons = pdf ? [
      this.dataButton("pdf-prev", "chevron-left", "Previous page (Left)", t, data.page > 1, (cx) => this.showPdfPage(data.page - 1, cx)),
      this.dataButton("pdf-next", "chevron-right", "Next page (Right)", t, data.page < data.info.pages, (cx) => this.showPdfPage(data.page + 1, cx)),
    ] : [];
    return v_flex().flex_1().min_h(0)
      .child(this.infoStrip("image-info", label, t, buttons))
      .child(v_flex().id(pdf ? "viewer-pdf-" + data.page : "viewer-image").flex_1().min_h(0).overflow_y_scrollbar().p(16).items_center()
        .when(!pdf, (el) => el.justify_center())
        .child(body));
  }

  renderTable(data, t) {
    const { header, rows, truncated } = data.table;
    const offset = data.rowOffset ?? 0;
    const gutter = Math.max(28, String(offset + rows.length).length * 8 + 16);
    const width = data.columns.reduce((w, col) => w + col.width, gutter);
    // Grid lines sit inside each box, so row height, column widths and the gutter do not change.
    // Cells stretch to the row height so the column lines join from row to row.
    const row = (fields, index) => h_flex().w(width).h(28).flex_none().items_stretch().font_family("monospace").text_size(12)
      .line_height("27px").border_b_1().border_color(t.border).when(index < 0, el => el.bg(t.raised))
      .child(div().w(gutter).pr(8).flex_none().border_r_1().border_color(t.border).text_right().text_color(t.dim).child(index < 0 ? "" : String(offset + index + 1)))
      .children(data.columns.map((col, i) => div().w(col.width).px(8).flex_none().border_r_1().border_color(t.border).truncate()
        .when(col.numeric, cell => cell.text_right()).tooltip(fields[i] ?? "").child((fields[i] ?? "").replace(/\r?\n/g, " "))));
    const pager = data.pager ? [
      this.dataButton("rows-prev", "chevron-left", "Previous rows", t, data.pager.prev, (cx) => this.turnTable(data, { step: -1 }, cx)),
      this.dataButton("rows-next", "chevron-right", "Next rows", t, data.pager.next, (cx) => this.turnTable(data, { step: 1 }, cx)),
    ] : [];
    const tabs = data.tabs?.length > 1 ? h_flex().id("sheet-tabs").h(32).flex_none().px(8).gap(2).items_center()
      .overflow_x_scroll().border_b_1().border_color(t.border)
      .children(data.tabs.map((name, i) => div().id("sheet-tab-" + i).h(24).px(10).flex_none().flex().items_center().rounded(5)
        .text_size(12).whitespace_nowrap().cursor_pointer().accessibility_label("Sheet " + name)
        .when(i === data.tab, (el) => el.bg(t.selected).text_color(t.foreground))
        .when(i !== data.tab, (el) => el.text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => this.turnTable(data, { sheet: i }, cx))
        .child(name))) : null;
    const label = data.label ?? numberLabel(rows.length) + " rows · " + data.columns.length + " columns" + (truncated ? " · first 5,000 shown" : "");
    // A new Parquet page or sheet gets a new list, so it opens at its first row.
    const listId = "table-rows" + (data.pager ? "-" + data.pager.start : "") + (data.tabs ? "-s" + data.tab : "");
    return v_flex().flex_1().min_h(0)
      .when(Boolean(tabs), (el) => el.child(tabs))
      .child(this.infoStrip("table-info", label, t, pager))
      .when(Boolean(data.empty), (el) => el.child(div().px(20).py(16).text_size(12.5).text_color(t.dim).child(data.empty)))
      .when(!data.empty, (el) => el.child(v_flex().id("table-horizontal").flex_1().min_h(0).min_w(0).overflow_x_scrollbar()
        .child(v_flex().w(width).h_full().min_h(0).flex_none()
          .child(row(header, -1))
          .child(v_flex().relative().flex_1().min_h(0)
            .child(v_virtual_list(listId, rows.length, 28, i => String(i),
              range => rows.slice(range.start, range.end).map((fields, i) => row(fields, range.start + i))).size_full())
            .child(Scrollbar.vertical(listId).absolute().inset_0())))));
  }

  render(cx) {
    this.syncSpaceVisibility(cx);
    const bus = getBus();
    this.syncOpenLinkRequest(bus);
    const space = spaces().find((s) => s.active);
    const requested = space ? bus.bySpace[space.id] ?? null : null;
    const requestedKey = this.canonicalKey(requested);
    if (!checking() && (space?.id ?? null) !== this.activeSpaceId) this.switchSpace(space?.id ?? null, requestedKey, cx);
    if (!checking()) {
      if (requestedKey !== this.loadedKey) {
        if (this.dirty && this.loadedEntry) {
          this.pendingSwitch = requested;
        } else {
          this.loadEntry(requested, cx);
        }
      } else {
        if (this.pendingSwitch) this.pendingSwitch = null;
        if (requestedKey !== null) {
          // Same physical file reached through a different root/path split: no discard prompt.
          const le = this.loadedEntry;
          // Opening the current file again keeps its Back trail.
          if (le?.back && !requested.back) requested.back = le.back;
          if (!this.dirty && le && (le.root !== requested.root || le.path !== requested.path)) {
            this.loadedEntry = { ...requested };
            this.publishLoaded(cx);
          }
          if (requested.seq && requested.seq !== this.loadedSeqStamp) {
            // Clicking the open file again re-verifies it against disk and applies any new #heading anchor.
            this.loadedSeqStamp = requested.seq;
            if (requested.anchor) this.openAnchor(requested.anchor, cx);
            if (!this.dirty) {
              if (this.note && this.note !== "Saved") this.loadEntry(requested, cx, { bypassCache: true });
              else this.refreshCleanBufferFromDisk(cx);
            }
          }
        }
      }
    }

    const t = theme();
    const bare = props()?.bare === true;
    const activeEntry = this.loadedEntry;
    const filePath = activeEntry?.path ?? "";
    const parts = filePath.split("/").filter(Boolean);
    const fileName = parts.length ? parts[parts.length - 1] : "Viewer";
    const dirHint = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const isMarkdown = MD_RE.test(filePath);
    const blob = Boolean(blobKind(filePath));
    const dataPreview = this.hasDataPreview && this.viewMode === "preview";
    const s = settings();
    const fontFamily = s?.font_family || s?.font;
    const fontSize = s?.font_size || 14;

    const modeIcon = (id, icon, active, tip, onClick) =>
      div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
        .accessibility_label(tip)
        .tooltip(tip)
        .when(active, (el) => el.bg(t.selected).text_color(t.foreground))
        .when(!active, (el) => el.text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
        .on_click(onClick)
        .child(svg(`mods/file-viewer/${icon}.svg`).size(13.5).flex_none());

    const warnBanner = (this.confirmClose || this.pendingSwitch) && this.dirty;
    const savedFlash = !this.dirty && this.note === "Saved";
    const errorNote = this.note && this.note !== "Saved" ? this.note : null;
    const extBanner = Boolean(this.externalChange && !this.externalChange.dismissed) || Boolean(errorNote);
    const extMessage = this.externalChange && !this.externalChange.dismissed
      ? (this.externalChange.kind === "deleted"
        ? `${fileName} was deleted on disk`
        : `${fileName} changed on disk`)
      : errorNote;

    const fullPath = activeEntry ? joinPath(activeEntry.root, filePath, { windows: this.isWinEntry(activeEntry) }) : "";
    const fileLabel = h_flex().min_w(0).gap(6).items_center()
      .child(svg("mods/file-viewer/file.svg").size(14).flex_none().text_color(t.muted))
      .when(this.dirty, (el) => el.child(div().size(6).flex_none().rounded(3).bg(t.accent)))
      .child(div().font_medium().truncate().max_w(220).child(fileName))
      .when(this.pathCopied, (el) => el.child(div().w(8).flex_none()).child(div().flex_none().pr(4).whitespace_nowrap().text_size(11.5).text_color(t.dim).child("Copied path")));
    if (filePath) fileLabel.id("viewer-copy-file").h(24).px(6).rounded(5).cursor_pointer()
      .hover((st) => st.bg(t.hover)).tooltip("Click to copy path — " + fullPath)
      .accessibility_label("Copy path of " + fileName)
      .on_click((_e, cx) => this.copyCurrentPath(fullPath, cx));

    const backTo = this.backTarget();
    return v_flex().id("file-viewer").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(Boolean(this.focusHandle), (el) => el.track_focus(this.focusHandle))
      .on_size_change(({ width, height }, cx) => {
        if (width === this.viewerWidth && height === this.viewerHeight) return;
        this.viewerWidth = width;
        this.viewerHeight = height;
        cx.notify();
      })
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .when(Boolean(backTo), (el) => el.on_mouse_down("back", (_e, cx) => { cx.stop_propagation(); this.goBack(cx); }))
      .on_key_down((e, cx) => {
        if (e.keystroke === "ctrl-s" || e.keystroke === "cmd-s") {
          cx.stop_propagation();
          this.save(cx);
        } else if (this.data?.kind === "pdf" && dataPreview && (e.keystroke === "left" || e.keystroke === "right")) {
          cx.stop_propagation();
          this.showPdfPage(this.data.page + (e.keystroke === "left" ? -1 : 1), cx);
        }
      })
      .child(
        h_flex().h(bare ? 32 : 40).flex_none().px(12).gap(6).items_center()
          .when(bare, (el) => el.text_size(12.5))
          .when(Boolean(backTo), (el) => el.child(
            this.dataButton("viewer-back", "fmt-arrow-left", "Back to " + backTo.path.split("/").pop(), t, true, (cx) => this.goBack(cx))))
          .child(fileLabel)
          .when(Boolean(dirHint), (el) => el.child(
            h_flex().flex_1().min_w(0).items_center()
              .child(
                div().id("viewer-copy-path").min_w(0).truncate().h(22).px(6).rounded(5).flex().items_center().cursor_pointer()
                  .text_size(11.5)
                  .accessibility_label("Copy file path")
                  .tooltip("Click to copy path — " + fullPath)
                  .when(this.pathCopied, (d) => d.bg(t.selected).text_color(t.foreground))
                  .when(!this.pathCopied, (d) => d.text_color(t.dim).hover((st) => st.bg(t.hover).text_color(t.foreground)))
                  .on_click((_e, cx) => this.copyCurrentPath(fullPath, cx))
                  .child(dirHint)
              )
          ))
          .when(!dirHint, (el) => el.child(div().flex_1()))
          .when(Boolean(filePath) && !blob && (isMarkdown || this.hasDataPreview), (el) =>
            el.child(
              h_flex().gap(2).p(2).rounded(7).bg(t.raised).flex_none()
                .child(modeIcon("viewer-mode-preview", "mode-preview", this.viewMode === "preview", "Preview (Read)", (_e, cx) => {
                  if (!isMarkdown) return this.showDataPreview(cx);
                  this.ensureParsedDoc();
                  this.commitActiveBlock(cx);
                  this.sourceEditor?.blur();
                  this.viewMode = "preview";
                  this.focusHandle?.focus();
                  cx.notify();
                }))
                .when(isMarkdown && this.canEdit, (seg) =>
                  seg.child(modeIcon("viewer-edit-visual", "mode-visual", this.viewMode === "edit" && this.editStyle === "visual", "Visual Edit (Live Preview)", (_e, cx) => {
                    this.enterEditMode("visual", cx);
                  }))
                )
                .child(modeIcon("viewer-edit-source", "mode-source", this.viewMode === "edit" && (!isMarkdown || this.editStyle === "source" || !this.canEdit), !isMarkdown ? "Source" : this.canEdit ? "Source Edit (Raw Markdown)" : "View Markdown Source", (_e, cx) => {
                  if (!isMarkdown) return this.showDataSource(cx);
                  this.enterEditMode("source", cx);
                }))
            )
          )
          .when(Boolean(filePath) && isMarkdown, (el) =>
            el.child(
              div().id("viewer-outline-toggle").size(24).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
                .accessibility_label("Toggle outline")
                .tooltip(this.outlineOpen ? "Hide outline" : "Show outline")
                .when(this.outlineOpen, (b) => b.bg(t.selected).text_color(t.foreground))
                .when(!this.outlineOpen, (b) => b.text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
                .on_click((_e, cx) => this.toggleOutline(cx))
                .child(svg("mods/file-viewer/outline.svg").size(14).flex_none())
            )
          )
          .when(Boolean(filePath) && !isMarkdown && !blob && (this.hasDataPreview || Boolean(this.sourceEditor)), (el) =>
            el.child(
              div().id("viewer-wrap").size(24).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
                .accessibility_label("Toggle word wrap")
                .when(dataPreview, (b) => b.opacity(0.4))
                .tooltip(this.softWrap ? "Word wrap: On" : "Word wrap: Off")
                .when(this.softWrap, (b) => b.bg(t.selected).text_color(t.foreground))
                .when(!this.softWrap, (b) => b.text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)))
                .on_click((_e, cx) => {
                  if (dataPreview) return;
                  this.softWrap = !this.softWrap;
                  this.sourceEditor?.set_soft_wrap(this.softWrap);
                  cx.notify();
                })
                .child(svg("mods/file-viewer/wrap-text.svg").size(14).flex_none())
            )
          )
          .when(Boolean(filePath) && this.canEdit, (el) =>
            el.child(
              div().id("viewer-save").size(24).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
                .accessibility_label("Save file")
                .tooltip(this.dirty ? "Save changes (Ctrl+S)" : savedFlash ? "Saved" : "Save (Ctrl+S)")
                .when(this.dirty, (b) => b.bg(t.accent).text_color(t.accent_foreground))
                .when(!this.dirty && savedFlash, (b) => b.text_color(t.ansi2).hover((st) => st.bg(t.hover)))
                .when(!this.dirty && !savedFlash, (b) => b.text_color(t.dim).hover((st) => st.bg(t.hover).text_color(t.muted)))
                .on_click((_e, cx) => this.save(cx))
                .child(svg(`mods/file-viewer/${savedFlash ? "check" : "save"}.svg`).size(14).flex_none())
            )
          )
          .child(
            div().id("viewer-close").size(24).flex_none().rounded(5).flex().items_center().justify_center().cursor_pointer()
              .accessibility_label("Close viewer")
              .tooltip("Close viewer")
              .text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                const sid = this.syncToActiveSpace(cx);
                this.closeViewer(false, cx, sid);
              })
              .child(svg("mods/file-viewer/close.svg").size(14).flex_none())
          )
      )
      .child(div().h(1).w_full().flex_none().bg(t.border))
      .when(Boolean(this.page), (el) => el.child(this.renderPageStrip(t)))
      .when(extBanner, (el) =>
        el.child(
          h_flex().h(34).flex_none().px(12).gap(6).items_center().bg(t.raised).text_size(12)
            .child(div().flex_1().min_w(0).truncate().text_color(t.ansi1).child(extMessage || "File changed on disk"))
            .when(Boolean(this.externalChange && this.canEdit && this.dirty), (b) =>
              b.child(
                div().id("viewer-conflict-overwrite").size(24).flex_none().rounded(5).flex().items_center().justify_center().bg(t.accent).text_color(t.accent_foreground).cursor_pointer()
                  .accessibility_label(this.externalChange?.kind === "deleted" ? "Recreate file with my changes" : "Overwrite disk file with my changes")
                  .tooltip(this.externalChange?.kind === "deleted" ? "Recreate file with my changes" : "Overwrite disk file with mine")
                  .on_click((_e, cx) => this.save(cx, null, { expectedOverride: this.externalChange?.diskText ?? null }))
                  .child(svg("mods/file-viewer/save.svg").size(13.5).flex_none())
              )
            )
            .when(Boolean(this.loadedEntry) && this.externalChange?.kind !== "deleted", (b) =>
              b.child(
                div().id("viewer-reload-disk").size(24).flex_none().rounded(5).flex().items_center().justify_center().bg(t.hover).text_color(t.ansi1).cursor_pointer()
                  .accessibility_label("Reload from disk")
                  .tooltip(this.dirty ? "Reload from disk (discards unsaved changes)" : "Reload from disk")
                  .on_click((_e, cx) => this.loadEntry(this.loadedEntry, cx, { bypassCache: true }))
                  .child(svg("mods/file-viewer/discard.svg").size(13.5).flex_none())
              )
            )
            .child(
              div().id("viewer-conflict-dismiss").size(24).flex_none().rounded(5).flex().items_center().justify_center().text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                .accessibility_label("Dismiss notice")
                .tooltip("Dismiss")
                .on_click((_e, cx) => {
                  if (this.externalChange) this.externalChange.dismissed = true;
                  if (this.note && this.note !== "Saved") this.note = null;
                  cx.notify();
                })
                .child(svg("mods/file-viewer/close.svg").size(13.5).flex_none())
            )
        ).child(div().h(1).w_full().flex_none().bg(t.border))
      )
      .when(Boolean(warnBanner), (el) =>
        el.child(
          h_flex().h(34).flex_none().px(12).gap(6).items_center().bg(t.raised).text_size(12)
            .child(div().flex_1().truncate().text_color(t.blocked).child(`Unsaved changes in ${fileName}`))
            .child(
              div().id("viewer-warn-save").size(24).flex_none().rounded(5).flex().items_center().justify_center().bg(t.accent).text_color(t.accent_foreground).cursor_pointer()
                .accessibility_label(this.confirmClose ? "Save and close" : "Save and open")
                .tooltip(this.confirmClose ? "Save & Close" : "Save & Open")
                .on_click((_e, cx) => {
                  if (this.confirmClose) this.save(cx, (cx, sid, _live, key) => this.closeViewer(true, cx, sid, key));
                  else if (this.pendingSwitch) {
                    // Read the target at completion: it may have moved from B to C while saving.
                    this.save(cx, (cx, sid, live) => {
                      const latestTarget = sid ? getBus().bySpace[sid] ?? this.pendingSwitch : this.pendingSwitch;
                      if (latestTarget?.linkId && sid) this.markSpaceLinkConsumed(sid, latestTarget.linkId);
                      if (!live || (activeSpace()?.id ?? null) !== (sid ?? null)) {
                        this.pendingSwitch = null;
                        if (sid) this.spaceBuffers.delete(sid);
                        return;
                      }
                      if (!latestTarget) return;
                      this.pendingSwitch = null;
                      this.loadEntry(latestTarget, cx);
                    });
                  }
                })
                .child(svg("mods/file-viewer/save.svg").size(13.5).flex_none())
            )
            .child(
              div().id("viewer-warn-discard").size(24).flex_none().rounded(5).flex().items_center().justify_center().bg(t.hover).text_color(t.ansi1).cursor_pointer()
                .accessibility_label("Discard unsaved changes")
                .tooltip("Discard changes")
                .on_click((_e, cx) => {
                  if (this.confirmClose) this.closeViewer(true, cx);
                  else {
                    const target = this.pendingSwitch;
                    this.dirty = false;
                    this.pendingSwitch = null;
                    this.loadEntry(target, cx);
                  }
                })
                .child(svg("mods/file-viewer/discard.svg").size(13.5).flex_none())
            )
            .child(
              div().id("viewer-warn-stay").size(24).flex_none().rounded(5).flex().items_center().justify_center().text_color(t.muted).hover((st) => st.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                .accessibility_label("Cancel and stay on current file")
                .tooltip("Stay here")
                .on_click((_e, cx) => {
                  this.confirmClose = false;
                  if (this.pendingSwitch && this.loadedSpaceId && this.loadedEntry) {
                    const dismissedSeq = Number(this.pendingSwitch.seq) || 0;
                    if (this.pendingSwitch.linkId || dismissedSeq) {
                      this.markSpaceLinkConsumed(this.loadedSpaceId, this.pendingSwitch);
                    }
                    bus.bySpace[this.loadedSpaceId] = { ...this.loadedEntry, seq: Math.max(nextBusSeq(bus), dismissedSeq + 1) };
                    this.persistBySpace();
                    this.pendingSwitch = null;
                    bus.wakeFiles?.();
                  }
                  cx.notify();
                })
                .child(svg("mods/file-viewer/close.svg").size(13.5).flex_none())
            )
        ).child(div().h(1).w_full().flex_none().bg(t.border))
      )
      .when(!filePath, (el) =>
        el.child(v_flex().flex_1().items_center().justify_center().p(16).text_size(12.5).text_color(t.dim).child("Select a file in Files to view it here"))
      )
      .when(Boolean(filePath) && (this.loading || Boolean(this.fileError)), (el) =>
        el.child(div().px(20).py(16).text_size(12.5).text_color(t.dim).child(this.fileError || "Loading file…"))
      )
      .when(Boolean(filePath) && !this.loading && !this.fileError && isMarkdown, (el) => {
        let mainPane = null;
        if (this.viewMode === "preview") {
          mainPane = v_flex().id("viewer-md-scroll").flex_1().min_w(0).min_h(0).overflow_y_scrollbar().pl(22).pr(18).py(16).gap(10)
            .when(Boolean(this.previewScroll), (sc) => sc.track_scroll(this.previewScroll))
            .on_click(() => this.focusHandle?.focus())
            // One direct child per Markdown block so `#heading` links can scroll to a block index.
            .children(this.renderMarkdownRows({ t, fontFamily, fontSize, cx, visual: false }));
        } else if (this.viewMode === "edit" && this.editStyle === "visual") {
          mainPane = v_flex().id("viewer-visual-wrap").flex_1().min_w(0).min_h(0)
            .when(this.canEdit, (bar) => bar.child(this.renderToolbar(t)).child(div().h(1).w_full().flex_none().bg(t.border)))
            .child(
              v_flex().id("viewer-visual-scroll").flex_1().min_h(0).overflow_y_scrollbar().pl(this.canEdit ? 14 : 22).pr(this.canEdit ? 10 : 18).py(16).gap(4)
                .when(Boolean(this.visualScroll), (sc) => sc.track_scroll(this.visualScroll))
                .on_click((_e, cx) => {
                  if (this.activeBlock !== null) {
                    this.commitActiveBlock(cx);
                    this.focusHandle?.focus();
                    cx.notify();
                  } else {
                    this.focusHandle?.focus();
                  }
                })
                .children(this.renderMarkdownRows({ t, fontFamily, fontSize, cx, visual: true }))
                .when(this.canEdit, (area) =>
                  area.child(
                    h_flex().id("viewer-visual-append").w_full().h(34).px(8).mt(4).gap(6).rounded(6).items_center().text_size(12).text_color(t.dim).cursor_pointer()
                      .hover((st) => st.bg(fade(t.hover, 0.33)).text_color(t.muted))
                      .accessibility_label("Add new block")
                      .on_click((_e, cx) => { cx.stop_propagation(); this.appendAndEditBlock("", cx); })
                      .child(svg("mods/file-viewer/plus.svg").size(13).flex_none())
                      .child("Add block")
                  )
                )
            );
        } else if (this.sourceEditor) {
          mainPane = v_flex().id("viewer-source-wrap").flex_1().min_w(0).min_h(0)
            .when(this.canEdit, (bar) => bar.child(this.renderToolbar(t)).child(div().h(1).w_full().flex_none().bg(t.border)))
            .child(
              fontFamily
                ? Editor.new(this.sourceEditor).font_family(String(fontFamily)).text_size(Number(fontSize)).flex_1().min_h(0)
                : Editor.new(this.sourceEditor).text_size(Number(fontSize)).flex_1().min_h(0)
            );
        }
        const resizeHandle = div().id("outline-resize-handle").w(5).h_full().flex_none().flex().justify_center().cursor_col_resize()
          .tooltip("Drag to resize outline (double-click to reset)")
          .on_mouse_down("left", (e, cx) => {
            cx.stop_propagation();
            if (e.click_count >= 2) {
              this.outlineWidth = 232;
              this.outlineDrag = null;
              try { localStorage.setItem("outlineWidth", "232"); } catch {}
              cx.notify();
              return;
            }
            this.outlineDrag = { startX: e.position.x, startWidth: this.clampOutlineWidth(this.outlineWidth) };
            cx.notify();
          })
          .on_window_mouse_move((e, cx) => {
            if (!this.outlineDrag) return;
            const next = this.clampOutlineWidth(this.outlineDrag.startWidth + (this.outlineDrag.startX - e.position.x));
            if (next !== this.outlineWidth) {
              this.outlineWidth = next;
              cx.notify();
            }
          })
          .on_window_mouse_up("left", (_e, cx) => {
            if (!this.outlineDrag) return;
            this.outlineDrag = null;
            try { localStorage.setItem("outlineWidth", String(this.outlineWidth)); } catch {}
            cx.notify();
          })
          .child(
            div().w(this.outlineDrag ? 2 : 1).h_full()
              .bg(this.outlineDrag ? t.accent : t.border)
              .hover((s) => s.bg(t.accent))
          );
        // h_flex() centers its children on the cross axis; without items_stretch() the main pane
        // shrinks to its content height and floats mid-viewer (toolbar + one-line editor).
        return el.child(
          h_flex().id("viewer-body-row").flex_1().min_w(0).min_h(0).items_stretch().overflow_hidden()
            .when(Boolean(mainPane), (row) => row.child(mainPane))
            .when(this.outlineOpen, (row) => row.child(resizeHandle).child(this.renderOutlinePane(t, cx)))
        );
      })
      .when(Boolean(filePath) && !this.loading && !this.fileError && dataPreview && Boolean(this.data), (el) =>
        el.child(this.renderDataPreview({ t, fontFamily, fontSize, cx, visual: false }))
      )
      .when(Boolean(filePath) && !this.loading && !this.fileError && !isMarkdown && !dataPreview && Boolean(this.sourceEditor), (el) =>
        el.child(
          v_flex().id("viewer-source-wrap").flex_1().min_h(0)
            .child(
              fontFamily
                ? Editor.new(this.sourceEditor).font_family(String(fontFamily)).text_size(Number(fontSize)).flex_1().min_h(0)
                : Editor.new(this.sourceEditor).text_size(Number(fontSize)).flex_1().min_h(0)
            )
        )
      );
  }
}
