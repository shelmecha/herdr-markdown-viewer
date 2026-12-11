const extensions = new Map([
  ["jsonl", "jsonl"], ["ndjson", "jsonl"], ["json", "json"], ["geojson", "json"], ["topojson", "json"],
  ["jsonld", "json"], ["har", "json"], ["webmanifest", "json"], ["map", "json"],
  ["csv", "table"], ["tsv", "table"], ["tab", "table"], ["psv", "table"], ["ipynb", "notebook"], ["svg", "svg"],
]);

export function dataKind(path) {
  const ext = /\.([a-z]+)$/i.exec(path ?? "");
  return ext ? extensions.get(ext[1].toLowerCase()) ?? null : null;
}

// Some Windows tools write a byte order mark first; JSON.parse rejects it.
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function splitJsonlLines(text, firstLine = 1) {
  const lines = [];
  stripBom(text).split(/\r\n|\n|\r/).forEach((raw, i) => {
    if (raw.trim()) lines.push({ line: firstLine + i, raw });
  });
  return lines;
}

export function parseRecord(raw) {
  try { return { ok: true, value: JSON.parse(stripBom(raw)) }; }
  catch (error) { return { ok: false, error: String(error.message) }; }
}

function localTime(value) {
  if (typeof value !== "number" && typeof value !== "string") return "";
  let date;
  if (typeof value === "number" || /^-?\d+(?:\.\d+)?$/.test(value)) {
    const n = Number(value);
    date = new Date(Math.abs(n) < 1e11 ? n * 1000 : n);
  } else if (/^\d{4}-\d\d-\d\d(?:T| |$)/.test(value)) {
    date = new Date(value);
  }
  if (!date || !Number.isFinite(date.getTime())) return "";
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

function contentText(value) {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  const text = value.find(p => p?.type === "text" && typeof p.text === "string" && p.text.trim());
  if (text) return text.text;
  const part = value.find(p => typeof p?.type === "string" || typeof p?.name === "string");
  return part ? [part.type, part.name].filter(Boolean).join(": ") : "";
}

export function summarizeRecord(value) {
  const object = value !== null && typeof value === "object" && !Array.isArray(value);
  let label = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  let time = "", preview = "";
  if (object) {
    const role = value.message?.role;
    label = [value.type, value.role, role, value.event, value.level, value.kind, value.name, value.op]
      .find(s => typeof s === "string" && s.trim()) ?? label;
    if (typeof value.type === "string" && value.type.trim() && typeof role === "string" && role.trim() && role !== value.type)
      label = value.type + " · " + role;
    for (const k of ["timestamp", "ts", "time", "created_at", "createdAt", "date"]) {
      time = localTime(value[k]);
      if (time) break;
    }
    for (const candidate of [value.message?.content, value.content, value.text, value.prompt, value.completion,
      value.input, value.output, value.msg, value.message, value.summary, value.title]) {
      preview = contentText(candidate);
      if (preview) break;
    }
  }
  return { label, time, preview: (preview || JSON.stringify(value)).replace(/\s+/g, " ").trim().slice(0, 200) };
}

export function prettyJson(text) {
  const parsed = parseRecord(text);
  return parsed.ok ? JSON.stringify(parsed.value, null, 2) : null;
}

function detectDelimiter(text) {
  const choices = [",", ";", "\t", "|"];
  const sample = [];
  let counts = [0, 0, 0, 0], quoted = false;
  for (let i = 0; i < text.length && sample.length < 8; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (c === "\n" || c === "\r")) {
      sample.push(counts);
      counts = [0, 0, 0, 0];
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else if (!quoted && choices.includes(c)) counts[choices.indexOf(c)]++;
  }
  if (counts.some(Boolean)) sample.push(counts);
  // Prefer the delimiter that repeats with the header's field count.
  let best = 0, high = 0;
  choices.forEach((_, i) => {
    const header = sample[0]?.[i] || 0;
    if (!header) return;
    const score = sample.filter(row => row[i] === header).length + header / (header + 1);
    if (score > high) { high = score; best = i; }
  });
  return choices[best];
}

export function parseDelimited(text, { delimiter = null } = {}) {
  const { header, rows, truncated, delimiter: detected } = parseDelimitedPage(text, { delimiter });
  return { header, rows, delimiter: detected, truncated };
}

// Carry only the unfinished logical row and the header across physical line pages.
export function parseDelimitedPage(text, { delimiter, cursor, more = false } = {}) {
  text = cursor ? (cursor.pending ?? "") + text : stripBom(text);
  delimiter = cursor?.delimiter ?? delimiter ?? detectDelimiter(text);
  let header = cursor?.header ?? null, count = 0;
  const rows = [];
  let quoted = false, field = "", row = [], start = 0;
  const finish = () => {
    row.push(field);
    if (header === null) header = row;
    else {
      count++;
      if (rows.length < 5000) rows.push(row);
    }
    field = ""; row = [];
  };
  // Jump from one delimiter, line break, or quote to the next: a character-by-character loop is too
  // slow for a page of wide rows.
  const special = new RegExp("[" + delimiter.replace(/[\\\]^-]/g, "\\$&") + "\n\r]", "g");
  const length = text.length;
  let i = 0;
  while (i < length) {
    if (quoted) {
      const quote = text.indexOf('"', i);
      if (quote < 0) { field += text.slice(i); break; }
      field += text.slice(i, quote);
      if (text[quote + 1] === '"') { field += '"'; i = quote + 2; }
      else { quoted = false; i = quote + 1; }
      continue;
    }
    // A quote opens a quoted field only at the field's start; later it is plain text.
    if (text[i] === '"' && !field) { quoted = true; i++; continue; }
    special.lastIndex = i;
    const match = special.exec(text);
    if (!match) { field += text.slice(i); break; }
    const end = match.index;
    field += text.slice(i, end);
    i = end + 1;
    if (text[end] === delimiter) { row.push(field); field = ""; }
    else {
      finish();
      if (text[end] === "\r" && text[i] === "\n") i++;
      start = i;
    }
  }
  let pending = "";
  if (more && quoted) pending = text.slice(start) + (text.endsWith("\n") ? "" : "\n");
  else if (start < text.length) finish();
  const offset = cursor?.offset ?? 0;
  return { header: header ?? [], rows, delimiter, count, offset, truncated: count > rows.length,
    next: { header, delimiter, pending, offset: offset + count } };
}

