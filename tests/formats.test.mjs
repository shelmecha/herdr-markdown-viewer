import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import zlib from "node:zlib";
import {
  binaryKind, gzInnerPath, sizeLabel, decodeUtf8, decodeText, readZip, zipBytes, readTar, archiveTable, xmlUnescape,
  excelDate, openWorkbook, sheetTable, docxToMarkdown, pptxToMarkdown, imageInfo, svgSize, fitBox, parsePdfInfo, icoToPng, encodePng,
} from "../mods/file-viewer/formats.js";

const fixture = (name) => new Uint8Array(readFileSync(new URL("./fixtures/formats/" + name, import.meta.url)));
const inflateRaw = (u8) => new Uint8Array(zlib.inflateRawSync(u8));
const bytes = (text) => new Uint8Array(Buffer.from(text, "utf8"));

// A small zip writer, so damaged and unusual archives can be built in the test.
function makeZip(files, { flags = 0x800 } = {}) {
  const parts = [], central = [];
  let offset = 0;
  const le = (n, size) => { const b = Buffer.alloc(size); if (size === 2) b.writeUInt16LE(n); else b.writeUInt32LE(n); return b; };
  for (const [name, text, store] of files) {
    const nameBytes = Buffer.from(name, "utf8"), raw = Buffer.from(text, "utf8");
    const body = store ? raw : zlib.deflateRawSync(raw);
    const common = [le(20, 2), le(flags, 2), le(store ? 0 : 8, 2), le(0, 2), le(0, 2), le(0, 4), le(body.length, 4), le(raw.length, 4), le(nameBytes.length, 2), le(0, 2)];
    const local = Buffer.concat([le(0x04034b50, 4), ...common, nameBytes, body]);
    central.push(Buffer.concat([le(0x02014b50, 4), le(20, 2), ...common, le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(offset, 4), nameBytes]));
    parts.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.concat([le(0x06054b50, 4), le(0, 2), le(0, 2), le(files.length, 2), le(files.length, 2), le(dir.length, 4), le(offset, 4), le(0, 2)]);
  return new Uint8Array(Buffer.concat([...parts, dir, end]));
}

test("binary kinds follow the extension, and .gz takes the kind of the file inside", () => {
  const kinds = {
    image: ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp", "a.bmp", "a.ico", "a.tif", "a.tiff", "a.avif"],
    pdf: ["a.pdf"], sheet: ["a.xlsx", "a.xlsm"], document: ["a.docx"], slides: ["a.pptx"], parquet: ["x/y.parquet"],
    archive: ["a.zip", "a.jar", "a.whl", "a.tar", "a.tgz", "a.tar.gz", "A.TAR.GZ"], gzip: ["a.jsonl.gz", "a.csv.gz", "a.log.gz"],
  };
  for (const [kind, paths] of Object.entries(kinds)) for (const path of paths) assert.equal(binaryKind(path), kind, path);
  for (const path of [null, "", "a.md", "a.gz", "png", "a.xls", "a.png/readme", "a.svg"]) assert.equal(binaryKind(path), null, String(path));
  assert.equal(gzInnerPath("logs/run.jsonl.gz"), "logs/run.jsonl");
  assert.equal(gzInnerPath("a.tar.gz"), null);
  assert.equal(gzInnerPath("a.gz"), null);
});

test("sizes read in binary units", () => {
  assert.deepEqual([0, 1023, 1024, 1536, 5 * 1024 * 1024, 3 * 1024 ** 3].map(sizeLabel), ["0 B", "1023 B", "1.0 KB", "1.5 KB", "5.0 MB", "3.00 GB"]);
});

test("UTF-8 decodes without TextDecoder, replaces bad bytes and drops a byte order mark", () => {
  const sample = "plain café ✓ 日本語 😀 end";
  assert.equal(decodeUtf8(bytes(sample)), sample);
  assert.equal(decodeUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])), "A");
  assert.equal(decodeUtf8(new Uint8Array([0x41, 0xff, 0x42, 0xc3])), "A\ufffdB\ufffd");
  assert.equal(decodeUtf8(new Uint8Array([0xed, 0xa0, 0x80])), "\ufffd", "a lone surrogate is not text");
  const long = "é".repeat(20000) + "x";
  assert.equal(decodeUtf8(bytes(long)), long, "runs longer than one chunk stay whole");
  assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00])), "Aé");
  assert.equal(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x41, 0x27, 0x13])), "A✓");
  assert.equal(decodeUtf8(bytes("abcdef"), 2, 4), "cd");
});

