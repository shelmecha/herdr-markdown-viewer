import test from "node:test";
import assert from "node:assert/strict";

import {
  parseMarkdownBlocks,
  serializeBlocks,
  toggleTaskLineInBlock,
  listFenceFlags,
  applyFormatToState,
  resolveRelativePath,
  resolveTerminalMarkdownLink,
  toLF,
  restoreEol,
  detectEol,
  joinPath,
  normSlash,
  normKey,
  parentDir,
  relativeTo,
  fileUrlToPath,
  normalizeAbsPath,
  resolveLinkTarget,
  isWatchedByFilesTree,
} from "../mods/file-viewer/markdown.js";

function makeFakeEditorState(initial, start = 0, end = start) {
  let buf = initial;
  let range = { start, end };
  return {
    value: () => buf,
    selected_range: () => ({ ...range }),
    set_selected_range: (r) => { range = { start: r.start, end: r.end }; },
    replace: (text) => {
      const a = Math.min(range.start, range.end);
      const b = Math.max(range.start, range.end);
      buf = buf.slice(0, a) + text + buf.slice(b);
      range = { start: a + text.length, end: a + text.length };
    },
  };
}

test("parseMarkdownBlocks + serializeBlocks is 100% byte-for-byte lossless across all block kinds", () => {
  const sample = [
    "---",
    "title: Architecture",
    "status: draft",
    "---",
    "",
    "# Main Heading",
    "",
    "Intro paragraph with **bold** and `code`",
    "continuing on a second line.",
    "",
    "- [ ] First task",
    "- [x] Completed task",
    "  indented continuation",
    "",
    "> Blockquote line 1",
    "> Blockquote line 2",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "```js",
    "function hello() {",
    "",
    "  return 42;",
    "}",
    "```",
    "",
    "---",
    "",
    "Trailing paragraph.",
    "",
  ].join("\n");

  const doc = parseMarkdownBlocks(sample);
  assert.deepEqual(
    doc.blocks.map((b) => b.kind),
    ["frontmatter", "heading", "paragraph", "list", "quote", "table", "code", "hr", "paragraph"],
  );
  assert.equal(serializeBlocks(doc), sample);
});

test("parseMarkdownBlocks preserves leading blank lines and empty/whitespace documents", () => {
  const withLeading = "\n\n# Title\n\n\nBody";
  assert.equal(serializeBlocks(parseMarkdownBlocks(withLeading)), withLeading);
  assert.equal(serializeBlocks(parseMarkdownBlocks("")), "");
  assert.equal(serializeBlocks(parseMarkdownBlocks("\n\n")), "\n\n");
});

test("toggleTaskLineInBlock flips unchecked and checked markdown tasks cleanly", () => {
  const raw = "- [ ] Write tests\n- [X] Ship viewer";
  const step1 = toggleTaskLineInBlock(raw, 0);
  assert.equal(step1, "- [x] Write tests\n- [X] Ship viewer");
  const step2 = toggleTaskLineInBlock(step1, 1);
  assert.equal(step2, "- [x] Write tests\n- [ ] Ship viewer");
  assert.equal(toggleTaskLineInBlock("Plain paragraph", 0), null);
});

test("applyFormatToState wraps/unwraps inline tokens and toggles line prefixes", () => {
  const s1 = makeFakeEditorState("hello world", 0, 5);
  applyFormatToState(s1, "bold");
  assert.equal(s1.value(), "**hello** world");
  // Toggle off when outer markers are selected
  s1.set_selected_range({ start: 0, end: 9 });
  applyFormatToState(s1, "bold");
  assert.equal(s1.value(), "hello world");

  const s2 = makeFakeEditorState("First\nSecond", 0, 12);
  applyFormatToState(s2, "number");
  assert.equal(s2.value(), "1. First\n2. Second");
  applyFormatToState(s2, "number");
  assert.equal(s2.value(), "First\nSecond");

  const s3 = makeFakeEditorState("Section", 0, 7);
  applyFormatToState(s3, "h2");
  assert.equal(s3.value(), "## Section");
});

