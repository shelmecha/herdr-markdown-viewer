import test from "node:test";
import assert from "node:assert/strict";
import {
  extractMermaidSource,
  extractLinkDefinitions,
  deriveMermaidPalette,
  mermaidCacheKey,
  scaleSvgForDisplay,
  compileMermaidSvg,
} from "../mods/file-viewer/mermaid.js";

const DIAGRAMS = {
  flowchart: "graph TD\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n  B -->|no| D[Retry]\n  subgraph G[Group]\n    C\n  end",
  sequenceDiagram: "sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi",
  "stateDiagram-v2": "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy: go\n  Busy --> [*]",
  classDiagram: "classDiagram\n  class Animal {\n    +String name\n    +eat()\n  }\n  Animal <|-- Dog",
  erDiagram: "erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  CUSTOMER {\n    string name\n  }",
  "xychart-beta": 'xychart-beta\n  title "Sales"\n  x-axis [jan, feb, mar]\n  y-axis "Revenue" 0 --> 100\n  bar [10, 40, 80]\n  line [10, 40, 80]',
};

const DARK = { raised: "#1b1d27", foreground: "#e6e8ef", accent: "#7aa2f7", muted: "#9aa0b0", dim: "#6b7080", ansi1: "#f7768e", ansi2: "#9ece6a", ansi3: "#e0af68", ansi4: "#7aa2f7", ansi5: "#bb9af7", ansi6: "#7dcfff" };
const LIGHT = { raised: "#ffffff", foreground: "#000000", accent: "#3b6df6" };

test("extractMermaidSource: fences, info strings, unclosed, non-mermaid", () => {
  assert.equal(extractMermaidSource("```mermaid\ngraph TD\n  A-->B\n```"), "graph TD\n  A-->B");
  assert.equal(extractMermaidSource("~~~mermaid\ngraph TD\n  A-->B\n~~~"), "graph TD\n  A-->B");
  assert.equal(extractMermaidSource('```mermaid {theme: "dark"}\ngraph TD\n  A-->B\n```'), "graph TD\n  A-->B");
  assert.equal(extractMermaidSource("```mermaid\ngraph TD\n  A-->B"), "graph TD\n  A-->B");
  assert.equal(extractMermaidSource("```mermaid\n```"), "");
  assert.equal(extractMermaidSource("````mermaid\nA\n````"), "A");
  assert.equal(extractMermaidSource("```js\nconst a = 1;\n```"), null);
  assert.equal(extractMermaidSource("```mermaidx\nA\n```"), null);
  assert.equal(extractMermaidSource("plain paragraph"), null);
});

