// Readers for binary formats: zip, tar, xlsx, docx, pptx, image headers and ICO icons.
// Pure functions over bytes; the caller supplies `inflateRaw` (raw DEFLATE: Uint8Array -> Uint8Array).

const binaryKinds = new Map([
  ["png", "image"], ["jpg", "image"], ["jpeg", "image"], ["gif", "image"], ["webp", "image"], ["bmp", "image"],
  ["ico", "image"], ["tif", "image"], ["tiff", "image"], ["avif", "image"],
  ["pdf", "pdf"], ["xlsx", "sheet"], ["xlsm", "sheet"], ["docx", "document"], ["pptx", "slides"],
  ["parquet", "parquet"], ["zip", "archive"], ["jar", "archive"], ["whl", "archive"], ["tar", "archive"], ["tgz", "archive"],
]);

// `.gz` of a text file is shown as that text file. `.tar.gz` is an archive.
export function gzInnerPath(path) {
  const m = /^(.*\.[a-z0-9]+)\.gz$/i.exec(path ?? "");
  return m && !/\.tar$/i.test(m[1]) ? m[1] : null;
}

export function binaryKind(path) {
  if (/\.tar\.gz$/i.test(path ?? "")) return "archive";
  if (gzInnerPath(path)) return "gzip";
  const ext = /\.([a-z0-9]+)$/i.exec(path ?? "");
  return ext ? binaryKinds.get(ext[1].toLowerCase()) ?? null : null;
}