test("resolveRelativePath and CRLF round-trip helpers handle nested repo paths", () => {
  assert.equal(resolveRelativePath("docs/guide/intro.md", "../api.md"), "docs/api.md");
  assert.equal(resolveRelativePath("README.md", "./DOCS.md"), "DOCS.md");
  assert.equal(resolveRelativePath("README.md", "../../outside.md"), null);

  const crlf = "Line 1\r\nLine 2\r\n";
  const lf = toLF(crlf);
  assert.equal(lf, "Line 1\nLine 2\n");
  assert.equal(restoreEol(lf, "\r\n"), crlf);
});

test("resolveTerminalMarkdownLink resolves local, OSC 8 file URI, relative, tilde, external, and remote Markdown clicks", () => {
  const spaces = [
    {
      id: "sp1",
      active: true,
      folder: "C:/Users/demo/code/acme-web",
      machine: null,
      tabs: [{ id: "tb1", active: true }],
    },
    {
      id: "vps/sp2",
      active: false,
      folder: "/srv/app",
      machine: "vps",
      tabs: [{ id: "vps/tb2", active: true }],
    },
  ];
  const panes = [
    { pane: "p1", tab: "tb1", cwd: "C:/Users/demo/code/acme-web" },
  ];
  const homeDir = "C:/Users/demo";

  // 1. Verified local Windows backslash path inside repo
  const localHit = resolveTerminalMarkdownLink({
    link: {
      kind: "file",
      raw: "GUIDES/CLAUDE.md:43",
      path: "C:\\Users\\demo\\code\\acme-web\\GUIDES\\CLAUDE.md",
      line: 43,
    },
    source: { terminal: "t25", machine: null, cwd: "C:/Users/demo/code/acme-web", pane: "p1", tab: "tb1", space: "sp1" },
    spaces,
    panes,
    homeDir,
  });
  assert.deepEqual(localHit, {
    spaceId: "sp1",
    spaceActive: true,
    root: "C:/Users/demo/code/acme-web",
    path: "GUIDES/CLAUDE.md",
    absPath: "C:/Users/demo/code/acme-web/GUIDES/CLAUDE.md",
    on: null,
  });

  // 2. OSC 8 file:/// URI with percent-encoded folder and #L10-L20 fragment
  const uriHit = resolveTerminalMarkdownLink({
    link: {
      kind: "file",
      raw: "file:///C:/Users/demo/code/acme-web/PLAN%20FILES/ROADMAP.md#L10-L20",
      path: null,
    },
    source: { terminal: "t25", machine: null, cwd: "C:/Users/demo/code/acme-web", pane: "p1", tab: "tb1", space: "sp1" },
    spaces,
    panes,
    homeDir,
  });
  assert.deepEqual(uriHit, {
    spaceId: "sp1",
    spaceActive: true,
    root: "C:/Users/demo/code/acme-web",
    path: "PLAN FILES/ROADMAP.md",
    absPath: "C:/Users/demo/code/acme-web/PLAN FILES/ROADMAP.md",
    on: null,
  });

  // 3. External ~/ path outside repo root falls back cleanly to { root: parentDir, path: fileName }
  const tildeExternal = resolveTerminalMarkdownLink({
    link: {
      kind: "file",
      raw: "~/.claude/USER.md:12",
      path: null,
    },
    source: { terminal: "t25", machine: null, cwd: "C:/Users/demo/code/acme-web", pane: "p1", tab: "tb1", space: "sp1" },
    spaces,
    panes,
    homeDir,
  });
  assert.deepEqual(tildeExternal, {
    spaceId: "sp1",
    spaceActive: true,
    root: "C:/Users/demo/.claude",
    path: "USER.md",
    absPath: "C:/Users/demo/.claude/USER.md",
    on: null,
  });

  // 4. Remote SSH space relative path (link.path is always null for remote terminals)
  const remoteHit = resolveTerminalMarkdownLink({
    link: {
      kind: "file",
      raw: "./docs/runbook.mdx#L5",
      path: null,
    },
    source: { terminal: "vps/t3", machine: "vps", cwd: "/srv/app", pane: "vps/p2", tab: "vps/tb2", space: "vps/sp2" },
    spaces,
    panes,
    homeDir,
  });
  assert.deepEqual(remoteHit, {
    spaceId: "vps/sp2",
    spaceActive: false,
    root: "/srv/app",
    path: "docs/runbook.mdx",
    absPath: "/srv/app/docs/runbook.mdx",
    on: "vps",
  });

  // 5. Non-Markdown files and URLs pass through untouched
  assert.equal(resolveTerminalMarkdownLink({
    link: { kind: "file", raw: "src/auth.ts:12", path: "C:/Users/demo/code/acme-web/src/auth.ts" },
    source: { terminal: "t25", machine: null, cwd: "C:/Users/demo/code/acme-web", pane: "p1", tab: "tb1", space: "sp1" },
    spaces,
    panes,
    homeDir,
  }), null);
  assert.equal(resolveTerminalMarkdownLink({
    link: { kind: "url", raw: "https://herdr.dev/README.md", url: "https://herdr.dev/README.md" },
    source: { terminal: "t25", machine: null, cwd: "C:/Users/demo/code/acme-web", pane: "p1", tab: "tb1", space: "sp1" },
    spaces,
    panes,
    homeDir,
  }), null);
});

