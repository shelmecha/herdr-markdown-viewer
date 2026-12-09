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

test("Files rows copy on right-click and folder or Space visits clear the confirmation", () => {
  const files = fs.readFileSync(path.resolve(__dirname, "..", "mods/files-editor/main.js"), "utf8");
  const row = files.match(/^  row\([\s\S]*?^  \}/m)?.[0] ?? "";
  const copy = files.match(/^  copyPath\([\s\S]*?^  \}/m)?.[0] ?? "";
  const refresh = files.match(/^  refresh\([\s\S]*?^  \}/m)?.[0] ?? "";
  const visit = refresh.match(/^    if \(visiting\) \{[\s\S]*?^    \}/m)?.[0] ?? "";
  const toggleFav = files.match(/^  toggleFav\([\s\S]*?^  \}/m)?.[0] ?? "";
  const crumbs = files.match(/^  breadcrumbsBar\([\s\S]*?^  \}/m)?.[0] ?? "";
  const addMenu = files.match(/^  addMenu\([\s\S]*?^  \}/m)?.[0] ?? "";
  const render = files.match(/^  render\([\s\S]*?^  \}/m)?.[0] ?? "";
  assert.match(row, /\.on_mouse_down\("right", \(_e, cx\) => \{\s*cx\.stop_propagation\(\);\s*this\.copyPath\(id, path, on, cx, windows\);/);
  assert.match(copy, /cx\.write_to_clipboard\(text\)/);
  assert.match(visit, /this\.copiedId = null;\s*this\.copiedStamp\+\+;/);
  assert.match(toggleFav, /if \(this\.copiedId\?\.startsWith\("fav-file-"\)\) \{\s*this\.copiedId = null;\s*this\.copiedStamp\+\+;/);
  assert.equal((crumbs.match(/\.on_mouse_down\("right", \(_e, cx\) => \{\s*cx\.stop_propagation\(\);\s*this\.copyPath\(`files-crumb-\$\{i\}`/g) ?? []).length, 2);
  assert.match(addMenu, /this\.toggleFav\(space, \{ path: root, dir: true, on, windows: win \}, cx\)/);
  assert.match(render, /this\.copiedId\?\.startsWith\("files-crumb-"\)/);
});