export function sizeLabel(bytes) {
  if (!Number.isFinite(bytes)) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

// ---- Bytes and text ----

export function latin1(u8, start = 0, end = u8.length) {
  let out = "";
  for (let i = start; i < end; i += 8192) out += String.fromCharCode.apply(null, u8.subarray(i, Math.min(end, i + 8192)));
  return out;
}

const UTF8_SEQ = /[\xC2-\xDF][\x80-\xBF]|[\xE0-\xEF][\x80-\xBF]{2}|[\xF0-\xF4][\x80-\xBF]{3}|[\x80-\xFF]/g;

// The host has no TextDecoder. One native pass makes a byte string; a second fixes the non-ASCII runs.
export function decodeUtf8(u8, start = 0, end = u8.length) {
  if (end - start >= 3 && u8[start] === 0xef && u8[start + 1] === 0xbb && u8[start + 2] === 0xbf) start += 3;
  return latin1(u8, start, end).replace(UTF8_SEQ, (seq) => {
    const a = seq.charCodeAt(0);
    if (seq.length === 1) return "\ufffd";
    if (seq.length === 2) return String.fromCharCode(((a & 0x1f) << 6) | (seq.charCodeAt(1) & 0x3f));
    if (seq.length === 3) {
      const code = ((a & 0x0f) << 12) | ((seq.charCodeAt(1) & 0x3f) << 6) | (seq.charCodeAt(2) & 0x3f);
      return code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCharCode(code);
    }
    const code = ((a & 0x07) << 18) | ((seq.charCodeAt(1) & 0x3f) << 12) | ((seq.charCodeAt(2) & 0x3f) << 6) | (seq.charCodeAt(3) & 0x3f);
    return code < 0x10000 || code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
  });
}

function decodeUtf16(u8, start, end, little) {
  let out = "";
  const codes = [];
  for (let i = start; i + 1 < end; i += 2) {
    codes.push(little ? u8[i] | (u8[i + 1] << 8) : (u8[i] << 8) | u8[i + 1]);
    if (codes.length === 4096) { out += String.fromCharCode.apply(null, codes); codes.length = 0; }
  }
  return out + String.fromCharCode.apply(null, codes);
}

// XML and text files: UTF-8 unless a UTF-16 byte order mark says otherwise.
export function decodeText(u8, start = 0, end = u8.length) {
  if (end - start >= 2 && u8[start] === 0xff && u8[start + 1] === 0xfe) return decodeUtf16(u8, start + 2, end, true);
  if (end - start >= 2 && u8[start] === 0xfe && u8[start + 1] === 0xff) return decodeUtf16(u8, start + 2, end, false);
  return decodeUtf8(u8, start, end);
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 0x100000000;
const be16 = (b, o) => (b[o] << 8) | b[o + 1];
const be32 = (b, o) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);

// ---- Zip ----

const fail = (message) => Object.assign(new Error(message), { viewerMessage: message });

function dosTime(date, time) {
  if (!date) return "";
  const p = (n) => String(n).padStart(2, "0");
  return (1980 + (date >> 9)) + "-" + p((date >> 5) & 15) + "-" + p(date & 31) + " " + p(time >> 11) + ":" + p((time >> 5) & 63);
}

// Reads the central directory. Entry data is read later with `zipBytes`.
// `cap` limits how many entries are read (a listing of a huge archive shows the first ones).
export function readZip(u8, cap = Infinity) {
  let eocd = -1;
  for (let i = u8.length - 22, stop = Math.max(0, u8.length - 65557); i >= stop; i--) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x4b && u8[i + 2] === 5 && u8[i + 3] === 6) { eocd = i; break; }
  }
  if (eocd < 0) throw fail("Not a zip file, or the file is damaged");
  let count = u16(u8, eocd + 10), dirSize = u32(u8, eocd + 12), dirStart = u32(u8, eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirStart === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || u32(u8, loc) !== 0x07064b50) throw fail("Not a zip file, or the file is damaged");
    const z = u64(u8, loc + 8);
    if (z + 56 > u8.length || u32(u8, z) !== 0x06064b50) throw fail("Not a zip file, or the file is damaged");
    count = u64(u8, z + 32); dirSize = u64(u8, z + 40); dirStart = u64(u8, z + 48);
  }
  if (dirStart + dirSize > u8.length) throw fail("Not a zip file, or the file is damaged");
  const entries = [];
  let p = dirStart;
  for (let i = 0; i < count && i < cap && p + 46 <= u8.length; i++) {
    if (u32(u8, p) !== 0x02014b50) break;
    const flags = u16(u8, p + 8), nameLen = u16(u8, p + 28), extraLen = u16(u8, p + 30), commentLen = u16(u8, p + 32);
    let packed = u32(u8, p + 20), size = u32(u8, p + 24), offset = u32(u8, p + 42);
    const nameBytes = u8.subarray(p + 46, p + 46 + nameLen);
    const name = flags & 0x800 ? decodeUtf8(nameBytes) : /[\x80-\xff]/.test(latin1(nameBytes)) ? decodeUtf8(nameBytes) : latin1(nameBytes);
    for (let x = p + 46 + nameLen, end = x + extraLen; x + 4 <= end;) {
      const id = u16(u8, x), len = u16(u8, x + 2);
      if (id === 1) {
        let q = x + 4;
        if (size === 0xffffffff) { size = u64(u8, q); q += 8; }
        if (packed === 0xffffffff) { packed = u64(u8, q); q += 8; }
        if (offset === 0xffffffff) offset = u64(u8, q);
      }
      x += 4 + len;
    }
    entries.push({
      name: name.replace(/\\/g, "/"), dir: /[\\/]$/.test(name), method: u16(u8, p + 10), encrypted: Boolean(flags & 1),
      size, packed, offset, modified: dosTime(u16(u8, p + 14), u16(u8, p + 12)),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, total: count, byName: new Map(entries.map(e => [e.name, e])) };
}

export function zipBytes(u8, entry, inflateRaw, limit = 64 * 1024 * 1024) {
  if (entry.encrypted) throw fail("This file is password-protected");
  if (entry.size > limit) throw fail("This part of the file is too large to preview (" + sizeLabel(entry.size) + ")");
  const p = entry.offset;
  if (p + 30 > u8.length || u32(u8, p) !== 0x04034b50) throw fail("The file is damaged");
  const start = p + 30 + u16(u8, p + 26) + u16(u8, p + 28);
  const body = u8.subarray(start, start + entry.packed);
  if (entry.method === 0) return body;
  if (entry.method !== 8) throw fail("This zip compression method is not supported");
  return inflateRaw(body);
}

function zipText(u8, zip, name, inflateRaw, limit) {
  const entry = zip.byName.get(name);
  return entry ? decodeText(zipBytes(u8, entry, inflateRaw, limit)) : null;
}

// ---- Tar ----

export function readTar(u8, cap = 20000) {
  const entries = [];
  const field = (o, n) => { let e = o; while (e < o + n && u8[e]) e++; return decodeUtf8(u8, o, e); };
  let longName = null, total = 0;
  for (let p = 0; p + 512 <= u8.length;) {
    if (!u8[p]) break;
    const size = parseInt(latin1(u8, p + 124, p + 136).replace(/[^0-7]/g, "") || "0", 8);
    const type = String.fromCharCode(u8[p + 156] || 48);
    const body = p + 512;
    if (type === "L") longName = field(body, size);
    else if (type === "x") {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(decodeUtf8(u8, body, Math.min(u8.length, body + size)));
      if (m) longName = m[1];
    } else if (type !== "g") {
      const prefix = latin1(u8, p + 257, p + 262) === "ustar" ? field(p + 345, 155) : "";
      const name = longName ?? (prefix ? prefix + "/" : "") + field(p, 100);
      longName = null;
      const seconds = parseInt(latin1(u8, p + 136, p + 148).replace(/[^0-7]/g, "") || "0", 8);
      total++;
      if (entries.length < cap) entries.push({
        name, dir: type === "5" || name.endsWith("/"), size, packed: null,
        modified: seconds ? new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ") : "",
      });
    }
    p = body + Math.ceil(size / 512) * 512;
  }
  if (!total && u8.length) throw fail("Not a tar file, or the file is damaged");
  return { entries, total };
}

// Rows for the archive table: Name, Size, Packed, Modified.
export function archiveTable(listing) {
  const files = listing.entries.filter(e => !e.dir);
  const bytes = files.reduce((n, e) => n + e.size, 0);
  return {
    header: ["Name", "Size", "Packed", "Modified"],
    rows: listing.entries.map(e => [e.name, e.dir ? "" : sizeLabel(e.size), e.dir || e.packed === null ? "" : sizeLabel(e.packed), e.modified]),
    summary: String(listing.total).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (listing.total === 1 ? " entry" : " entries")
      + " · " + sizeLabel(bytes) + " unpacked" + (listing.entries.length < listing.total ? " · first " + listing.entries.length + " shown" : ""),
  };
}

// ---- XML helpers ----

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function xmlUnescape(s) {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, hex, dec, name) => {
    if (name) return ENTITIES[name] ?? m;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function attr(attrs, name) {
  const m = new RegExp("(?:^|\\s)" + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')').exec(attrs);
  return m ? xmlUnescape(m[1] ?? m[2]) : null;
}

// Calls `on(kind, name, attrs, text)` for each tag ("open", "close", "empty") and each text run.
function walkXml(xml, on) {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  for (let m; (m = re.exec(xml));) {
    if (m[3] !== undefined) {
      if (m[2]) on("close", m[3], "", "");
      else { on("open", m[3], m[4], ""); if (m[5]) on("close", m[3], "", ""); }
    } else if (m[6] !== undefined) on("text", "", "", xmlUnescape(m[6]));
    else if (m[1] !== undefined) on("text", "", "", m[1]);
  }
}

// Relationship ids to targets, resolved against the part's folder.
function readRels(xml, base) {
  const rels = new Map();
  if (!xml) return rels;
  for (const m of xml.matchAll(/<Relationship\b([^>]*)>/g)) {
    const id = attr(m[1], "Id"), target = attr(m[1], "Target");
    if (!id || target === null) continue;
    const external = attr(m[1], "TargetMode") === "External";
    rels.set(id, { target: external ? target : resolvePart(base, target), external, type: attr(m[1], "Type") ?? "" });
  }
  return rels;
}

function resolvePart(base, target) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = base.split("/").filter(Boolean);
  for (const seg of target.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

const relsPath = (part) => part.replace(/([^/]+)$/, "_rels/$1.rels");
const partDir = (part) => part.replace(/[^/]*$/, "");

// ---- Spreadsheet (xlsx, xlsm) ----

const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const TIME_ONLY_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

function formatKind(code) {
  const bare = code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
  if (!/[dmyhs]/i.test(bare)) return null;
  const hasDate = /[dy]/i.test(bare) || /m/i.test(bare.replace(/h+[^a-z]*m+|m+[^a-z]*s+/gi, ""));
  const hasTime = /[hs]/i.test(bare);
  return hasDate && hasTime ? "datetime" : hasDate ? "date" : "time";
}

// Excel serial day to text. Serial 60 is the 1900 leap day that never was.
export function excelDate(serial, kind = "date", date1904 = false) {
  if (!Number.isFinite(serial)) return String(serial);
  const p = (n) => String(n).padStart(2, "0");
  const days = Math.floor(serial);
  let seconds = Math.round((serial - days) * 86400);
  let day = days;
  if (seconds >= 86400) { seconds -= 86400; day++; }
  const clock = p(Math.floor(seconds / 3600)) + ":" + p(Math.floor(seconds / 60) % 60) + (seconds % 60 ? ":" + p(seconds % 60) : "");
  if (kind === "time" && days === 0) return clock;
  const ms = date1904 ? Date.UTC(1904, 0, 1) + day * 86400000 : Date.UTC(1899, 11, 30) + (day < 60 ? day + 1 : day) * 86400000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const date = d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
  return kind === "date" ? date : date + " " + clock;
}

function columnIndex(ref) {
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) n = n * 26 + c - 64;
    else if (c >= 97 && c <= 122) n = n * 26 + c - 96;
    else break;
  }
  return n - 1;
}

// Floats written by Excel carry binary noise (0.1 + 0.2). Show at most 15 significant digits.
function numberText(raw) {
  if (!/[.eE]/.test(raw) || raw.length < 16) return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : raw;
}

function richText(xml) {
  let out = "";
  for (const m of xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) out += m[1];
  return xmlUnescape(out);
}

// Opens a workbook: sheet names now, rows on demand through `sheetTable`.
export function openWorkbook(u8, inflateRaw) {
  const zip = readZip(u8);
  const text = (name, limit) => zipText(u8, zip, name, inflateRaw, limit);
  const workbook = text("xl/workbook.xml");
  if (!workbook) throw fail("Not an Excel workbook, or the file is damaged");
  const rels = readRels(text("xl/_rels/workbook.xml.rels"), "xl");
  const sheets = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*)>/g)) {
    const rel = rels.get(attr(m[1], "r:id") ?? "");
    if (!rel || !/worksheet$/.test(rel.type)) continue;
    sheets.push({ name: attr(m[1], "name") ?? "Sheet", part: rel.target, hidden: /hidden/i.test(attr(m[1], "state") ?? "") });
  }
  if (!sheets.length) throw fail("This workbook has no worksheets");
  const date1904 = /<workbookPr\b[^>]*\bdate1904\s*=\s*"(?:1|true)"/.test(workbook);
  let strings = null, styles = null;
  const book = {
    sheets, date1904,
    strings() {
      if (strings) return strings;
      strings = [];
      const xml = text("xl/sharedStrings.xml", 96 * 1024 * 1024);
      if (xml) for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) strings.push(m[1] ? richText(m[1]) : "");
      return strings;
    },
    styles() {
      if (styles) return styles;
      styles = [];
      const xml = text("xl/styles.xml");
      if (!xml) return styles;
      const custom = new Map();
      for (const m of xml.matchAll(/<numFmt\b([^>]*)>/g)) custom.set(Number(attr(m[1], "numFmtId")), formatKind(attr(m[1], "formatCode") ?? ""));
      const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
      if (xfs) for (const m of xfs[1].matchAll(/<xf\b([^>]*)>/g)) {
        const id = Number(attr(m[1], "numFmtId") ?? 0);
        styles.push(custom.has(id) ? custom.get(id) : DATE_FORMAT_IDS.has(id) ? (TIME_ONLY_IDS.has(id) ? "time" : id === 22 ? "datetime" : "date") : null);
      }
      return styles;
    },
    sheetXml(index, limit = 48 * 1024 * 1024) {
      const entry = zip.byName.get(sheets[index].part);
      if (!entry) throw fail("This sheet is missing from the workbook");
      const bytes = zipBytes(u8, entry, inflateRaw, 512 * 1024 * 1024);
      return { xml: decodeText(bytes, 0, Math.min(bytes.length, limit)), clipped: bytes.length > limit };
    },
  };
  return book;
}