test("resolveRelativePath resolves root-relative links inside the root and rejects escapes", () => {
  assert.equal(resolveRelativePath("docs/guide/intro.md", "/assets/a.md"), "assets/a.md");
  assert.equal(resolveRelativePath("docs/intro.md", "/./x/../a.md"), "a.md");
  assert.equal(resolveRelativePath("docs/intro.md", "/../a.md"), null);
  assert.equal(resolveRelativePath("docs/intro.md", "/"), null);
  assert.equal(resolveRelativePath("docs/intro.md", "//evil.example/a.md"), null);
  assert.equal(resolveRelativePath("docs/intro.md", ""), null);
  assert.equal(resolveRelativePath("docs/intro.md", "..\\api.md"), "api.md");
  assert.equal(resolveRelativePath("docs/intro.md", "../../x.md"), null);
  assert.equal(resolveRelativePath("a.md", "sub/b.md"), "sub/b.md");
});

test("detectEol + restoreEol round-trip pure LF, pure CRLF and mixed files losslessly", () => {
  const lf = "a\nb\nc\n", crlf = "a\r\nb\r\nc\r\n", mixed = "a\r\nb\nc\r\nd\ne";
  assert.equal(detectEol(lf), "\n");
  assert.equal(detectEol(crlf), "\r\n");
  assert.equal(detectEol(""), "\n");
  assert.equal(detectEol(mixed).kind, "mixed");
  assert.equal(detectEol(mixed).defaultEol, "\r\n");
  assert.equal(detectEol("a\r\nb\nc\nd\n").defaultEol, "\n");
  for (const text of [lf, crlf, mixed, "", "x", "\r\n\n\r\n", "a\r\n\r\nb\n\n"]) {
    assert.equal(restoreEol(toLF(text), detectEol(text)), text);
  }
  assert.equal(restoreEol("a\nb", "\r\n"), "a\r\nb");
  assert.equal(restoreEol("a\nb", "\n"), "a\nb");
  assert.equal(restoreEol("a\nb", undefined), "a\nb");
  assert.equal(restoreEol(toLF(mixed), "\n", mixed), mixed);
});

test("restoreEol keeps untouched mixed-EOL lines exact when the middle is edited", () => {
  const mixed = "one\r\ntwo\nthree\r\nfour\nfive\r\n";
  const spec = detectEol(mixed);
  assert.equal(restoreEol("one\nTWO\nthree\nfour\nfive\n", spec), "one\r\nTWO\r\nthree\r\nfour\nfive\r\n");
  assert.equal(restoreEol("one\ntwo\nthree\nfour\nfive\nsix", spec), "one\r\ntwo\nthree\r\nfour\nfive\r\nsix");
  assert.equal(restoreEol("one\ntwo\nNEW\nthree\nfour\nfive\n", spec), "one\r\ntwo\nNEW\r\nthree\r\nfour\nfive\r\n");
  assert.equal(restoreEol("one\nfive\n", spec), "one\r\nfive\r\n");
  assert.equal(restoreEol("one\ntwo\n", spec), "one\r\ntwo\n");
  assert.equal(restoreEol("", spec), "");
});

