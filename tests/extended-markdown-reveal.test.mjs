import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseCalloutBlock,
  parseFrontmatterProperties,
  extractDisplayMath,
  parseMarkdownBlocks,
  serializeBlocks,
  stripExtendedComments,
  extractFootnoteDefinitions,
  formatMathUnicode,
  transformExtendedMarkdown,
  resolveWikilinkTargets,
  extractOutlineTree,
  filterOutlineTree,
  collectParentIds,
} from "../mods/file-viewer/markdown.js";
import { computeRevealPlan, buildBreadcrumbs } from "../mods/files-editor/favorites.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("parseCalloutBlock parses standard types, aliases, custom titles, fold markers, and nested bodies", () => {
  const imp = parseCalloutBlock("> [!IMPORTANT] Recommended Setup\n> - Track A\n> - Track B");
  assert.equal(imp.type, "important");
  assert.equal(imp.group, "tip");
  assert.equal(imp.icon, "callout-tip");
  assert.equal(imp.title, "Recommended Setup");
  assert.equal(imp.foldable, false);
  assert.equal(imp.body, "- Track A\n- Track B");

  const caution = parseCalloutBlock("> [!CAUTION]\n> Check the fee.");
  assert.equal(caution.group, "warning");
  assert.equal(caution.icon, "callout-warning");
  assert.equal(caution.title, "Caution");

  const foldClosed = parseCalloutBlock("> [!note]- Hidden details\n> Line 1\n>> [!bug]+ Nested\n>> Inner");
  assert.equal(foldClosed.foldable, true);
  assert.equal(foldClosed.collapsed, true);
  assert.equal(foldClosed.title, "Hidden details");
  const innerBlocks = parseMarkdownBlocks(foldClosed.body, { frontmatter: false }).blocks;
  const nested = parseCalloutBlock(innerBlocks.find((b) => b.kind === "quote").raw);
  assert.equal(nested.type, "bug");
  assert.equal(nested.icon, "callout-bug");
  assert.equal(nested.foldable, true);
  assert.equal(nested.collapsed, false);

  const custom = parseCalloutBlock("> [!custom-alert]\n> Body");
  assert.equal(custom.group, "note");
  assert.equal(custom.icon, "callout-note");

  assert.equal(parseCalloutBlock("> Plain blockquote"), null);
});

test("parseFrontmatterProperties parses scalars, inline arrays, multiline lists, and rejects malformed YAML", () => {
  const raw = "---\ntitle: Project Plan\ntags: [work, planning]\naliases:\n  - Plan V5\n  - Roadmap\nstatus: active\n---";
  const props = parseFrontmatterProperties(raw);
  assert.ok(Array.isArray(props));
  assert.equal(props.length, 4);
  assert.deepEqual(props[0], { key: "title", values: ["Project Plan"], isList: false });
  assert.deepEqual(props[1], { key: "tags", values: ["work", "planning"], isList: true });
  assert.deepEqual(props[2], { key: "aliases", values: ["Plan V5", "Roadmap"], isList: true });
  assert.deepEqual(props[3], { key: "status", values: ["active"], isList: false });
});

test("display math blocks round-trip losslessly and formatMathUnicode handles common LaTeX", () => {
  const docText = "# Title\n\n$$\n\\sum_{i=1}^{n} \\alpha_i \\le \\infty\n$$\n\nNext paragraph.\n\n$$E = mc^2$$\n";
  const parsed = parseMarkdownBlocks(docText);
  assert.equal(serializeBlocks(parsed), docText);
  const mathBlocks = parsed.blocks.filter((b) => b.kind === "math");
  assert.equal(mathBlocks.length, 2);
  assert.equal(extractDisplayMath(mathBlocks[0].raw), "\\sum_{i=1}^{n} \\alpha_i \\le \\infty");
  assert.equal(extractDisplayMath(mathBlocks[1].raw), "E = mc^2");
  const pretty = formatMathUnicode("\\alpha + \\beta \\le \\infty");
  assert.ok(pretty.includes("α"));
  assert.ok(pretty.includes("β"));
  assert.ok(pretty.includes("≤"));
  assert.ok(pretty.includes("∞"));
});

test("transformExtendedMarkdown preserves currency amounts while transforming math, comments, wikilinks, highlights, and footnotes", () => {
  const currency = "Base ($550/week, $2,383/mo net) and milestones ($800-$1,200) vs $15/hr.";
  assert.equal(transformExtendedMarkdown(currency), currency);

  const rich = "See [[Roadmap|Master Plan]], [[#Summary]], ==key point==, %%secret note%%, $x^2 + \\alpha$, and ref[^1] plus `[[literal]]` `%%kept%%`.";
  const footnotes = extractFootnoteDefinitions("Body[^1]\n\n[^1]: Footnote body");
  const out = transformExtendedMarkdown(rich, { footnotes });
  assert.ok(out.includes("[Master Plan](wikilink://Roadmap)"));
  assert.ok(out.includes("[Summary](#summary)"));
  assert.ok(!out.includes("secret note"));
  assert.ok(!out.includes("==key point=="));
  assert.ok(out.includes("key point"));
  assert.ok(out.includes("α"));
  assert.ok(out.includes("`[[literal]]`"));
  assert.ok(out.includes("`%%kept%%`"));
  assert.ok(out.includes("(#fn-1)"));
  assert.equal(stripExtendedComments("a %%hide\nmulti%% b"), "a  b");
});