// One sheet as a table. The first used row is the header.
export function sheetTable(book, index, maxRows = 5000, maxCols = 200) {
  const { xml, clipped } = book.sheetXml(index);
  const strings = book.strings(), styles = book.styles();
  const grid = [];
  let truncated = clipped, width = 0, firstRow = null, wide = false;
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let nextRow = 1;
  for (let rm; (rm = rowRe.exec(xml));) {
    const r = Number(attr(rm[1], "r")) || nextRow;
    nextRow = r + 1;
    if (!rm[2]) continue;
    const cells = [];
    let nextCol = 0;
    cellRe.lastIndex = 0;
    for (let cm; (cm = cellRe.exec(rm[2]));) {
      const ref = /\br\s*=\s*"([A-Za-z]+)/.exec(cm[1]);
      const col = ref ? columnIndex(ref[1]) : nextCol;
      nextCol = col + 1;
      if (cm[2] === undefined) continue;
      if (col >= maxCols) { wide = true; continue; }
      const type = /\bt\s*=\s*"(\w+)"/.exec(cm[1])?.[1] ?? "n";
      let value;
      if (type === "inlineStr") value = richText(cm[2]);
      else {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cm[2]);
        // A formula without a stored result (the file was never opened in Excel) shows as the formula.
        const formula = v && v[1] !== "" ? null : /<f\b[^>]*>([\s\S]*?)<\/f>/.exec(cm[2]);
        if (formula) value = "=" + xmlUnescape(formula[1]);
        else if (!v || v[1] === "") continue;
        else if (type === "s") value = strings[Number(v[1])] ?? "";
        else if (type === "b") value = v[1] === "1" ? "TRUE" : "FALSE";
        else if (type === "str" || type === "e" || type === "d") value = xmlUnescape(v[1]);
        else {
          const kind = styles[Number(/\bs\s*=\s*"(\d+)"/.exec(cm[1])?.[1] ?? -1)];
          value = kind ? excelDate(Number(v[1]), kind, book.date1904) : numberText(v[1]);
        }
      }
      if (value === "") continue;
      while (cells.length < col) cells.push("");
      cells[col] = value;
    }
    if (!cells.length) continue;
    // The grid holds the header row and up to `maxRows` rows below it.
    if (grid.length > maxRows) { truncated = true; break; }
    firstRow ??= r;
    // Keep blank rows between used rows so the row numbers match the sheet.
    while (firstRow + grid.length < r && grid.length <= maxRows) grid.push([]);
    if (grid.length > maxRows) { truncated = true; break; }
    grid.push(cells);
    width = Math.max(width, cells.length);
  }
  const header = grid.shift() ?? [];
  for (let i = 0; i < width; i++) header[i] ??= "";
  return { header, rows: grid, truncated, wide, firstRow: firstRow ?? 1 };
}