test("path helpers are platform-aware: POSIX literal and case-sensitive, Windows folded", () => {
  assert.equal(normSlash("/a/b\\c.md"), "/a/b\\c.md");
  assert.equal(normSlash("C:\\a\\b"), "C:/a/b");
  assert.equal(normKey("/Repo/A.md"), "/Repo/A.md");
  assert.equal(normKey("C:\\Repo\\A.md"), "c:/repo/a.md");
  assert.equal(normKey("/Repo/A.md", { caseInsensitive: true }), "/repo/a.md");
  assert.equal(joinPath("/repo", "a\\b.md"), "/repo/a\\b.md");
  assert.equal(joinPath("/repo/", "a.md"), "/repo/a.md");
  assert.equal(joinPath("/repo\\", "a.md"), "/repo\\/a.md");
  assert.equal(joinPath("C:\\repo\\", "a.md"), "C:\\repo\\a.md");
  assert.equal(parentDir("//Server/Share/dir/a.md"), "//Server/Share/dir");
  assert.equal(parentDir("C:/a.md"), "C:/");
  assert.equal(relativeTo("/repo/a.md", "/Repo"), null);
  assert.equal(relativeTo("/Repo/a.md", "/Repo/"), "a.md");
  assert.equal(relativeTo("c:\\repo\\a.md", "C:/Repo"), "a.md");
  assert.equal(relativeTo("//server/SHARE/d/a.md", "\\\\Server\\Share"), "d/a.md");
  assert.equal(relativeTo("/x", "/"), "x");
  assert.equal(relativeTo("/repo", "/repo"), null);
});

test("fileUrlToPath handles drive, UNC and POSIX file URIs", () => {
  assert.equal(fileUrlToPath("file:///C:/dir/b.md"), "C:/dir/b.md");
  assert.equal(fileUrlToPath("file://server/share/dir/b.md"), "//server/share/dir/b.md");
  assert.equal(fileUrlToPath("file:////server/share/dir/b.md"), "//server/share/dir/b.md");
  assert.equal(fileUrlToPath("file:///home/me/a%20b.md"), "/home/me/a b.md");
  assert.equal(fileUrlToPath("file://localhost/home/me/a.md"), "/home/me/a.md");
  assert.equal(fileUrlToPath("file:///%E0%A4%A"), null);
  assert.equal(fileUrlToPath("https://x"), null);
  assert.equal(relativeTo(fileUrlToPath("file://server/share/dir/b.md"), "\\\\Server\\Share"), "dir/b.md");
  assert.equal(relativeTo(fileUrlToPath("file:///C:/Repo/dir/b.md"), "c:/repo"), "dir/b.md");
});

test("mixed-EOL append keeps the dangling final line terminator and multi-hunk edits keep untouched lines", () => {
  const spec = detectEol("A\r\nB\nC");
  assert.equal(spec.kind, "mixed");
  assert.equal(restoreEol("A\nB\nC\nD", spec), "A\r\nB\nC" + spec.defaultEol + "D");
  const multi = "a\r\nx\nb\r\nz";
  assert.equal(restoreEol("a2\nx\nb2\nz", detectEol(multi)), "a2\r\nx\nb2\r\nz");
  assert.equal(toLF("a\rb\r\nc"), "a\nb\nc");
  assert.equal(detectEol("a\rb").kind, "mixed");
  const lone = "a\rb\rc";
  assert.equal(restoreEol(toLF(lone), detectEol(lone)), lone);
  assert.equal(detectEol("a\nb"), "\n");
  assert.equal(detectEol("a\r\nb\r\n"), "\r\n");
});

