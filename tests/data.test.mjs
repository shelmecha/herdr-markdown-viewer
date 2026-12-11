import test from "node:test";
import assert from "node:assert/strict";
import {
  dataKind, splitJsonlLines, parseRecord, summarizeRecord, prettyJson,
  parseDelimited, parseDelimitedPage, notebookToMarkdown, filterRecords, stripBom,
} from "../mods/file-viewer/data.js";

test("data kinds follow the final extension, case independently", () => {
  for (const [kind, extensions] of Object.entries({
    jsonl: ["jsonl", "ndjson"], json: ["json", "geojson", "topojson", "jsonld", "har", "webmanifest", "map"],
    table: ["csv", "tsv", "tab", "psv"], notebook: ["ipynb"], svg: ["svg"],
  })) {
    for (const ext of extensions) assert.equal(dataKind("fixtures/file." + ext.toUpperCase()), kind);
  }
  for (const path of [null, "json", "table.csv.js", "data.json/f", ".mdc"]) assert.equal(dataKind(path), null);
});

test("JSONL preserves physical lines and raw content through blank lines, filtering and parse failures", () => {
  const lines = splitJsonlLines('  {"msg":"Alpha"}\r\n \r\n broken alpha \r\nnull\r\n', 1001);
  assert.deepEqual(lines.map(x => x.line), [1001, 1003, 1004]);
  assert.equal(lines[1].raw, " broken alpha ");
  assert.deepEqual(filterRecords(lines, "ALPHA"), [0, 1]);
  assert.deepEqual(filterRecords(lines, ""), [0, 1, 2]);
  assert.deepEqual(filterRecords(lines, "missing"), []);
  assert.deepEqual(splitJsonlLines("\r\n \t"), []);
  assert.equal(splitJsonlLines("42")[0].line, 1);
  assert.deepEqual(parseRecord("null"), { ok: true, value: null });
  assert.equal(parseRecord(lines[1].raw).ok, false);
  assert.ok(parseRecord(lines[1].raw).error);
});

test("record summaries prefer transcript text, distinct roles and meaningful tool labels", () => {
  const parts = [{ type: "tool_use", name: "Bash" }, { type: "text", text: "  sample\n text " }];
  assert.deepEqual(summarizeRecord({ type: "message", message: { role: "assistant", content: parts }, input: "later" }),
    { label: "message · assistant", time: "", preview: "sample text" });
  assert.equal(summarizeRecord({ type: "user", message: { role: "user", content: parts.slice(0, 1) } }).preview, "tool_use: Bash");
  assert.equal(summarizeRecord({ type: "user", message: { role: "user" } }).label, "user");
  assert.equal(summarizeRecord({ content: "", prompt: "test", completion: "later" }).preview, "test");
  for (const key of ["type", "role", "event", "level", "kind", "name", "op"]) assert.equal(summarizeRecord({ [key]: key }).label, key);
  for (const [v, type] of [[null, "null"], [[], "array"], [12, "number"], ["s", "string"], [true, "boolean"]])
    assert.equal(summarizeRecord(v).label, type);
  assert.equal(summarizeRecord({ k: 4 }).preview, '{"k":4}');
  assert.equal(summarizeRecord({ message: "x".repeat(250) }).preview, "x".repeat(200));
});

