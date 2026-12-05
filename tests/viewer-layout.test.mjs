import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(__dirname, "..", "mods/file-viewer/main.js"), "utf8");

// h_flex() centers children on the cross axis. The row that holds the Markdown pane beside the
// outline must stretch them, or Source/Visual/Preview collapse to content height mid-viewer.
test("viewer body row stretches the main pane to full height", () => {
  const row = src.match(/h_flex\(\)\.id\("viewer-body-row"\)[^\n]*/);
  assert.ok(row, "viewer-body-row not found in mods/file-viewer/main.js");
  assert.match(row[0], /\.items_stretch\(\)/, "viewer-body-row must call items_stretch()");
  assert.match(row[0], /\.flex_1\(\)/);
  assert.match(row[0], /\.min_h\(0\)/);
});