test("UNC, POSIX case-sensitivity, relative link.path and resolveLinkTarget", () => {
  assert.equal(normalizeAbsPath("//server/share/a/../b.md"), "//server/share/b.md");
  assert.equal(normalizeAbsPath("//server/share/../../x.md"), "//server/share/x.md");
  assert.equal(normalizeAbsPath("\\\\server\\share\\a.md"), "//server/share/a.md");
  assert.equal(normalizeAbsPath("/a\\b/../c", { windows: false }), "/c");
  assert.equal(normalizeAbsPath("/a\\b/c", { windows: false }), "/a\\b/c");
  assert.equal(fileUrlToPath("file://server/share/a.md"), "//server/share/a.md");
  assert.equal(fileUrlToPath("file:///a%5Cb.md", { windows: false }), "/a\\b.md");

  const spaces = [{ id: "s", active: true, folder: "/repo", tabs: [] }];
  const base = { source: { space: "s", cwd: "/repo", machine: "dev" }, spaces, panes: [] };
  // /Repo and /repo are different directories on POSIX / SSH.
  const other = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "/Repo/a.md" } });
  assert.deepEqual([other.root, other.path], ["/Repo", "a.md"]);
  const same = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "/repo/a.md" } });
  assert.deepEqual([same.root, same.path], ["/repo", "a.md"]);
  // Relative verified path resolves against source.cwd.
  const rel = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "docs/a.md" } });
  assert.deepEqual([rel.root, rel.path], ["/repo", "docs/a.md"]);
  // Verified path is kept literal (symlink/.. not folded).
  const sym = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "/repo/link/../a.md" } });
  assert.equal(sym.absPath, "/repo/link/../a.md");
  // Unverified raw path folds.
  const raw = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: null, raw: "link/../a.md" } });
  assert.equal(raw.absPath, "/repo/a.md");
  const unc = resolveTerminalMarkdownLink({ ...base, source: { space: "s", cwd: "//srv/share/repo" }, link: { kind: "file", raw: "file://srv/share/repo/docs/a.md" } });
  assert.deepEqual([unc.root, unc.path], ["//srv/share/repo", "docs/a.md"]);

  const entry = { root: "/repo/docs", path: "a.md", on: "dev" };
  assert.deepEqual(resolveLinkTarget(entry, "../b.md", { windows: false }), { root: "/repo", path: "b.md" });
  assert.deepEqual(resolveLinkTarget(entry, "./c.md", { windows: false }), { root: "/repo/docs", path: "c.md" });
  assert.deepEqual(resolveLinkTarget(entry, "/d.md", { windows: false }), { root: "/repo/docs", path: "d.md" });
  assert.deepEqual(resolveLinkTarget(entry, "../../x/e.md", { windows: false }), { root: "/x", path: "e.md" });
  assert.deepEqual(resolveLinkTarget({ root: "/repo/docs", path: "a.md" }, "../../x/e.md", { windows: false }), { root: "/x", path: "e.md" });
  assert.deepEqual(resolveLinkTarget(entry, "file:///repo/docs/sub/f.md", { windows: false }), { root: "/repo/docs", path: "sub/f.md" });
  assert.deepEqual(resolveLinkTarget(entry, "file:///elsewhere/g.md", { windows: false }), { root: "/elsewhere", path: "g.md" });
  assert.deepEqual(resolveLinkTarget({ root: "//srv/share/d", path: "a.md" }, "file://srv/share/other/h.md", { windows: true }), { root: "//srv/share/other", path: "h.md" });
  assert.equal(resolveLinkTarget(entry, "https://x.test/a.md", { windows: false }), null);
  assert.equal(isWatchedByFilesTree("/repo/a.md", { root: "/repo", on: null }), true);
  assert.equal(isWatchedByFilesTree("/other/a.md", { root: "/repo", on: null }), false);
});

test("setext headings, `1)` lists and tables ending before headings/quotes", () => {
  const setext = parseMarkdownBlocks("Title\n---\n\nbody\nline\n===\n\ntext");
  assert.deepEqual(setext.blocks.map((b) => b.kind), ["heading", "heading", "paragraph"]);
  assert.equal(serializeBlocks(setext), "Title\n---\n\nbody\nline\n===\n\ntext");
  assert.equal(parseMarkdownBlocks("a\n\n---\n\nb").blocks[1].kind, "hr");
  assert.equal(parseMarkdownBlocks("1) one\n2) two").blocks[0].kind, "list");
  assert.equal(toggleTaskLineInBlock("1) [ ] t", 0), "1) [x] t");
  const tbl = "| a | b |\n| - | - |\n| 1 | 2 |\n# Heading | Pipe\n> quote | x";
  const doc = parseMarkdownBlocks(tbl);
  assert.deepEqual(doc.blocks.map((b) => b.kind), ["table", "heading", "quote"]);
  assert.equal(serializeBlocks(doc), tbl);
});

