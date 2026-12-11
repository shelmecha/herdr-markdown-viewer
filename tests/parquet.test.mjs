import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { formatCell, openParquet, snappyUncompress } from "../mods/file-viewer/parquet.js";

const dir = new URL("./fixtures/parquet/", import.meta.url);
const expected = JSON.parse(readFileSync(new URL("expected.json", dir), "utf8"));
const codecs = { gzip: gunzipSync, zstd: zstdDecompressSync };
const fixture = name => readFileSync(new URL(name + ".parquet", dir));

for (const [name, truth] of Object.entries(expected)) {
  test(name + " matches PyArrow", () => {
    const bytes = fixture(name);
    assert.ok(bytes.length <= 40_000);
    const parquet = openParquet(bytes, codecs);
    assert.equal(parquet.numRows, truth.rows.length);
    assert.equal(parquet.createdBy, truth.createdBy);
    assert.deepEqual(parquet.columns.map(column => column.name), truth.columns);
    assert.deepEqual(parquet.rowGroups.map(group => group.numRows), truth.rowGroups);
    const windows = [
      [0, 5], [Math.max(0, (truth.rowGroups[0] ?? 0) - 3), 8],
      [Math.max(0, parquet.numRows - 7), 7], [0, parquet.numRows],
      [parquet.numRows, 10], [Math.max(0, parquet.numRows - 2), 10],
    ];
    for (const [start, count] of windows) {
      assert.deepEqual(parquet.readRows(start, count), truth.rows.slice(start, start + count),
        `window (${start}, ${count})`);
    }
  });
}

test("maps logical display types and formats table cells", () => {
  const types = name => openParquet(fixture(name)).columns.map(column => column.type);
  assert.deepEqual(types("chat-nested"), ["int32", "list<struct>", "list<string>", "struct", "map"]);
  assert.deepEqual(types("flat-snappy"),
    ["int64", "string", "double", "bool", "string", "int32", "timestamp", "date"]);
  assert.equal(types("types")[0], "decimal(10,2)");
  for (const [value, text] of [[null, ""], [undefined, ""], ["café", "café"], [0, "0"],
    [false, "false"], [[1, null], "[1,null]"], [{ x: "✓" }, '{"x":"✓"}']]) {
    assert.equal(formatCell(value), text);
  }
});

test("honors a typed array's byte offset", () => {
  const source = fixture("flat-snappy");
  const padded = new Uint8Array(source.length + 23);
  padded.set(source, 17);
  assert.deepEqual(openParquet(padded.subarray(17, 17 + source.length)).readRows(117, 8),
    expected["flat-snappy"].rows.slice(117, 125));
});

test("reads windows ending inside a v1 row that spans two pages", () => {
  const parquet = openParquet(fixture("legacy-list"));
  assert.deepEqual(parquet.columns, [{ name: "items", type: "list<int32>" }]);
  assert.deepEqual(parquet.readRows(7, 1), [[[7, 8]]]);
  assert.deepEqual(parquet.readRows(0, 2), [[null], [[]]]);
});

test("reports wrong magic, encrypted files, and truncated footers", () => {
  const source = fixture("flat-none");
  assert.throws(() => openParquet(Uint8Array.of(0, 0, 0, 0)), { message: "Not a Parquet file" });
  assert.throws(() => openParquet(Uint8Array.of(80, 65, 82, 69)),
    { message: "Encrypted Parquet files are not supported" });
  assert.throws(() => openParquet(source.subarray(0, -30)), { message: "Parquet footer is damaged" });
});

test("reports omitted decompressors", () => {
  assert.throws(() => openParquet(fixture("flat-zstd")).readRows(0, 1),
    { message: "Unsupported compression: ZSTD" });
  assert.throws(() => openParquet(fixture("flat-gzip")).readRows(0, 1),
    { message: "Unsupported compression: GZIP" });
});

test("decodes a PyArrow Snappy block and rejects a truncated copy", () => {
  const block = readFileSync(new URL("snappy-block.bin", dir));
  const sample = new Uint8Array([
    ...new TextEncoder().encode("row 12 / ".repeat(512)),
    ...Array.from({ length: 768 }, (_, index) => index & 255),
    ...new Uint8Array(257).fill(33),
  ]);
  assert.deepEqual(snappyUncompress(block), sample);
  assert.throws(() => snappyUncompress(block.subarray(0, -1)), Error);
});

test("skips dictionary and early data pages for a late plain row", () => {
  let inflated = 0;
  const parquet = openParquet(fixture("small-pages"), { gzip(bytes) {
    inflated++;
    return gunzipSync(bytes);
  } });
  const truth = expected["small-pages"].rows;
  assert.deepEqual(parquet.readRows(199, 1), truth.slice(199, 200));
  assert.equal(inflated, 2, "only the two intersecting column pages need decompression");
  inflated = 0;
  assert.deepEqual(parquet.readRows(0, 200), truth.slice(0, 200));
  assert.ok(inflated > 10, "the first group contains many compressed pages");
});

test("uses only QuickJS-compatible primitives", () => {
  const source = readFileSync(new URL("../mods/file-viewer/parquet.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /TextDecoder|TextEncoder|Buffer|require\s*\(|from\s+["']node:|^\s*import\b/m);
});

test("reads 200 flat Snappy rows in under 50 ms", t => {
  const parquet = openParquet(fixture("flat-snappy"));
  const start = performance.now();
  const rows = parquet.readRows(0, 200);
  const elapsed = performance.now() - start;
  t.diagnostic(`flat-snappy readRows(0, 200): ${elapsed.toFixed(2)} ms`);
  assert.deepEqual(rows, expected["flat-snappy"].rows.slice(0, 200));
  assert.ok(elapsed < 50, `${elapsed.toFixed(2)} ms exceeds the 50 ms limit`);
});