test("XML entities decode", () => {
  assert.equal(xmlUnescape("a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#233; &#x2713; &unknown;"), "a & b <c> \"d\" 'e' é ✓ &unknown;");
});

test("zip listing reads names, sizes and dates, and entries unpack", () => {
  const u8 = fixture("bundle.zip");
  const zip = readZip(u8);
  assert.deepEqual(zip.entries.map(e => [e.name, e.dir, e.size, e.method]), [
    ["readme.txt", false, 10, 0], ["data/rows.csv", false, 400, 8], ["data/café.txt", false, 7, 8], ["empty/", true, 0, 0],
  ]);
  assert.equal(zip.entries[0].modified, "2026-12-11 09:30");
  assert.equal(decodeUtf8(zipBytes(u8, zip.byName.get("readme.txt"), inflateRaw)), "hello zip\n");
  assert.equal(decodeUtf8(zipBytes(u8, zip.byName.get("data/rows.csv"), inflateRaw)), "a,b\n1,2\n".repeat(50));
  const table = archiveTable(zip);
  assert.deepEqual(table.header, ["Name", "Size", "Packed", "Modified"]);
  assert.deepEqual(table.rows[1], ["data/rows.csv", "400 B", "16 B", "2026-12-11 09:30"]);
  assert.deepEqual(table.rows[3], ["empty/", "", "", "2026-12-11 09:30"]);
  assert.equal(table.summary, "4 entries · 417 B unpacked");
});

test("a zip with a trailing comment or leading bytes still opens; a damaged one names the problem", () => {
  const zip = makeZip([["a.txt", "alpha"], ["b/c.txt", "beta", true]]);
  const commented = new Uint8Array(zip.length);
  commented.set(zip);
  assert.deepEqual(readZip(commented).entries.map(e => e.name), ["a.txt", "b/c.txt"]);
  const capped = readZip(commented, 1);
  assert.deepEqual([capped.entries.length, capped.total], [1, 2]);
  assert.match(archiveTable(capped).summary, /first 1 shown$/);
  assert.throws(() => readZip(bytes("this is not a zip file at all")), { viewerMessage: "Not a zip file, or the file is damaged" });
  assert.throws(() => readZip(zip.subarray(0, zip.length - 30)), { viewerMessage: "Not a zip file, or the file is damaged" });
  const locked = makeZip([["secret.txt", "x"]], { flags: 0x801 });
  assert.throws(() => zipBytes(locked, readZip(locked).entries[0], inflateRaw), { viewerMessage: "This file is password-protected" });
  const big = readZip(zip).entries[0];
  assert.throws(() => zipBytes(zip, { ...big, size: 100 }, inflateRaw, 50), { viewerMessage: /too large to preview/ });
});