test("deriveMermaidPalette never yields pure black/white", () => {
  for (const [th, dark] of [[DARK, true], [LIGHT, false], [{}, true], [null, false]]) {
    const p = deriveMermaidPalette(th, dark);
    const flat = JSON.stringify(p).toLowerCase();
    assert.ok(!flat.includes("#000000"), "no #000000");
    assert.ok(!flat.includes("#ffffff"), "no #ffffff");
    assert.match(p.bg, /^#[0-9a-f]{6}$/);
    assert.equal(p.series.length, 8);
    assert.equal(p.barFill.length, 8);
  }
  assert.equal(deriveMermaidPalette(DARK).hash, deriveMermaidPalette(DARK).hash);
  assert.notEqual(deriveMermaidPalette(DARK).hash, deriveMermaidPalette(LIGHT, false).hash);
});

for (const [name, src] of Object.entries(DIAGRAMS)) {
  test(`compileMermaidSvg: ${name}`, () => {
    for (const [th, dark] of [[DARK, true], [LIGHT, false]]) {
      const res = compileMermaidSvg(src, deriveMermaidPalette(th, dark));
      assert.equal(res.ok, true, res.reason);
      assert.ok(res.width > 0 && res.height > 0);
      assert.ok(!res.svg.includes("var(--"), "var(--");
      assert.ok(!res.svg.includes("color-mix("), "color-mix(");
      assert.ok(!res.svg.includes("@import"), "@import");
      assert.match(res.cacheKey, /^m-[0-9a-f]{16}$/);
      for (const tag of res.svg.match(/<text\b[^>]*>/g) ?? []) assert.match(tag, /font-family=/);
      assert.ok(!/<text\b[^>]*dy="0\.35em"/.test(res.svg));
    }
  });
}

test("compileMermaidSvg: concentric radii and Geist fallback font", () => {
  const res = compileMermaidSvg(DIAGRAMS.flowchart, deriveMermaidPalette(DARK, true));
  assert.ok(res.ok);
  assert.ok(res.svg.includes('rx="6" ry="6"'));
  assert.ok(res.svg.includes('font-family="Geist, Segoe UI, sans-serif"'));
});

test("compileMermaidSvg: cache key depends on source and palette", () => {
  const a = compileMermaidSvg(DIAGRAMS.flowchart, deriveMermaidPalette(DARK, true));
  const b = compileMermaidSvg(DIAGRAMS.flowchart, deriveMermaidPalette(LIGHT, false));
  const c = compileMermaidSvg(DIAGRAMS.sequenceDiagram, deriveMermaidPalette(DARK, true));
  assert.equal(a.cacheKey, compileMermaidSvg(DIAGRAMS.flowchart, deriveMermaidPalette(DARK, true)).cacheKey);
  assert.notEqual(a.cacheKey, b.cacheKey);
  assert.notEqual(a.cacheKey, c.cacheKey);
});

test("compileMermaidSvg: graceful failures never throw", () => {
  const p = deriveMermaidPalette(DARK, true);
  assert.deepEqual(Object.keys(compileMermaidSvg("", p)).sort(), ["ok", "reason"]);
  assert.equal(compileMermaidSvg("   \n ", p).ok, false);
  assert.equal(compileMermaidSvg("   \n ", p).reason, "Empty Mermaid diagram");
  for (const bad of ["not a diagram at all", "graph TD\n  A -->", "sequenceDiagram\n  ???", "erDiagram\n {{{"]) {
    const r = compileMermaidSvg(bad, p);
    assert.equal(typeof r.ok, "boolean");
    if (!r.ok) assert.equal(typeof r.reason, "string");
  }
  const big = compileMermaidSvg("graph TD\n" + "  A-->B\n".repeat(7000), p);
  assert.equal(big.ok, false);
  assert.match(big.reason, /too large/);
  assert.equal(compileMermaidSvg("graph TD\n" + "A-->B\n".repeat(500), p).ok, false);
});

test("extractLinkDefinitions keeps cross-block refs and ignores fenced code", () => {
  const md = [
    "See [the docs][docs] and [other][o2].",
    "",
    "```md",
    "[not-a-def]: https://nope.example",
    "```",
    "",
    "~~~",
    "[also-not]: https://nope2.example",
    "~~~",
    "",
    "[docs]: https://example.com/docs",
    "   [o2]: https://example.com/o2 \"Title\"",
    "[^fn]: footnote text",
  ].join("\n");
  const defs = extractLinkDefinitions(md);
  assert.equal(defs, "[docs]: https://example.com/docs\n   [o2]: https://example.com/o2 \"Title\"");
  assert.ok(!defs.includes("not-a-def"));
  assert.equal(extractLinkDefinitions("no defs here"), "");
});

test("CRLF/CR normalization, usvg marker compatibility, display scaling, and subgraph edges", () => {
  const pal = deriveMermaidPalette(DARK, true);
  const crlfFence = "```mermaid\r\nflowchart LR\r\n  A <--> B\r\n```";
  const crFence = "```mermaid\rflowchart LR\r  A <--> B\r```";
  const srcA = extractMermaidSource(crlfFence);
  const srcB = extractMermaidSource(crFence);
  assert.equal(srcA, "flowchart LR\n  A <--> B");
  assert.equal(srcB, srcA);
  assert.equal(mermaidCacheKey("flowchart LR\r\n  A <--> B\r\n", pal), mermaidCacheKey(srcA, pal));

  const bidir = compileMermaidSvg(srcA, pal);
  assert.equal(bidir.ok, true);
  assert.ok(!bidir.svg.includes("auto-start-reverse"), "usvg-incompatible orient removed");
  assert.match(bidir.svg, /marker-start="url\(#[^"]+-start\)"/);

  const scaled = scaleSvgForDisplay(bidir.svg, 464, 96);
  assert.match(scaled, /<svg\b[^>]*\bwidth="464"/);
  assert.match(scaled, /<svg\b[^>]*\bheight="96"/);
  assert.match(scaled, /viewBox="0 0 /);

  const subToSub = compileMermaidSvg(
    "flowchart TD\n  subgraph S1[Collectors]\n    A[One]\n    B[Two]\n    C[Three]\n    D[Four]\n  end\n  subgraph S2[Writer]\n    W1[Write]\n  end\n  S1 --> S2",
    pal
  );
  assert.equal(subToSub.ok, true);
  assert.ok(subToSub.width > 0 && subToSub.width < 1200);
});

test("fade keeps a theme color valid when the color already has alpha", async () => {
  const { fade } = await import("../mods/file-viewer/mermaid.js");
  assert.equal(fade("#222222", 0.4), "#22222266");
  assert.equal(fade("#0000000c", 0.5), "#00000006");
  assert.equal(fade("#ffffff18", 1), "#ffffff18");
  assert.equal(fade("#abc", 1), "#aabbccff");
  assert.equal(fade("#abc8", 0.5), "#aabbcc44");
  assert.equal(fade("not-a-color", 0.4), "not-a-color");
  for (const out of [fade("#00000017", 0.6), fade("#123456", 0.33)]) assert.match(out, /^#[0-9a-f]{8}$/);
});
