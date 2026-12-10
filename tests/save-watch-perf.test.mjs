import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normSlash,
  normKey,
  restoreEol,
  detectEol,
  parseMarkdownBlocks,
  stripExtendedComments,
  extractFootnoteDefinitions,
  transformExtendedMarkdown,
} from "../mods/file-viewer/markdown.js";
import { extractLinkDefinitions } from "../mods/file-viewer/mermaid.js";
import { normSlash as favNormSlash, favItemKey } from "../mods/files-editor/favorites.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const viewerSrc = fs.readFileSync(path.resolve(__dirname, "..", "mods/file-viewer/main.js"), "utf8");
const filesSrc = fs.readFileSync(path.resolve(__dirname, "..", "mods/files-editor/main.js"), "utf8");

test("normSlash and normKey strip Windows \\\\?\\ and \\\\?\\UNC\\ prefixes and trailing slashes", () => {
  assert.equal(normSlash("\\\\?\\C:\\Users\\alice\\note.md"), "C:/Users/alice/note.md");
  assert.equal(normSlash("\\\\?\\UNC\\srv\\share\\dir\\note.md"), "//srv/share/dir/note.md");
  assert.equal(normKey("\\\\?\\C:\\Users\\alice\\"), "c:/users/alice");
  assert.equal(normKey("C:/Users/alice/"), "c:/users/alice");
  assert.equal(normKey("C:/"), "c:/");
  assert.equal(favNormSlash("\\\\?\\C:\\Repo\\docs\\"), "C:/Repo/docs");
  assert.equal(favItemKey("\\\\?\\C:\\Repo\\a.md", null, { windows: true }), "|c:/repo/a.md");
});

test("restoreEol normalizes pasted CRLF before re-applying CRLF, LF, or mixed endings", () => {
  assert.equal(restoreEol("line1\r\nline2\r\n", "\r\n"), "line1\r\nline2\r\n");
  assert.equal(restoreEol("line1\r\nline2\n", "\n"), "line1\nline2\n");
  const mixedSpec = detectEol("a\r\nb\nc\r\n");
  assert.equal(restoreEol("a\r\nb\r\nc\r\n", mixedSpec), "a\r\nb\nc\r\n");
});

test("fast paths match full parsing for comments, footnotes, link definitions, and extended markdown", () => {
  const plain = "# Heading\n\nRegular paragraph with $500 and [link](https://example.com).\n";
  assert.equal(stripExtendedComments(plain), plain);
  assert.equal(extractLinkDefinitions(plain), "");
  assert.equal(extractFootnoteDefinitions(plain).size, 0);
  assert.equal(transformExtendedMarkdown(plain, { footnotes: new Map() }), plain);

  const withFn = "Body[^1] and [^a].\n\n[^1]: First note\n\n> [!note]\n> Nested[^a]\n>\n> [^a]: Second note\n";
  const doc = parseMarkdownBlocks(withFn);
  const fnSlow = extractFootnoteDefinitions(withFn);
  const fnFast = extractFootnoteDefinitions(withFn, { commentsStripped: true, parsedDoc: doc });
  assert.deepEqual([...fnFast.entries()], [...fnSlow.entries()]);
});

test("large ~50KB markdown with unclosed $$ and currency parses and prepares within budget", () => {
  const section = "## Section Heading\n\nBase ($550/week, $2,383/mo) and **bold** text.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n";
  const big = "$$\nunclosed math opener\n\n" + section.repeat(450);
  assert.ok(big.length > 45000);
  const t0 = performance.now();
  const doc = parseMarkdownBlocks(big);
  const linkDefs = extractLinkDefinitions(big);
  const footnotes = extractFootnoteDefinitions(big, { commentsStripped: true, parsedDoc: doc });
  for (const b of doc.blocks) transformExtendedMarkdown(b.raw, { footnotes });
  const elapsed = performance.now() - t0;
  assert.ok(doc.blocks.length > 800);
  assert.equal(linkDefs, "");
  assert.ok(elapsed < 250, `Expected <250ms in Node, took ${elapsed.toFixed(1)}ms`);
});

test("viewer and files-editor implement focus handle, batched disk watch, conflict recovery, and async Mermaid", () => {
  assert.match(viewerSrc, /this\.focusHandle = typeof cx\?\.focus_handle === "function" \? cx\.focus_handle\(\) : null/);
  assert.match(viewerSrc, /\.track_focus\(this\.focusHandle\)/);
  assert.match(viewerSrc, /const pendingPaths = new Set\(\)/);
  assert.match(viewerSrc, /applyExternalDiskSnapshot\(/);
  assert.match(viewerSrc, /id\("viewer-conflict-overwrite"\)/);
  assert.match(viewerSrc, /expectedOverride/);
  assert.match(viewerSrc, /getBlockView\(presentation, block, idx\)/);
  assert.match(viewerSrc, /status: "compiling"/);
  assert.match(filesSrc, /k\.includes\(`\|\$\{prefix\}`\)/);
});