test("tar listing handles long names and folders, plain or gzipped", () => {
  for (const u8 of [fixture("bundle.tar"), new Uint8Array(zlib.gunzipSync(fixture("bundle.tar.gz")))]) {
    const tar = readTar(u8);
    assert.equal(tar.total, 3);
    assert.deepEqual(tar.entries.map(e => [e.name.length > 40 ? e.name.slice(-18) : e.name, e.dir, e.size]), [
      ["pkg/readme.txt", false, 10], ["long-name-file.txt", false, 700], ["pkg/sub/", true, 0],
    ]);
    assert.equal(tar.entries[1].name, "pkg/" + "deep/".repeat(30) + "long-name-file.txt");
    assert.equal(tar.entries[0].modified, "2026-12-11 09:30");
    assert.equal(archiveTable(tar).summary, "3 entries · 710 B unpacked");
  }
  assert.throws(() => readTar(bytes("not a tar")), { viewerMessage: "Not a tar file, or the file is damaged" });
  assert.equal(archiveTable(readTar(fixture("bundle.tar"), 2)).summary, "3 entries · 710 B unpacked · first 2 shown");
});

test("gzip text decodes to the original", () => {
  assert.equal(decodeText(new Uint8Array(zlib.gunzipSync(fixture("people.csv.gz")))), "id,name\n1,Ana\n2,Ben\n3,café ✓\n");
});

test("Excel dates and times convert from serial days", () => {
  assert.equal(excelDate(45000), "2023-03-15");
  assert.equal(excelDate(1), "1900-01-01");
  assert.equal(excelDate(59), "1900-02-28");
  assert.equal(excelDate(61), "1900-03-01");
  assert.equal(excelDate(45000.5, "datetime"), "2023-03-15 12:00");
  assert.equal(excelDate(45000.999999999, "datetime"), "2023-03-16 00:00", "a time that rounds up moves to the next day");
  assert.equal(excelDate(0.586805555555556, "time"), "14:05");
  assert.equal(excelDate(0.5000115740740741, "time"), "12:00:01");
  assert.equal(excelDate(0, "date", true), "1904-01-01");
  assert.equal(excelDate(NaN), "NaN");
});

test("a workbook lists its sheets and gives each one as a table", () => {
  const book = openWorkbook(fixture("book.xlsx"), inflateRaw);
  assert.deepEqual(book.sheets.map(s => s.name), ["People", "Totals & <Notes>", "Empty"]);
  const people = sheetTable(book, 0);
  assert.deepEqual(people.header.slice(0, 6), ["id", "name", "joined", "score", "active", "note"]);
  assert.equal(people.rows.length, 40);
  assert.deepEqual(people.rows[0].slice(0, 5), ["1", "Person 1", "2024-01-02", "1.25", "FALSE"]);
  assert.equal(people.rows[0][7], "=SUM(D2:D41)", "a formula with no stored result shows as the formula");
  assert.deepEqual(people.rows[2].slice(0, 6), ["3", "Person 3", "2024-01-04", "3.75", "FALSE", "multi\nline"]);
  assert.equal(people.truncated, false);
  assert.equal(people.firstRow, 1);

  const totals = sheetTable(book, 1);
  assert.deepEqual(totals.header, ["metric", "value", ""]);
  assert.deepEqual(totals.rows.slice(0, 4), [["count", "40"], ["ratio", "0.3"], ["when", "2026-12-11 09:30"], ["clock", "14:05"]]);
  assert.equal(totals.rows.length, 8, "blank rows keep later rows on their sheet row number");
  assert.deepEqual(totals.rows[4], []);
  assert.deepEqual(totals.rows[7], ["after a gap", "", "café ✓"]);

  assert.deepEqual(sheetTable(book, 2), { header: [], rows: [], truncated: false, wide: false, firstRow: 1 });
  const capped = sheetTable(book, 0, 10, 3);
  assert.equal(capped.rows.length, 10);
  assert.equal(capped.truncated, true);
  assert.equal(capped.wide, true);
  assert.equal(capped.header.length, 3);
});