// One page of a paged table. `head` is the first page's header and delimiter; `held` is what the
// page before left behind: the start of a row cut by the page boundary and the count of rows so far.
// Row numbers count rows, not lines, so a quoted line break on an earlier page does not shift them.
export function parseTablePage(text, { first = 1, more = false, head = null, held = null, delimiter } = {}) {
  const before = head ? held?.rows ?? first - 2 : 0;
  const parse = (hold) => parseDelimitedPage(text, head
    ? { cursor: { ...head, header: held ? held.header : head.header, pending: held?.pending ?? "", offset: before }, more: hold }
    : { delimiter, more: hold });
  let part = parse(more);
  // An unclosed quote would hold back the rest of the file; show such a page as it is.
  if (part.next.pending.length > 262144) part = parse(false);
  // `head.header` stays null while a quoted header row is still open at the end of the page. `next`
  // keeps the header state at the page's end, so a page shown again parses the same way as the first time.
  return { header: part.header, rows: part.rows, delimiter: part.delimiter, truncated: part.truncated, before,
    head: { header: part.next.header, delimiter: part.delimiter },
    next: more ? { pending: part.next.pending, rows: part.next.offset, header: part.next.header } : null };
}

function joined(value) {
  return Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "";
}

function fenced(source, language) {
  let length = 3;
  for (const m of source.matchAll(/\x60+/g)) length = Math.max(length, m[0].length + 1);
  const fence = String.fromCharCode(96).repeat(length);
  return fence + language + "\n" + source + (source.endsWith("\n") ? "" : "\n") + fence;
}

export function notebookToMarkdown(text) {
  const parsed = parseRecord(text);
  if (!parsed.ok || !Array.isArray(parsed.value?.cells)) return null;
  const { cells, metadata } = parsed.value;
  const lang = String(metadata?.language_info?.name || metadata?.kernelspec?.language || "python").replace(/[^\w.+#-]/g, "");
  const blocks = [];
  for (const cell of cells) {
    const source = joined(cell?.source);
    if (cell?.cell_type === "markdown") blocks.push(source);
    if (cell?.cell_type !== "code") continue;
    blocks.push(fenced(source, lang));
    for (const output of Array.isArray(cell.outputs) ? cell.outputs : []) {
      if (!output) continue;
      const data = output.data ?? {};
      let body = "";
      if (output.output_type === "stream") body = joined(output.text);
      else if (output.output_type === "error") body = Array.isArray(output.traceback) && output.traceback.length
        ? output.traceback.join("\n") : [output.ename, output.evalue].filter(Boolean).join(": ");
      else body = joined(data["text/plain"]);
      if (body) {
        const lines = body.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
        if (lines.length > 40) lines.splice(40, lines.length - 40, "… (" + (lines.length - 40) + " more lines)");
        blocks.push(fenced(lines.join("\n"), "text"));
      }
      if (Object.keys(data).some(k => k.startsWith("image/"))) blocks.push("*Image output omitted.*");
      if ("text/html" in data) blocks.push("*HTML output omitted.*");
    }
  }
  return blocks.join("\n\n");
}

export function filterRecords(lines, query) {
  const needle = query.toLowerCase();
  const indices = [];
  lines.forEach(({ raw }, i) => { if (!needle || raw.toLowerCase().includes(needle)) indices.push(i); });
  return indices;
}