test("inline code survives backticks and the divider never splits a word", () => {
  const code = (text, a, b = a) => { const s = makeFakeEditorState(text, a, b); applyFormatToState(s, "code"); return s; };
  assert.equal(code("x a`b y", 2, 5).value(), "x ``a`b`` y");
  assert.equal(code("`", 0, 1).value(), "`` ` ``");
  assert.equal(code("``a`b``", 0, 7).value(), "a`b");
  assert.equal(code("ab", 0, 2).value(), "`ab`");
  assert.equal(code("`ab`", 0, 4).value(), "ab");
  const rule = (text, at) => { const s = makeFakeEditorState(text, at); applyFormatToState(s, "rule"); return s.value(); };
  assert.equal(rule("abcd", 2), "abcd\n\n---\n\n");
  assert.equal(rule("", 0), "---\n\n");
  assert.equal(rule("ab\ncd", 1), "ab\n\n---\n\n\ncd");
});

// ---- Round 3 regressions ----

test("lone-CR files default to CR and a blank line after a CR line never fuses into CRLF", () => {
  const raw = "a\rb\rc";
  const spec = detectEol(raw);
  assert.equal(spec.kind, "mixed");
  assert.equal(spec.defaultEol, "\r");
  assert.equal(restoreEol(toLF(raw), spec), raw);
  assert.equal(restoreEol("a\nb\nc\nd", spec), "a\rb\rc\rd");
  // Dominant terminator wins, ties prefer \r\n > \n > \r.
  assert.equal(detectEol("a\r\nb\nc\n").defaultEol, "\n");
  assert.equal(detectEol("a\r\nb\nc\rd").defaultEol, "\r\n");
  assert.equal(detectEol("a\nb\rc").defaultEol, "\n");

  // Insert a blank line between a "\r" line and an LF line: must stay two breaks.
  const mixed = "one\rtwo\nthree";
  const mspec = detectEol(mixed);
  const out = restoreEol("one\n\ntwo\nthree", mspec);
  assert.equal(toLF(out), "one\n\ntwo\nthree");
  const fused = restoreEol("one\n\ntwo\nthree", detectEol("one\rtwo\nthree\r"));
  assert.equal(toLF(fused), "one\n\ntwo\nthree");
  for (const text of ["a\n\nb", "a\n\n\nb\nc", "\n\nx"]) {
    for (const src of ["a\rb\nc\rd", "x\r\ny\rz\n", "p\rq\rr\n"]) {
      assert.equal(toLF(restoreEol(text, detectEol(src))), text);
    }
  }
});

test("mixed-EOL alignment scales: 65 lines inserted at the top and one edit near the end keep all CRLF lines", () => {
  const lines = Array.from({ length: 210 }, (_, i) => `line ${i}`);
  // 140 CRLF lines in the middle, LF elsewhere.
  const raw = lines.map((l, i) => l + (i === 209 ? "" : i >= 35 && i < 175 ? "\r\n" : "\n")).join("");
  const spec = detectEol(raw);
  assert.equal(spec.kind, "mixed");
  const inserted = Array.from({ length: 65 }, (_, i) => `new ${i}`);
  const edited = [...inserted, ...lines];
  edited[edited.length - 3] = "edited near the end";
  const t0 = performance.now();
  const out = restoreEol(edited.join("\n"), spec);
  assert.ok(performance.now() - t0 < 200);
  assert.equal(toLF(out), edited.join("\n"));
  const outLines = out.split(/(?<=\r\n|\n)/);
  let crlf = 0;
  for (const l of outLines) {
    const m = /^line (\d+)(\r\n)?/.exec(l);
    if (m && Number(m[1]) >= 35 && Number(m[1]) < 175) { assert.equal(m[2], "\r\n"); crlf++; }
  }
  assert.equal(crlf, 140);

  // A 5,000-line file also stays fast and keeps untouched CRLF lines.
  const big = Array.from({ length: 5000 }, (_, i) => `row ${i}`);
  const bigRaw = big.map((l, i) => l + (i === 4999 ? "" : i % 2 ? "\r\n" : "\n")).join("");
  const bigNext = [...Array.from({ length: 65 }, (_, i) => `ins ${i}`), ...big];
  bigNext[bigNext.length - 2] = "changed";
  const t1 = performance.now();
  const bigOut = restoreEol(bigNext.join("\n"), detectEol(bigRaw));
  assert.ok(performance.now() - t1 < 500);
  assert.match(bigOut, /row 1\r\nrow 2\nrow 3\r\n/);
});