// ---- Markdown output helpers ----

function mdEscape(text) {
  return text.replace(/([\\`*_[\]<>|~])/g, "\\$1");
}

// A paragraph must not start as a heading, list, quote or rule by accident.
function mdLineStart(text) {
  return text.replace(/^(\s*)(#{1,6}\s|[-+]\s|>\s?|\d+[.)]\s|={3,}|-{3,})/, (m, lead, mark) => lead + "\\" + mark);
}

function mdTable(rows) {
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  if (!width) return "";
  const line = (cells) => "| " + Array.from({ length: width }, (_, i) => (cells[i] ?? "").replace(/\n+/g, " ").trim() || " ").join(" | ") + " |";
  return [line(rows[0]), "| " + Array.from({ length: width }, () => "---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
}

function wrapMark(text, mark) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return m[2] ? m[1] + mark + m[2] + mark + m[3] : text;
}

// ---- Word (docx) ----

const flagOn = (attrs) => { const v = attr(attrs, "w:val"); return v === null || !/^(?:0|false|off|none)$/i.test(v); };

function readNumbering(xml) {
  const ordered = new Map();
  if (!xml) return ordered;
  const abstract = new Map();
  for (const m of xml.matchAll(/<w:abstractNum\b([^>]*)>([\s\S]*?)<\/w:abstractNum>/g)) {
    const levels = new Map();
    for (const l of m[2].matchAll(/<w:lvl\b([^>]*)>([\s\S]*?)<\/w:lvl>/g)) {
      const fmt = /<w:numFmt\b([^>]*)>/.exec(l[2]);
      levels.set(attr(l[1], "w:ilvl") ?? "0", fmt ? attr(fmt[1], "w:val") !== "bullet" : false);
    }
    abstract.set(attr(m[1], "w:abstractNumId"), levels);
  }
  for (const m of xml.matchAll(/<w:num\b([^>]*)>([\s\S]*?)<\/w:num>/g)) {
    const ref = /<w:abstractNumId\b([^>]*)>/.exec(m[2]);
    if (ref) ordered.set(attr(m[1], "w:numId"), abstract.get(attr(ref[1], "w:val")) ?? new Map());
  }
  return ordered;
}

// Paragraph style id to { heading, num, level, list }. Word keeps list numbering on the style for "List Bullet".
function readStyles(stylesXml) {
  const styles = new Map();
  if (!stylesXml) return styles;
  for (const m of stylesXml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attr(m[1], "w:styleId");
    const name = /<w:name\b([^>]*)>/.exec(m[2]);
    const label = (name ? attr(name[1], "w:val") : id) ?? "";
    const info = {};
    const h = /^heading\s*(\d)$/i.exec(label);
    const outline = /<w:outlineLvl\b([^>]*)>/.exec(m[2]);
    if (h) info.heading = Number(h[1]);
    else if (/^title$/i.test(label)) info.heading = 1;
    else if (/^subtitle$/i.test(label)) info.heading = 2;
    else if (outline && Number(attr(outline[1], "w:val")) < 9) info.heading = Math.min(6, Number(attr(outline[1], "w:val")) + 1);
    const num = /<w:numId\b([^>]*)>/.exec(m[2]), level = /<w:ilvl\b([^>]*)>/.exec(m[2]);
    if (num) info.num = attr(num[1], "w:val");
    if (level) info.level = Number(attr(level[1], "w:val")) || 0;
    if (/^list\s*bullet/i.test(label)) info.list = "bullet";
    else if (/^list\s*number/i.test(label)) info.list = "ordered";
    if (/quote/i.test(label)) info.quote = true;
    styles.set(id, info);
  }
  return styles;
}

export function docxToMarkdown(u8, inflateRaw) {
  const zip = readZip(u8);
  const text = (name) => zipText(u8, zip, name, inflateRaw);
  const body = text("word/document.xml");
  if (!body) throw fail("Not a Word document, or the file is damaged");
  const rels = readRels(text("word/_rels/document.xml.rels"), "word");
  const numbering = readNumbering(text("word/numbering.xml"));
  const styles = readStyles(text("word/styles.xml"));
  const notes = (name, tag) => {
    const xml = text(name), found = new Map();
    if (xml) for (const m of xml.matchAll(new RegExp("<w:" + tag + "\\b([^>]*)>([\\s\\S]*?)</w:" + tag + ">", "g"))) {
      const id = attr(m[1], "w:id");
      if (attr(m[1], "w:type") || id === null) continue;
      found.set(id, blocksToText(parseBody(m[2])));
    }
    return found;
  };

  // Tables can nest, so the body is walked with a stack instead of matched with patterns.
  function parseBody(xml) {
    const root = { blocks: [] };
    const stack = [root];
    let para = null, run = null, inText = false, link = null, skip = 0, counters = new Map();
    const top = () => stack[stack.length - 1];
    const flushRun = () => {
      if (!run || !para) { run = null; return; }
      let s = mdEscape(run.text);
      if (run.code) s = run.text ? "`" + run.text.replace(/`/g, "'") + "`" : "";
      else {
        if (run.bold && run.italic) s = wrapMark(s, "***");
        else if (run.bold) s = wrapMark(s, "**");
        else if (run.italic) s = wrapMark(s, "*");
        if (run.strike) s = wrapMark(s, "~~");
      }
      (link ?? para).text += s;
      run = null;
    };
    walkXml(xml, (kind, name, attrs, value) => {
      if (kind === "text") { if (inText && run && !skip) run.text += value; return; }
      // Deleted text, old formatting and fallback copies are not part of the document as it reads now.
      if (name === "w:del" || name === "w:moveFrom" || name === "mc:Fallback" || name === "w:pPrChange" || name === "w:rPrChange") {
        skip += kind === "open" ? 1 : -1;
        return;
      }
      if (skip) return;
      if (kind === "open") {
        if (name === "w:tbl") stack.push({ table: [], blocks: [] });
        else if (name === "w:tr") { if (top().table) top().table.push([]); }
        else if (name === "w:tc") stack.push({ cell: true, blocks: [] });
        else if (name === "w:p") para = { text: "", style: null, level: null, num: null };
        else if (name === "w:pStyle" && para && !run) para.style = attr(attrs, "w:val");
        else if (name === "w:ilvl" && para) para.level = Number(attr(attrs, "w:val")) || 0;
        else if (name === "w:numId" && para) para.num = attr(attrs, "w:val");
        else if (name === "w:outlineLvl" && para && !run) para.outline = Number(attr(attrs, "w:val"));
        else if (name === "w:hyperlink" && para) {
          const rel = rels.get(attr(attrs, "r:id") ?? "");
          const anchor = attr(attrs, "w:anchor");
          link = { text: "", href: rel?.external ? rel.target : anchor ? "#" + anchor : null };
        } else if (name === "w:r" && para) run = { text: "" };
        else if (run) {
          if (name === "w:t") inText = true;
          else if (name === "w:tab") run.text += "\t";
          else if (name === "w:br" || name === "w:cr") run.text += attr(attrs, "w:type") === "page" ? "" : "\n";
          else if (name === "w:noBreakHyphen") run.text += "-";
          else if (name === "w:b") run.bold = flagOn(attrs);
          else if (name === "w:i") run.italic = flagOn(attrs);
          else if (name === "w:strike") run.strike = flagOn(attrs);
          else if (name === "w:rStyle") run.code = /code|verbatim|source/i.test(attr(attrs, "w:val") ?? "");
          else if (name === "w:footnoteReference" || name === "w:endnoteReference") {
            flushRun();
            para.text += "[^" + (name === "w:endnoteReference" ? "e" : "") + attr(attrs, "w:id") + "]";
            run = { text: "" };
          } else if (name === "w:drawing" || name === "w:pict") para.image = true;
        }
        return;
      }
      if (name === "w:t") inText = false;
      else if (name === "w:r") flushRun();
      else if (name === "w:hyperlink" && link) {
        if (para && link.text.trim()) para.text += link.href ? "[" + link.text.replace(/\n/g, " ") + "](" + link.href.replace(/[()\s]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase()) + ")" : link.text;
        link = null;
      } else if (name === "w:p" && para) {
        flushRun();
        const p = para;
        para = null;
        const content = p.text.replace(/[ \t]+\n/g, "\n").trim();
        if (!content) { if (p.image) top().blocks.push({ text: "*[image]*" }); top().blocks.push({ gap: true }); return; }
        const style = styles.get(p.style) ?? {};
        const heading = style.heading ?? (Number.isFinite(p.outline) && p.outline < 9 ? Math.min(6, p.outline + 1) : null);
        const num = p.num ?? style.num ?? null, level = p.level ?? style.level ?? 0;
        if (heading) top().blocks.push({ text: "#".repeat(heading) + " " + content.replace(/\n+/g, " ").replace(/^\*\*([\s\S]*)\*\*$/, "$1") });
        else if ((num && num !== "0") || (style.list && p.num !== "0")) {
          const ordered = numbering.get(num)?.get(String(level)) ?? style.list === "ordered";
          const key = num + ":" + level;
          for (const k of counters.keys()) if (k.startsWith(num + ":") && Number(k.split(":")[1]) > level) counters.delete(k);
          const n = (counters.get(key) ?? 0) + 1;
          counters.set(key, n);
          top().blocks.push({ list: ordered ? "ordered" : "bullet", nested: level > 0, text: "   ".repeat(level) + (ordered ? n + ". " : "- ") + content.replace(/\n+/g, " ") });
        } else if (style.quote) top().blocks.push({ text: content.split("\n").map(l => "> " + l).join("\n") });
        else top().blocks.push({ text: mdLineStart(content).replace(/\n/g, "  \n") });
      } else if (name === "w:tc") {
        const cell = stack.pop();
        const table = top().table;
        if (table?.length) table[table.length - 1].push(blocksToText(cell.blocks).replace(/\n+/g, " "));
      } else if (name === "w:tbl") {
        const done = stack.pop();
        const rows = done.table.filter(r => r.length);
        // Markdown has no table inside a table cell; an inner table reads as plain text there.
        if (rows.length) top().blocks.push({ text: top().cell ? rows.map(r => r.join(" ")).join(" ") : mdTable(rows) });
      }
    });
    return root.blocks;
  }

  function blocksToText(blocks) {
    const out = [];
    let lastList = false;
    for (const b of blocks) {
      if (b.gap) { lastList = false; continue; }
      if (b.list && (lastList === b.list || (lastList && b.nested))) out[out.length - 1] += "\n" + b.text;
      else out.push(b.text);
      lastList = b.list ? (b.nested && lastList ? lastList : b.list) : false;
    }
    return out.join("\n\n");
  }

  const main = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(body)?.[1] ?? body;
  let markdown = blocksToText(parseBody(main));
  const foot = notes("word/footnotes.xml", "footnote"), end = notes("word/endnotes.xml", "endnote");
  const defs = [];
  for (const [id, value] of foot) if (markdown.includes("[^" + id + "]")) defs.push("[^" + id + "]: " + value.replace(/\n+/g, " "));
  for (const [id, value] of end) if (markdown.includes("[^e" + id + "]")) defs.push("[^e" + id + "]: " + value.replace(/\n+/g, " "));
  if (defs.length) markdown += "\n\n" + defs.join("\n");
  return markdown;
}

// ---- PowerPoint (pptx) ----

function slideBlocks(xml) {
  // Each shape gives { title, paragraphs } or a table.
  const shapes = [];
  let shape = null, para = null, inText = false, table = null, cell = null, depthSkip = 0;
  walkXml(xml, (kind, name, attrs, value) => {
    if (kind === "text") { if (inText && para && !depthSkip) para.text += value; return; }
    if (name === "mc:Fallback") { depthSkip += kind === "open" ? 1 : -1; return; }
    if (depthSkip) return;
    if (kind === "open") {
      if (name === "p:sp" || name === "p:graphicFrame") shape = { title: false, hidden: false, paragraphs: [] };
      else if (name === "p:ph" && shape) {
        const type = attr(attrs, "type") ?? "body";
        shape.title = type === "title" || type === "ctrTitle";
        shape.sub = type === "subTitle";
        shape.hidden = type === "sldNum" || type === "dt" || type === "ftr" || type === "hdr" || type === "sldImg";
      } else if (name === "a:tbl") table = [];
      else if (name === "a:tr" && table) table.push([]);
      else if (name === "a:tc" && table) cell = [];
      else if (name === "a:p") para = { text: "", level: 0, bullet: null };
      else if (name === "a:pPr" && para) para.level = Number(attr(attrs, "lvl")) || 0;
      else if (name === "a:buNone" && para) para.bullet = false;
      else if ((name === "a:buChar" || name === "a:buAutoNum") && para) para.bullet = name === "a:buAutoNum" ? "ordered" : true;
      else if (name === "a:t") inText = true;
      else if (name === "a:br" && para) para.text += "\n";
      else if (name === "a:fld" && para) para.field = true;
      return;
    }
    if (name === "a:t") inText = false;
    else if (name === "a:p" && para) {
      const done = para;
      para = null;
      if (cell) { if (done.text.trim()) cell.push(done.text.trim()); }
      else if (shape) shape.paragraphs.push(done);
    } else if (name === "a:tc" && table && cell) {
      if (table.length) table[table.length - 1].push(mdEscape(cell.join(" ")));
      cell = null;
    } else if (name === "a:tbl" && table) {
      if (shape) shape.table = table.filter(r => r.length);
      table = null;
    } else if ((name === "p:sp" || name === "p:graphicFrame") && shape) {
      if (!shape.hidden) shapes.push(shape);
      shape = null;
    }
  });
  return shapes;
}

export function pptxToMarkdown(u8, inflateRaw) {
  const zip = readZip(u8);
  const text = (name) => zipText(u8, zip, name, inflateRaw);
  const deck = text("ppt/presentation.xml");
  if (!deck) throw fail("Not a PowerPoint file, or the file is damaged");
  const rels = readRels(text("ppt/_rels/presentation.xml.rels"), "ppt");
  const parts = [];
  for (const m of deck.matchAll(/<p:sldId\b([^>]*)>/g)) {
    const rel = rels.get(attr(m[1], "r:id") ?? "");
    if (rel && zip.byName.has(rel.target)) parts.push(rel.target);
  }
  if (!parts.length) throw fail("This presentation has no slides");
  const out = [];
  parts.forEach((part, index) => {
    const shapes = slideBlocks(text(part) ?? "");
    const titleShape = shapes.find(s => s.title);
    const title = titleShape ? titleShape.paragraphs.map(p => p.text.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ") : "";
    const lines = ["## " + (index + 1) + (title ? " · " + mdEscape(title) : "")];
    for (const s of shapes) {
      if (s === titleShape) continue;
      if (s.table?.length) { lines.push(mdTable(s.table)); continue; }
      const paras = s.paragraphs.filter(p => p.text.trim());
      if (!paras.length) continue;
      // One paragraph without bullet marks reads as prose; several read as a list.
      if (paras.length === 1 && paras[0].bullet !== true && paras[0].bullet !== "ordered" && paras[0].level === 0) {
        lines.push(mdLineStart(mdEscape(paras[0].text.trim())).replace(/\n/g, "  \n"));
        continue;
      }
      let n = 0;
      lines.push(paras.map(p => "  ".repeat(Math.min(p.level, 5)) + (p.bullet === "ordered" ? (++n) + ". " : "- ")
        + mdEscape(p.text.trim()).replace(/\n+/g, " ")).join("\n"));
    }
    const noteRel = [...readRels(text(relsPath(part)), partDir(part).replace(/\/$/, "")).values()].find(r => /notesSlide$/.test(r.type));
    if (noteRel) {
      const noteText = slideBlocks(text(noteRel.target) ?? "").flatMap(s => s.paragraphs.filter(p => !p.field).map(p => p.text.trim())).filter(Boolean);
      if (noteText.length) lines.push(noteText.map((l, i) => "> " + (i ? "" : "**Notes:** ") + mdEscape(l).replace(/\n/g, "  \n> ")).join("\n>\n"));
    }
    if (lines.length === 1) lines.push("*No text on this slide*");
    out.push(lines.join("\n\n"));
  });
  return out.join("\n\n---\n\n");
}

// ---- Image headers ----

// Pixel size from the file header, so the page can reserve the right box before the image draws.
export function imageInfo(u8, path = "") {
  const ext = (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toLowerCase();
  const tag = (o, s) => { for (let i = 0; i < s.length; i++) if (u8[o + i] !== s.charCodeAt(i)) return false; return true; };
  if (u8.length >= 24 && u8[0] === 0x89 && tag(1, "PNG")) return { format: "PNG", width: be32(u8, 16), height: be32(u8, 20) };
  if (u8.length >= 10 && (tag(0, "GIF87a") || tag(0, "GIF89a"))) return { format: "GIF", width: u16(u8, 6), height: u16(u8, 8) };
  if (u8.length >= 26 && tag(0, "BM")) return { format: "BMP", width: u32(u8, 18), height: Math.abs(u32(u8, 22) | 0) };
  if (u8.length >= 30 && tag(0, "RIFF") && tag(8, "WEBP")) {
    if (tag(12, "VP8X")) return { format: "WebP", width: 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16)), height: 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16)) };
    if (tag(12, "VP8L")) { const b = u32(u8, 21); return { format: "WebP", width: 1 + (b & 0x3fff), height: 1 + ((b >>> 14) & 0x3fff) }; }
    if (tag(12, "VP8 ")) return { format: "WebP", width: u16(u8, 26) & 0x3fff, height: u16(u8, 28) & 0x3fff };
    return { format: "WebP" };
  }
  if (u8.length >= 4 && u8[0] === 0xff && u8[1] === 0xd8) {
    for (let p = 2; p + 9 < u8.length;) {
      if (u8[p] !== 0xff) { p++; continue; }
      const marker = u8[p + 1];
      if (marker === 0xff) { p++; continue; }
      if (marker >= 0xd0 && marker <= 0xd9 || marker === 1) { p += 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "JPEG", width: be16(u8, p + 7), height: be16(u8, p + 5) };
      }
      p += 2 + be16(u8, p + 2);
    }
    return { format: "JPEG" };
  }
  if (u8.length >= 8 && u8[0] === 0 && u8[1] === 0 && u8[2] === 1 && u8[3] === 0 && ext === "ico") {
    let best = { format: "ICO" };
    for (let i = 0, n = u16(u8, 4); i < n && 6 + i * 16 + 16 <= u8.length; i++) {
      const w = u8[6 + i * 16] || 256, h = u8[7 + i * 16] || 256;
      if (!best.width || w > best.width) best = { format: "ICO", width: w, height: h };
    }
    return best;
  }
  if (u8.length >= 8 && (tag(0, "II*\0") || tag(0, "MM\0*"))) {
    const le = u8[0] === 0x49, r16 = le ? u16 : be16, r32 = le ? u32 : be32;
    const ifd = r32(u8, 4), info = { format: "TIFF" };
    if (ifd + 2 <= u8.length) for (let i = 0, n = r16(u8, ifd); i < n && ifd + 14 + i * 12 <= u8.length; i++) {
      const e = ifd + 2 + i * 12, id = r16(u8, e), value = r16(u8, e + 2) === 3 ? r16(u8, e + 8) : r32(u8, e + 8);
      if (id === 256) info.width = value;
      else if (id === 257) info.height = value;
    }
    return info;
  }
  if (u8.length >= 12 && tag(4, "ftyp")) {
    const info = { format: /^(?:avif|avis)$/.test(latin1(u8, 8, 12)) ? "AVIF" : ext === "avif" ? "AVIF" : "HEIF" };
    // The `ispe` property holds the coded size.
    const head = latin1(u8, 0, Math.min(u8.length, 4096)), at = head.indexOf("ispe");
    if (at > 0 && at + 16 <= u8.length) { info.width = be32(u8, at + 8); info.height = be32(u8, at + 12); }
    return info;
  }
  if (ext === "svg" || /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg\b/i.test(latin1(u8, u8[0] === 0xef ? 3 : 0, Math.min(u8.length, 2048)))) {
    return { format: "SVG", ...svgSize(decodeText(u8, 0, Math.min(u8.length, 16384))) };
  }
  return null;
}