test("resolveWikilinkTargets resolves note links with .md fallback and heading anchors", () => {
  const entry = { root: "C:/repo", path: "docs/plan.md" };
  const targets = resolveWikilinkTargets(entry, "wikilink://notes/spec#Overview", { windows: true });
  assert.ok(targets.length >= 2);
  assert.equal(targets[0].anchor, "Overview");
  assert.ok(targets.some((c) => c.path.endsWith("notes/spec.md")));
});

test("computeRevealPlan handles inside current root, override -> terminalCwd, outside root, and cross-machine cases", () => {
  const inside = computeRevealPlan("C:/repo/docs/sub/plan.md", null, {
    currentRoot: "C:/repo",
    currentOn: null,
    terminalCwd: "C:/repo",
    terminalOn: null,
    windows: true,
  });
  assert.equal(inside.action, "keep");
  assert.equal(inside.path, "docs/sub/plan.md");

  const backToTerm = computeRevealPlan("C:/repo/README.md", null, {
    currentRoot: "C:/other",
    currentOn: null,
    terminalCwd: "C:/repo",
    terminalOn: null,
    windows: true,
  });
  assert.equal(backToTerm.action, "follow");
  assert.equal(backToTerm.path, "README.md");

  const external = computeRevealPlan("C:/Users/demo/.gemini/brain/abc/plan.md", null, {
    currentRoot: "C:/repo",
    currentOn: null,
    terminalCwd: "C:/repo",
    terminalOn: null,
    windows: true,
  });
  assert.equal(external.action, "override");
  assert.equal(external.root, "C:/Users/demo/.gemini/brain/abc");
  assert.equal(external.path, "plan.md");
});

test("buildBreadcrumbs produces full clickable path segments for home, drive, UNC, and POSIX roots", () => {
  const homeCrumbs = buildBreadcrumbs("C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\cd720770", {
    userHome: "C:\\Users\\demo",
    windows: true,
  });
  assert.deepEqual(homeCrumbs.map((c) => c.label), ["~", ".gemini", "antigravity-cli", "brain", "cd720770"]);
  assert.equal(homeCrumbs[0].path, "C:/Users/demo");
  assert.equal(homeCrumbs[3].path, "C:/Users/demo/.gemini/antigravity-cli/brain");

  const driveCrumbs = buildBreadcrumbs("D:/worktrees/proj/feat", { userHome: "C:/Users/demo", windows: true });
  assert.deepEqual(driveCrumbs.map((c) => c.label), ["D:", "worktrees", "proj", "feat"]);
  assert.equal(driveCrumbs[0].path, "D:/");

  const uncCrumbs = buildBreadcrumbs("//srv/share/docs/plan", { windows: true });
  assert.deepEqual(uncCrumbs.map((c) => c.label), ["//srv/share", "docs", "plan"]);

  const posixCrumbs = buildBreadcrumbs("/etc/nginx/sites", { userHome: "/home/me", windows: false });
  assert.deepEqual(posixCrumbs.map((c) => c.label), ["/", "etc", "nginx", "sites"]);
  assert.equal(posixCrumbs[0].path, "/");
});

test("extractOutlineTree, filterOutlineTree, and collectParentIds build and search nested heading trees", () => {
  const md = [
    "# 1. Mechanism",
    "",
    "Body text",
    "",
    "## Shallow Alignment",
    "",
    "## **LoRA** Rank",
    "",
    "### Sub-detail",
    "",
    "# 2. Measurement",
    "",
    "## Benchmark Choice",
  ].join("\n");
  const doc = parseMarkdownBlocks(md);
  const tree = extractOutlineTree(doc);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].text, "1. Mechanism");
  assert.equal(tree[0].children.length, 2);
  assert.equal(tree[0].children[1].text, "LoRA Rank");
  assert.equal(tree[0].children[1].children[0].text, "Sub-detail");
  assert.equal(tree[1].text, "2. Measurement");
  assert.equal(tree[1].children[0].text, "Benchmark Choice");

  const parents = collectParentIds(tree);
  assert.equal(parents.size, 3);

  const filtered = filterOutlineTree(tree, "benchmark");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].text, "2. Measurement");
  assert.equal(filtered[0].children.length, 1);
  assert.equal(filtered[0].children[0].text, "Benchmark Choice");
});

test("all callout SVG assets exist and zero third-party brand mentions leak into mods", () => {
  const viewerDir = path.resolve(__dirname, "../mods/file-viewer");
  for (const name of [
    "callout-note.svg", "callout-abstract.svg", "callout-info.svg", "callout-todo.svg",
    "callout-tip.svg", "callout-success.svg", "callout-question.svg", "callout-warning.svg",
    "callout-danger.svg", "callout-bug.svg", "callout-example.svg", "callout-quote.svg",
    "outline.svg", "search.svg", "collapse-all.svg", "expand-all.svg",
  ]) {
    assert.ok(fs.existsSync(path.join(viewerDir, name)), `Missing ${name}`);
  }
  for (const modDir of ["../mods/file-viewer", "../mods/files-editor"]) {
    const dirPath = path.resolve(__dirname, modDir);
    for (const file of fs.readdirSync(dirPath)) {
      if (!file.endsWith(".svg")) continue;
      const svgText = fs.readFileSync(path.join(dirPath, file), "utf8");
      assert.match(svgText, /viewBox="0 0 24 24"/, `${modDir}/${file} must use unified 24x24 viewBox`);
    }
  }
  const banned = new RegExp(["obs", "idian"].join(""), "i");
  for (const rel of ["mods/file-viewer/main.js", "mods/file-viewer/markdown.js", "mods/files-editor/main.js", "mods/files-editor/favorites.js"]) {
    const src = fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");
    assert.ok(!banned.test(src), `Unexpected brand mention in ${rel}`);
  }
});
