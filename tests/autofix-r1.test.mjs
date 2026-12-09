import test from "node:test";
import assert from "node:assert/strict";
import {
  extractMermaidSource,
  extractLinkDefinitions,
  withLinkDefs,
  toggleBoundedSet,
  normalizeMarkersForUsvg,
  deriveMermaidPalette,
  compileMermaidSvg,
} from "../mods/file-viewer/mermaid.js";
import { parseOpenCommandArg } from "../mods/file-viewer/markdown.js";
import { readFileSync } from "node:fs";

const PAL = deriveMermaidPalette({ raised: "#1b1d27", foreground: "#e6e8ef", accent: "#7aa2f7" }, true);

test("1. bidirectional start marker is not double-flipped", () => {
  const r = compileMermaidSvg("flowchart LR\n  A <--> B", PAL);
  assert.equal(r.ok, true);
  const id = /marker-start="url\(#([^")]+)\)"/.exec(r.svg)[1];
  assert.equal(id, "arrowhead-start");
  const marker = new RegExp(`<marker[^>]*id="${id}"[^>]*>([\\s\\S]*?)</marker>`).exec(r.svg);
  assert.match(marker[1], /points="8 0, 0 2\.5, 8 5"/);
  assert.ok(!/-start-start/.test(r.svg));
});

test("1. auto-start-reverse markers flip exactly once", () => {
  const svg = '<svg><defs><marker id="ah" markerWidth="8" markerHeight="5" refX="7" refY="2.5" orient="auto-start-reverse"><polygon points="0 0, 8 2.5, 0 5"/></marker></defs><path marker-start="url(#ah)" marker-end="url(#ah)"/></svg>';
  const out = normalizeMarkersForUsvg(svg);
  assert.ok(!out.includes("auto-start-reverse"));
  assert.match(out, /marker-start="url\(#ah-start\)"/);
  assert.match(out, /marker-end="url\(#ah\)"/);
  const m = /<marker[^>]*id="ah-start"[^>]*refX="1"[^>]*>\s*<polygon points="8 0, 0 2\.5, 8 5"/.exec(out);
  assert.ok(m, out);
});

test("2. literal label text and data-label are protected", () => {
  const src = [
    "flowchart TD",
    '  A["var(--bg)"] --> B["color-mix(in srgb, #fff 10%, #000)"]',
    '  B --> C["@import url(x); hi"]',
    '  C --> D["svg { /* keep */ }"]',
  ].join("\n");
  const r = compileMermaidSvg(src, PAL);
  assert.equal(r.ok, true, r.reason);
  const texts = (r.svg.match(/<text\b[\s\S]*?<\/text>/g) ?? []).join("\n");
  for (const lit of ["var(--bg)", "color-mix(in srgb, #fff 10%, #000)", "@import url(x); hi", "svg { /* keep */ }"]) {
    assert.ok(texts.includes(lit), `missing label ${lit}`);
  }
  const outside = r.svg.replace(/<text\b[\s\S]*?<\/text>/g, "");
  assert.ok(!outside.includes("var(--"));
  assert.ok(!outside.includes("color-mix("));
  assert.ok(!/data-label=/.test(r.svg));
  assert.ok(!r.svg.includes("\x00"));
});

test("3. fence de-indent per CommonMark", () => {
  assert.equal(extractMermaidSource("  ```mermaid\n  graph TD\n    A-->B\n  ```"), "graph TD\n    A-->B".replace("    A", "  A"));
  assert.equal(extractMermaidSource(" ```mermaid\n graph TD\n   A-->B\n ```"), "graph TD\n  A-->B");
  assert.equal(extractMermaidSource("```mermaid\n  graph TD\n```"), "graph TD");
});

test("4. strict link definitions", () => {
  assert.equal(extractLinkDefinitions("[Note]: this is important"), "");
  assert.equal(extractLinkDefinitions("Hello\n[ref]: https://x.com"), "");
  assert.equal(extractLinkDefinitions('[ref]: https://x.com "Title"'), '[ref]: https://x.com "Title"');
  assert.equal(extractLinkDefinitions("[ref]: <https://x.com/a b>"), "[ref]: <https://x.com/a b>");
  assert.equal(extractLinkDefinitions("[a]: https://a.com\n[b]: https://b.com"), "[a]: https://a.com\n[b]: https://b.com");
  assert.equal(extractLinkDefinitions("# H\n[a]: https://a.com\n\ntext\n\n---\n[b]: https://b.com"), "[a]: https://a.com\n[b]: https://b.com");
  assert.equal(extractLinkDefinitions("Title\n=====\n[a]: https://a.com"), "[a]: https://a.com");
});

test("4. withLinkDefs", () => {
  assert.equal(withLinkDefs("plain", "[a]: u"), "plain");
  assert.equal(withLinkDefs("[x][a]", ""), "[x][a]");
  assert.equal(withLinkDefs("[x][a]", "[a]: u"), "[x][a]\n\n[a]: u");
});