test("a hand-built workbook covers inline strings, rich text, errors, booleans and cells without references", () => {
  const sheet = '<worksheet><sheetData>'
    + '<row r="3"><c r="B3" t="inlineStr"><is><t>inline &amp; text</t></is></c><c r="C3" t="s"><v>1</v></c><c r="D3" t="e"><v>#DIV/0!</v></c></row>'
    + '<row><c t="b"><v>1</v></c><c t="str"><v>formula text</v></c><c><v>1.0000000000000002</v></c><c s="1"><v>45000</v></c><c r="F4"/></row>'
    + '<row r="5"/></sheetData></worksheet>';
  const zip = makeZip([
    ["xl/workbook.xml", '<workbook xmlns:r="x"><workbookPr date1904="0"/><sheets><sheet name="One" sheetId="1" r:id="rId1"/><sheet name="Chart" sheetId="2" r:id="rId9"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Type="http://x/worksheet" Target="/xl/worksheets/s1.xml"/><Relationship Id="rId9" Type="http://x/chartsheet" Target="chartsheets/c.xml"/></Relationships>'],
    ["xl/sharedStrings.xml", '<sst><si><t>zero</t></si><si><r><t>rich </t></r><r><rPr><b/></rPr><t xml:space="preserve">text</t></r><rPh><t>ignored</t></rPh></si></sst>'],
    ["xl/styles.xml", '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>'],
    ["xl/worksheets/s1.xml", sheet],
  ]);
  const book = openWorkbook(zip, inflateRaw);
  assert.deepEqual(book.sheets.map(s => s.name), ["One"], "chart sheets are left out");
  const table = sheetTable(book, 0);
  assert.equal(table.firstRow, 3);
  assert.deepEqual(table.header, ["", "inline & text", "rich text", "#DIV/0!"]);
  assert.deepEqual(table.rows, [["TRUE", "formula text", "1", "2023-03-15"]]);
  assert.throws(() => openWorkbook(makeZip([["readme.txt", "x"]]), inflateRaw), { viewerMessage: "Not an Excel workbook, or the file is damaged" });
});

test("a Word document becomes Markdown with headings, emphasis, lists and tables", () => {
  const md = docxToMarkdown(fixture("report.docx"), inflateRaw);
  assert.equal(md, [
    "# Quarterly report", "# Summary",
    "Plain text with **bold** and *italic* words & \\<angle\\> marks, snake\\_case and 2 \\* 3.",
    "- First bullet\n- Second bullet", "1. Step one\n2. Step two", "## Numbers",
    "| Item | Qty | Price |\n| --- | --- | --- |\n| Widget | 4 | 9.50 |\n| Gadget \\| pipe | 2 | 20.00 |",
    "\\# not a heading", "Closing line with café ✓ 😀.",
  ].join("\n\n"));
});