test("POSIX // is not a UNC share; file URLs, %0A and trailing spaces", () => {
  const P = { windows: false };
  assert.equal(normalizeAbsPath("//repo/sub/../x.md", P), "/repo/x.md");
  assert.equal(normSlash("///repo/a", P), "/repo/a");
  assert.notEqual(normKey("//repo/A", P), normKey("//repo/a", P));
  assert.equal(normKey("//repo/A", P), "/repo/A");
  // Windows keeps UNC roots and folds case.
  assert.equal(normalizeAbsPath("//srv/share/a/../b.md", { windows: true }), "//srv/share/b.md");
  assert.equal(normKey("//Srv/Share/A", { windows: true }), "//srv/share/a");

  assert.equal(fileUrlToPath("file:///C:/x.md", P), "/C:/x.md");
  assert.equal(fileUrlToPath("file:///C:/x.md", { windows: true }), "C:/x.md");
  assert.equal(fileUrlToPath("file:///C:/x.md"), "C:/x.md");
  assert.equal(fileUrlToPath("file:///tmp/a%0Ab.md"), "/tmp/a\nb.md");
  assert.equal(fileUrlToPath("file:///tmp/a%23b%3Fc.md#frag?q=1"), "/tmp/a#b?c.md");

  const spaces = [{ id: "s", active: true, folder: "/repo", tabs: [] }];
  const base = { source: { space: "s", cwd: "/repo", machine: "dev" }, spaces, panes: [] };
  // Verified paths are never trimmed: "a.md " is a different file from "a.md".
  assert.equal(resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "/repo/a.md " } }), null);
  const spaced = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "/repo/dir /a.md" } });
  assert.equal(spaced.absPath, "/repo/dir /a.md");
  // Remote POSIX host: leading // collapses; remote Windows host keeps drive/UNC semantics.
  const remote = resolveTerminalMarkdownLink({ ...base, link: { kind: "file", path: "//repo/a.md" } });
  assert.equal(remote.absPath, "/repo/a.md");
  const winRemote = resolveTerminalMarkdownLink({
    ...base, source: { space: "s", cwd: "C:/Work", machine: "winbox" }, link: { kind: "file", path: "C:\\Work\\docs\\a.md" },
  });
  assert.equal(winRemote.absPath, "C:/Work/docs/a.md");
  assert.deepEqual([winRemote.root, winRemote.path], ["C:/Work", "docs/a.md"]);
});

test("backtick fence rule, dividers between list items and stack-safe inline code", () => {
  const para = parseMarkdownBlocks("```not a fence```\nstill paragraph");
  assert.deepEqual(para.blocks.map((b) => b.kind), ["paragraph"]);
  assert.equal(parseMarkdownBlocks("```js\ncode\n```").blocks[0].kind, "code");
  assert.equal(parseMarkdownBlocks("~~~ info ``` ok\nx\n~~~").blocks[0].kind, "code");

  const list = parseMarkdownBlocks("- a\n---\n- b");
  assert.deepEqual(list.blocks.map((b) => b.kind), ["list", "hr", "list"]);
  assert.equal(serializeBlocks(list), "- a\n---\n- b");
  assert.deepEqual(parseMarkdownBlocks("- a\n# H\n- b").blocks.map((b) => b.kind), ["list", "heading", "list"]);
  assert.deepEqual(parseMarkdownBlocks("- a\n  - nested\n  more").blocks.map((b) => b.kind), ["list"]);

  // Task lines inside a fenced block within a list are not tasks.
  const raw = "- [ ] real\n  ```\n  - [ ] fake\n  ```\n- [ ] after";
  assert.deepEqual(listFenceFlags(raw.split("\n")), [false, true, true, true, false]);
  assert.equal(toggleTaskLineInBlock(raw, 2), null);
  assert.equal(toggleTaskLineInBlock(raw, 4), "- [ ] real\n  ```\n  - [ ] fake\n  ```\n- [x] after");

  // 400KB of alternating backticks must not overflow the stack.
  const body = "` ".repeat(200000);
  const state = makeFakeEditorState(body, 0, body.length);
  assert.doesNotThrow(() => applyFormatToState(state, "code"));
  assert.ok(state.value().startsWith("`` "));
});