test("5/6. toggleBoundedSet toggles and evicts oldest", () => {
  const s = new Set();
  toggleBoundedSet(s, "a"); assert.ok(s.has("a"));
  toggleBoundedSet(s, "a"); assert.ok(!s.has("a"));
  for (let i = 0; i < 10; i++) toggleBoundedSet(s, "k" + i, 4);
  assert.deepEqual([...s], ["k6", "k7", "k8", "k9"]);
});

test("7. parseOpenCommandArg", () => {
  assert.deepEqual(parseOpenCommandArg("D:/a.md#intro", { windows: true }), { root: "D:/", path: "a.md", anchor: "intro" });
  assert.deepEqual(parseOpenCommandArg("docs/guide.md:12:4#setup", { fallbackRoot: "D:/proj", windows: true }), { root: "D:/proj", path: "docs/guide.md", anchor: "setup" });
  assert.deepEqual(parseOpenCommandArg("~/notes.md#todo", { homeDir: "/home/me" }), { root: "/home/me", path: "notes.md", anchor: "todo" });
  assert.deepEqual(parseOpenCommandArg("\\\\srv\\share\\doc.md", { windows: true }), { root: "//srv/share", path: "doc.md" });
  assert.deepEqual(parseOpenCommandArg("/etc/hosts"), { root: "/etc", path: "hosts" });
  assert.deepEqual(parseOpenCommandArg("/a.md"), { root: "/", path: "a.md" });
  assert.deepEqual(parseOpenCommandArg("README.md", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "README.md" });
  assert.deepEqual(parseOpenCommandArg("./src/app.js:42:5", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "src/app.js" });
  assert.deepEqual(parseOpenCommandArg("../sibling.md", { fallbackRoot: "/work/p" }), { root: "/work", path: "sibling.md" });
  assert.deepEqual(parseOpenCommandArg("D:\\x\\y.md:3", { windows: true }), { root: "D:/x", path: "y.md" });
  assert.equal(parseOpenCommandArg("README.md"), null);
  assert.equal(parseOpenCommandArg("   "), null);
  assert.equal(parseOpenCommandArg("~/a.md", { homeDir: "/h", on: "ssh" }), null);
  assert.deepEqual(parseOpenCommandArg("notes#draft.md", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes#draft.md" });
  assert.deepEqual(parseOpenCommandArg("notes#draft.md#intro", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes#draft.md", anchor: "intro" });
  assert.deepEqual(parseOpenCommandArg("notes?draft.md", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes?draft.md" });
  assert.deepEqual(parseOpenCommandArg("notes?draft.md?plain=1#intro", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes?draft.md", anchor: "intro" });
  assert.deepEqual(parseOpenCommandArg("C#/notes#draft.md#intro", { fallbackRoot: "D:/proj", windows: true }), { root: "D:/proj", path: "C#/notes#draft.md", anchor: "intro" });
  assert.deepEqual(parseOpenCommandArg("notes#draft.txt", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes#draft.txt" });
  assert.deepEqual(parseOpenCommandArg("notes?draft.txt", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "notes?draft.txt" });
  assert.deepEqual(parseOpenCommandArg("src/app.js#L10-L20", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "src/app.js" });
  assert.deepEqual(parseOpenCommandArg("notes.md#backup", { fallbackRoot: "/work/p", literal: true }), { root: "/work/p", path: "notes.md#backup" });
  assert.deepEqual(parseOpenCommandArg("log.txt:1", { fallbackRoot: "/work/p", literal: true }), { root: "/work/p", path: "log.txt:1" });
  assert.equal(parseOpenCommandArg("docs/guide.md:12:4", { fallbackRoot: "D:/proj", windows: true, literal: true }), null);
  assert.equal(parseOpenCommandArg("docs/guide.md?plain=1", { fallbackRoot: "D:/proj", windows: true, literal: true }), null);
  assert.deepEqual(parseOpenCommandArg("settings.json?raw", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "settings.json" });
  assert.deepEqual(parseOpenCommandArg("config.json?download.html", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "config.json" });
  assert.deepEqual(parseOpenCommandArg("README#intro", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "README" });
  assert.deepEqual(parseOpenCommandArg("guide.md#Setup Guide", { fallbackRoot: "/work/p" }), { root: "/work/p", path: "guide.md" });
});

test("8. vendor bundle starts with atob shim that decodes base64", () => {
  const first = readFileSync(new URL("../mods/file-viewer/vendor/beautiful-mermaid.js", import.meta.url), "utf8").split("\n")[0];
  assert.match(first, /^const atob=globalThis\.atob\|\|function _atob/);
  const shim = new Function(first.replace(/^const atob=globalThis\.atob\|\|/, "return ").replace(/;$/, ""))();
  assert.equal(shim("aGVsbG8gd29ybGQ="), "hello world");
  assert.equal(shim("YQ=="), "a");
});