test("a hand-built Word document covers links, nested tables, tracked changes, footnotes and line breaks", () => {
  const p = (inner, props = "") => "<w:p>" + (props ? "<w:pPr>" + props + "</w:pPr>" : "") + inner + "</w:p>";
  const r = (text, props = "") => "<w:r>" + (props ? "<w:rPr>" + props + "</w:rPr>" : "") + '<w:t xml:space="preserve">' + text + "</w:t></w:r>";
  const body = '<w:document xmlns:w="w" xmlns:r="r"><w:body>'
    + p(r("Chapter"), '<w:outlineLvl w:val="1"/>')
    + p(r("See ") + '<w:hyperlink r:id="rId5">' + r("the site") + "</w:hyperlink>" + r(" and ") + '<w:hyperlink w:anchor="top">' + r("top") + "</w:hyperlink>")
    + p(r("kept ") + "<w:del>" + '<w:r><w:delText>removed</w:delText></w:r>' + "</w:del><w:ins>" + r("added") + "</w:ins>")
    + p(r("off", '<w:b w:val="0"/>') + r(" both", "<w:b/><w:i/>") + r(" gone", "<w:strike/>"))
    + p('<w:r><w:t>line one</w:t><w:br/><w:t>line two</w:t><w:tab/><w:t>tabbed</w:t></w:r>')
    + p(r("noted") + '<w:r><w:footnoteReference w:id="2"/></w:r>')
    + p(r("level 0"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>')
    + p(r("level 1"), '<w:numPr><w:ilvl w:val="1"/><w:numId w:val="7"/></w:numPr>')
    + p(r("again 0"), '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>')
    + "<w:tbl><w:tr><w:tc>" + p(r("outer")) + "<w:tbl><w:tr><w:tc>" + p(r("inner")) + "</w:tc></w:tr></w:tbl></w:tc><w:tc>" + p(r("right")) + "</w:tc></w:tr></w:tbl>"
    + p("") + "<w:sectPr/></w:body></w:document>";
  const zip = makeZip([
    ["word/document.xml", body],
    ["word/_rels/document.xml.rels", '<Relationships><Relationship Id="rId5" Type="x/hyperlink" Target="https://example.com/a (b)" TargetMode="External"/></Relationships>'],
    ["word/numbering.xml", '<w:numbering><w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="7"><w:abstractNumId w:val="3"/></w:num></w:numbering>'],
    ["word/footnotes.xml", '<w:footnotes><w:footnote w:type="separator" w:id="0"><w:p><w:r><w:t>sep</w:t></w:r></w:p></w:footnote><w:footnote w:id="2">' + p(r("The note.")) + "</w:footnote></w:footnotes>"],
  ]);
  assert.equal(docxToMarkdown(zip, inflateRaw), [
    "## Chapter",
    "See [the site](https://example.com/a%20%28b%29) and [top](#top)",
    "kept added",
    "off ***both*** ~~gone~~",
    "line one  \nline two\ttabbed",
    "noted[^2]",
    "1. level 0\n   - level 1\n2. again 0",
    "| outer inner | right |\n| --- | --- |",
    "[^2]: The note.",
  ].join("\n\n"));
  assert.throws(() => docxToMarkdown(makeZip([["x.txt", "x"]]), inflateRaw), { viewerMessage: "Not a Word document, or the file is damaged" });
});

test("a presentation becomes one Markdown section per slide, with tables and notes", () => {
  const md = pptxToMarkdown(fixture("deck.pptx"), inflateRaw);
  assert.equal(md, [
    "## 1 · Deck title\n\nSubtitle line",
    "## 2 · Agenda\n\n- Point one\n- Point two\n  - Nested point\n\n> **Notes:** Speaker note here",
    "## 3 · Numbers\n\n| Item | Qty |\n| --- | --- |\n| Widget | 4 |",
    "## 4\n\n*No text on this slide*",
  ].join("\n\n---\n\n"));
  assert.throws(() => pptxToMarkdown(makeZip([["x.txt", "x"]]), inflateRaw), { viewerMessage: "Not a PowerPoint file, or the file is damaged" });
});

test("image headers give the format and pixel size", () => {
  const sizes = {
    "photo.png": ["PNG", 48, 30], "photo.jpg": ["JPEG", 48, 30], "photo.gif": ["GIF", 48, 30], "photo.webp": ["WebP", 48, 30],
    "photo-lossless.webp": ["WebP", 48, 30], "photo.bmp": ["BMP", 48, 30], "icon.ico": ["ICO", 32, 32], "photo.tiff": ["TIFF", 48, 30],
    "photo.avif": ["AVIF", 48, 30], "logo.svg": ["SVG", 120, 80],
  };
  for (const [name, [format, width, height]] of Object.entries(sizes)) assert.deepEqual(imageInfo(fixture(name), name), { format, width, height }, name);
  assert.equal(imageInfo(bytes("plain text"), "note.png"), null, "the header decides, not the name");
  assert.equal(imageInfo(new Uint8Array(0), "empty.png"), null);
  assert.deepEqual(imageInfo(fixture("photo.jpg").subarray(0, 20), "cut.jpg"), { format: "JPEG" });
});

test("SVG size comes from width, height or the viewBox", () => {
  assert.deepEqual(svgSize('<svg viewBox="0 0 300 150">'), { width: 300, height: 150 });
  assert.deepEqual(svgSize('<svg width="2in" height="1in">'), { width: 192, height: 96 });
  assert.deepEqual(svgSize('<svg height="50" viewBox="0 0 400 200">'), { width: 100, height: 50 });
  assert.deepEqual(svgSize('<svg width="100%" height="100%">'), {});
  assert.deepEqual(svgSize("<html>"), {});
});

test("an image fits its space without being scaled up", () => {
  assert.deepEqual(fitBox(3000, 1800, 600, 400), { width: 600, height: 360 });
  assert.deepEqual(fitBox(100, 1000, 600, 400), { width: 40, height: 400 });
  assert.deepEqual(fitBox(16, 16, 600, 400), { width: 16, height: 16 });
  assert.deepEqual(fitBox(undefined, undefined, 600.5, 400.5), { width: 600, height: 400 });
  assert.deepEqual(fitBox(5000, 1, 100, 100), { width: 100, height: 1 });
});

test("pdfinfo output gives page count and page size", () => {
  const out = "Title:           Paper\nEncrypted:       no\nPages:           12\nPage size:       612 x 792 pts (letter)\nPage rot:        0\nFile size:       4745 bytes\n";
  assert.deepEqual(parsePdfInfo(out), { pages: 12, width: 612, height: 792, title: "Paper", encrypted: false });
  assert.deepEqual(parsePdfInfo("Pages: 1\nPage size: 595.276 x 841.89 pts (A4)\nPage rot: 90\nEncrypted: yes (print:yes)\n"),
    { pages: 1, width: 841.89, height: 595.276, title: "", encrypted: true });
  assert.equal(parsePdfInfo("").pages, 0);
});

test("ICO icons convert to PNG, from a PNG entry or a bitmap entry with a mask", () => {
  const deflate = (u8) => new Uint8Array(zlib.deflateSync(u8));
  const fromPng = icoToPng(fixture("icon.ico"), deflate);
  assert.deepEqual([fromPng.width, fromPng.height], [32, 32]);
  assert.deepEqual(imageInfo(fromPng.bytes, "x.png"), { format: "PNG", width: 32, height: 32 });
  assert.equal(fromPng.bytes.byteOffset, 0, "the PNG is its own buffer");
  assert.equal(fromPng.bytes.buffer.byteLength, fromPng.bytes.length);
  // A 2 × 2 24-bit bitmap: bottom row red, blue; top row green, white; the white pixel is masked out.
  const dib = new Uint8Array(40 + 8 * 2 + 4 * 2);
  const dv = new DataView(dib.buffer);
  dv.setUint32(0, 40, true); dv.setInt32(4, 2, true); dv.setInt32(8, 4, true); dv.setUint16(12, 1, true); dv.setUint16(14, 24, true);
  dib.set([0, 0, 255, 255, 0, 0], 40);
  dib.set([0, 255, 0, 255, 255, 255], 48);
  dib.set([0x00], 56);
  dib.set([0x40], 60);
  const ico = new Uint8Array(6 + 16 + dib.length);
  const iv = new DataView(ico.buffer);
  iv.setUint16(2, 1, true); iv.setUint16(4, 1, true);
  ico.set([2, 2], 6); iv.setUint16(12, 24, true); iv.setUint32(14, dib.length, true); iv.setUint32(18, 22, true);
  ico.set(dib, 22);
  const out = icoToPng(ico, deflate);
  assert.deepEqual([out.width, out.height], [2, 2]);
  const png = out.bytes;
  assert.deepEqual(imageInfo(png, "x.png"), { format: "PNG", width: 2, height: 2 });
  const raw = new Uint8Array(zlib.inflateSync(png.subarray(41, png.length - 12 - 4)));
  assert.deepEqual([...raw], [0, 0, 255, 0, 255, 255, 255, 255, 0, 0, 255, 0, 0, 255, 0, 0, 255, 255]);
  assert.equal(icoToPng(bytes("not an icon"), deflate), null);
});