export function svgSize(text) {
  const open = /<svg\b([^>]*)>/i.exec(text);
  if (!open) return {};
  const length = (v) => {
    const m = /^\s*([\d.]+)\s*(px|pt|pc|mm|cm|in)?\s*$/.exec(v ?? "");
    if (!m) return null;
    return Number(m[1]) * ({ pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 }[m[2]] ?? 1);
  };
  const box = (attr(open[1], "viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  let width = length(attr(open[1], "width")), height = length(attr(open[1], "height"));
  const hasBox = box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0;
  if (hasBox) {
    if (width && !height) height = width * box[3] / box[2];
    else if (height && !width) width = height * box[2] / box[3];
    else if (!width && !height) { width = box[2]; height = box[3]; }
  }
  return width && height ? { width: Math.round(width), height: Math.round(height) } : {};
}

// Largest box with the image's shape that fits the space. Small images are not scaled up.
export function fitBox(width, height, maxW, maxH) {
  if (!(width > 0) || !(height > 0)) return { width: Math.max(1, Math.floor(maxW)), height: Math.max(1, Math.floor(maxH)) };
  const scale = Math.min(1, maxW / width, maxH / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// `pdfinfo` output to page count and first page size in points.
export function parsePdfInfo(stdout) {
  const pages = Number(/^Pages:\s*(\d+)/m.exec(stdout)?.[1] ?? 0);
  const size = /^Page size:\s*([\d.]+)\s*x\s*([\d.]+)/m.exec(stdout);
  const rotated = /^Page rot:\s*(90|270)/m.test(stdout);
  const w = size ? Number(size[1]) : 612, h = size ? Number(size[2]) : 792;
  return {
    pages, width: rotated ? h : w, height: rotated ? w : h,
    title: /^Title:\s*(.+)$/m.exec(stdout)?.[1]?.trim() ?? "",
    encrypted: /^Encrypted:\s*yes/m.test(stdout),
  };
}

let crcTable = null;
function crc32(u8, start, end) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// RGBA pixels to a PNG file. `deflate` makes a zlib stream (Uint8Array -> Uint8Array).
export function encodePng(rgba, width, height, deflate) {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const idat = deflate(raw);
  const out = new Uint8Array(8 + 25 + 12 + idat.length + 12);
  const view = new DataView(out.buffer);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let p = 8;
  const chunk = (type, data) => {
    view.setUint32(p, data.length);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(data, p + 8);
    view.setUint32(p + 8 + data.length, crc32(out, p + 4, p + 8 + data.length));
    p += 12 + data.length;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  chunk("IHDR", ihdr);
  chunk("IDAT", idat);
  chunk("IEND", new Uint8Array(0));
  return out;
}

// The largest picture in an ICO file as PNG bytes. Entries are PNG files or headerless BMP
// bitmaps (height doubled for the AND mask). Returns null when no entry can be read.
export function icoToPng(u8, deflate) {
  if (u8.length < 6 || u16(u8, 0) !== 0 || u16(u8, 2) !== 1) return null;
  let best = null;
  for (let i = 0, n = u16(u8, 4); i < n && 6 + i * 16 + 16 <= u8.length; i++) {
    const e = 6 + i * 16, size = u32(u8, e + 8), offset = u32(u8, e + 12);
    const w = u8[e] || 256, h = u8[e + 1] || 256, bits = u16(u8, e + 6);
    if (size < 40 || offset + size > u8.length) continue;
    if (!best || w * h > best.w * best.h || (w * h === best.w * best.h && bits > best.bits)) best = { w, h, bits, size, offset };
  }
  if (!best) return null;
  const d = u8.subarray(best.offset, best.offset + best.size);
  // A copy, not a view: writing a view writes the whole icon file.
  if (d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47) return { bytes: d.slice(), width: be32(d, 16), height: be32(d, 20) };
  const head = u32(d, 0), width = Math.abs(u32(d, 4) | 0), height = Math.abs(u32(d, 8) | 0) >> 1;
  const bits = u16(d, 14), compression = u32(d, 16);
  if (head < 40 || !width || !height || width > 1024 || height > 1024 || ![1, 4, 8, 24, 32].includes(bits) || (compression !== 0 && compression !== 3)) return null;
  const colors = bits <= 8 ? (u32(d, 32) || 1 << bits) : 0;
  const palette = head + (compression === 3 && head === 40 ? 12 : 0);
  const pixels = palette + colors * 4, stride = ((width * bits + 31) >>> 5) * 4;
  const mask = pixels + stride * height, maskStride = ((width + 31) >>> 5) * 4;
  if (pixels + stride * height > d.length) return null;
  const hasMask = mask + maskStride * height <= d.length;
  const rgba = new Uint8Array(width * height * 4);
  let alphaSeen = false;
  for (let y = 0; y < height; y++) {
    const row = pixels + (height - 1 - y) * stride, maskRow = mask + (height - 1 - y) * maskStride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let b, g, r, a = 255;
      if (bits === 32) { b = d[row + x * 4]; g = d[row + x * 4 + 1]; r = d[row + x * 4 + 2]; a = d[row + x * 4 + 3]; if (a) alphaSeen = true; }
      else if (bits === 24) { b = d[row + x * 3]; g = d[row + x * 3 + 1]; r = d[row + x * 3 + 2]; }
      else {
        const perByte = 8 / bits, byte = d[row + Math.floor(x / perByte)];
        const index = (byte >> (8 - bits - (x % perByte) * bits)) & ((1 << bits) - 1);
        const c = palette + index * 4;
        b = d[c]; g = d[c + 1]; r = d[c + 2];
      }
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
      if (bits !== 32 && hasMask && (d[maskRow + (x >> 3)] >> (7 - (x & 7))) & 1) rgba[o + 3] = 0;
    }
  }
  // Old 32-bit icons leave the alpha byte empty and use the mask instead.
  if (bits === 32 && !alphaSeen) {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const maskRow = mask + (height - 1 - y) * maskStride;
      rgba[(y * width + x) * 4 + 3] = hasMask && (d[maskRow + (x >> 3)] >> (7 - (x & 7))) & 1 ? 0 : 255;
    }
  }
  return { bytes: encodePng(rgba, width, height, deflate), width, height };
}