test("local times agree across epoch seconds, milliseconds and ISO input", () => {
  const date = new Date(1700000000000);
  const expected = [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
  for (const [key, value] of Object.entries({ timestamp: date.toISOString(), ts: +date / 1000, time: +date,
    created_at: date.toISOString(), createdAt: +date, date: +date / 1000 })) {
    assert.equal(summarizeRecord({ [key]: value }).time, expected);
  }
  assert.equal(summarizeRecord({ time: "unknown" }).time, "");
});

test("pretty JSON indents valid input and returns null for malformed documents", () => {
  assert.equal(prettyJson('{"a":[1]}'), '{\n  "a": [\n    1\n  ]\n}');
  assert.equal(prettyJson("{"), null);
  assert.equal(prettyJson("null"), "null");
});

test("delimiter detection ignores quoted separators, doubled quotes and quoted physical newlines", () => {
  for (const separator of [",", ";", "|", "\t"]) {
    const result = parseDelimited(['"a,;|"', "items"].join(separator) + "\r\n"
      + ['"multi\r\nline ""one"""', ""].join(separator) + "\r\n");
    assert.deepEqual(result, { header: ["a,;|", "items"], rows: [['multi\r\nline "one"', ""]], delimiter: separator, truncated: false });
  }
  assert.deepEqual(parseDelimited("a,b\tc\nx,y\tz", { delimiter: "\t" }).header, ["a,b", "c"]);
  assert.deepEqual(parseDelimited("").header, []);
  assert.deepEqual(parseDelimited("x,y\n1,2\n").rows, [["1", "2"]]);
});

test("CSV row cap counts data rows only and ignores a terminal line break", () => {
  const exact = "field\n" + "value\n".repeat(5000);
  assert.equal(parseDelimited(exact).truncated, false);
  const overflow = parseDelimited(exact + "last");
  assert.equal(overflow.rows.length, 5000);
  assert.equal(overflow.truncated, true);
});

test("notebooks preserve markdown, fence embedded backticks and bound rich outputs", () => {
  const tick = String.fromCharCode(96);
  const result = notebookToMarkdown(JSON.stringify({
    metadata: { kernelspec: { language: "r" } },
    cells: [{ cell_type: "markdown", source: ["## Sample"] }, { cell_type: "code", source: [tick.repeat(4), "\n"], outputs: [
      { output_type: "stream", text: ["line\n".repeat(43)] },
      { data: { "text/plain": ["42"], "text/html": "<script>never</script>", "image/png": "unused" } },
      { output_type: "error", ename: "SampleError", evalue: "message" },
    ] }],
  }));
  assert.ok(result.startsWith("## Sample\n\n" + tick.repeat(5) + "r\n" + tick.repeat(4) + "\n" + tick.repeat(5)));
  assert.ok(result.includes("line\n".repeat(40) + "… (3 more lines)"));
  assert.ok(result.includes(tick.repeat(3) + "text\n42\n" + tick.repeat(3)));
  assert.match(result, /SampleError: message/);
  assert.match(result, /\*Image output omitted\.\*/);
  assert.match(result, /\*HTML output omitted\.\*/);
  assert.ok(!result.includes("<script>"));
  const code = { cells: [{ cell_type: "code", source: "sample" }] };
  assert.ok(notebookToMarkdown(JSON.stringify(code)).includes("python\nsample"));
  code.metadata = { language_info: { name: "julia" }, kernelspec: { language: "r" } };
  assert.ok(notebookToMarkdown(JSON.stringify(code)).includes("julia\nsample"));
  assert.equal(notebookToMarkdown('{"cells":[]}'), "");
  for (const bad of ["false", "{}", "bad"]) assert.equal(notebookToMarkdown(bad), null);
});

test("a byte order mark does not break JSON Lines, JSON, notebooks, or the table header", () => {
  const bom = "\uFEFF";
  assert.equal(stripBom(bom + "a"), "a");
  assert.equal(stripBom("a"), "a");
  const lines = splitJsonlLines(bom + '{"a":1}\n{"b":2}\n');
  assert.equal(lines[0].raw, '{"a":1}');
  assert.equal(parseRecord(lines[0].raw).ok, true);
  assert.equal(prettyJson(bom + '{"a":1}'), '{\n  "a": 1\n}');
  assert.equal(notebookToMarkdown(bom + '{"cells":[{"cell_type":"markdown","source":["# T"]}]}'), "# T");
  assert.deepEqual(parseDelimited(bom + "id,name\n1,A\n").header, ["id", "name"]);
});

test("a quoted row that crosses a page boundary is held back and joined on the next page", () => {
  const first = 'id,note\n1,plain\n2,"start\n';
  const second = 'end",z\n3,last\n';
  const one = parseDelimitedPage(first, { more: true });
  assert.deepEqual(one.header, ["id", "note"]);
  assert.deepEqual(one.rows, [["1", "plain"]]);
  assert.equal(one.next.pending, '2,"start\n');
  const two = parseDelimitedPage(second, { cursor: { header: one.header, delimiter: one.delimiter, pending: one.next.pending, offset: 0 } });
  assert.deepEqual(two.header, ["id", "note"]);
  assert.deepEqual(two.rows, [["2", "start\nend", "z"], ["3", "last"]]);
  // Without the carry the last page still shows every line, and a complete page holds nothing back.
  assert.equal(parseDelimitedPage("id,note\n1,a\n", { more: true }).next.pending, "");
  assert.equal(parseDelimitedPage(first, { more: false }).rows.length, 2);
});

test("parseTablePage joins a row cut by a page boundary and keeps row numbers continuous", async () => {
  const { parseTablePage } = await import("../mods/file-viewer/data.js");
  // 9 physical lines in pages of 3: the row with id 2 spans lines 3 and 4.
  const lines = ["id,name", "1,Ana", '2,"two', 'lines"', "3,Cy", "4,Di", "5,Ed", "6,Flo", "7,Gus"];
  const pageText = (first, last) => lines.slice(first - 1, last).join("\n") + "\n";
  const one = parseTablePage(pageText(1, 3), { first: 1, more: true });
  assert.deepEqual(one.rows, [["1", "Ana"]]);
  assert.equal(one.before, 0);
  assert.deepEqual(one.next, { pending: '2,"two\n', rows: 1, header: ["id", "name"] });
  const head = { header: one.header, delimiter: one.delimiter };
  const two = parseTablePage(pageText(4, 6), { first: 4, more: true, head, held: one.next });
  assert.deepEqual(two.header, ["id", "name"]);
  assert.deepEqual(two.rows, [["2", "two\nlines"], ["3", "Cy"], ["4", "Di"]]);
  assert.equal(two.before, 1);
  const three = parseTablePage(pageText(7, 9), { first: 7, more: false, head, held: two.next });
  assert.deepEqual(three.rows, [["5", "Ed"], ["6", "Flo"], ["7", "Gus"]]);
  // Row numbers follow rows (id 5 is row 5), not physical lines (line 7 would give 6).
  assert.equal(three.before, 4);
  assert.equal(three.next, null);
  // With nothing held (page opened without the page before it), numbers fall back to the line count.
  assert.equal(parseTablePage(pageText(7, 9), { first: 7, head }).before, 5);
});

test("parseTablePage keeps a quoted header that crosses a page boundary as the header", async () => {
  const { parseTablePage } = await import("../mods/file-viewer/data.js");
  const one = parseTablePage('"id\n', { first: 1, more: true });
  assert.equal(one.head.header, null);
  assert.deepEqual(one.rows, []);
  const two = parseTablePage('x",name\n', { first: 2, more: true, head: one.head, held: one.next });
  assert.deepEqual(two.header, ["id\nx", "name"]);
  assert.deepEqual(two.head.header, ["id\nx", "name"]);
  assert.deepEqual(two.rows, []);
  const three = parseTablePage("1,Ana\n", { first: 3, head: two.head, held: two.next });
  assert.deepEqual(three.header, ["id\nx", "name"]);
  assert.deepEqual(three.rows, [["1", "Ana"]]);
  assert.equal(three.before, 0);
  // Back to page 2 after the header is known: the held state still says the header was open there.
  const again = parseTablePage('x",name\n', { first: 2, more: true, head: two.head, held: one.next });
  assert.deepEqual(again.header, ["id\nx", "name"]);
  assert.deepEqual(again.rows, []);
  assert.deepEqual(again.next, two.next);
});
