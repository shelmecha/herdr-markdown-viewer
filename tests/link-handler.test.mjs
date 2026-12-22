import * as data from "../mods/file-viewer/data.js";
import * as formats from "../mods/file-viewer/formats.js";
import * as parquet from "../mods/file-viewer/parquet.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  fileUrlToPath,
  editorUrlToPath,
  extractMarkdownHeadingAnchor,
  resolveTerminalMarkdownLink,
} from "../mods/file-viewer/markdown.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOD_DIR = path.resolve(__dirname, "../mods/file-viewer");

// Build an isolated module evaluator with custom mocked `herdr` / `gpui-*` host bindings
// and isolated `globalThis` + `localStorage` without experimental VM flags.
function makeIsolatedModHarness({ api, storageMap, failBySpaceSet = () => false, nowFn = () => Date.now() }) {
  const markdownSrc = fs.readFileSync(path.join(MOD_DIR, "markdown.js"), "utf8");
  const linkSrc = fs.readFileSync(path.join(MOD_DIR, "link.js"), "utf8");
  const mainSrc = fs.readFileSync(path.join(MOD_DIR, "main.js"), "utf8");

  function stripExportsAndImports(code, extraDeps) {
    let transformed = code
      .replace(/^import\s+\*\s+as\s+([A-Za-z0-9_]+)\s+from\s+"([^"]+)";?\s*$/gm, (_m, ns, spec) => `const ${ns} = __deps[${JSON.stringify(spec)}];`)
      .replace(/^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";?\s*$/gm, (_m, names, spec) => {
        const cleanNames = names.split(",").map((s) => s.trim().replace(/\s+as\s+/, ": ")).filter(Boolean).join(", ");
        return `const { ${cleanNames} } = __deps[${JSON.stringify(spec)}];`;
      })
      .replace(/^export\s+default\s+class\s+/gm, "const __defaultExport = class ")
      .replace(/^export\s+async\s+function\s+([A-Za-z0-9_]+)/gm, "async function $1")
      .replace(/^export\s+function\s+([A-Za-z0-9_]+)/gm, "function $1")
      .replace(/^export\s+const\s+([A-Za-z0-9_]+)/gm, "const $1");
    return new Function("__deps", "globalThis", "localStorage", "Date", `${transformed}\nreturn { ${extraDeps} };`);
  }

  const evalMarkdown = stripExportsAndImports(
    markdownSrc,
    "MD_RE, TASK_LINE_RE, INLINE, LINE, joinPath, normSlash, normKey, parentDir, toLF, detectEol, restoreEol, resolveLinkTarget, resolveWikilinkTargets, isWatchedByFilesTree, parseCalloutBlock, parseFrontmatterProperties, extractDisplayMath, parseMarkdownBlocks, serializeBlocks, headingSlug, stripExtendedComments, extractFootnoteDefinitions, formatMathUnicode, footnoteAnchor, transformExtendedMarkdown, extractOutlineTree, filterOutlineTree, collectParentIds, toggleTaskLineInBlock, listFenceFlags, applyFormatToState, parseOpenCommandArg, resolveTerminalMarkdownLink",
  );
  const evalLink = stripExportsAndImports(linkSrc, "handleLink");
  const evalMain = stripExportsAndImports(mainSrc, "default: __defaultExport");

  function makeLocalStorage() {
    return {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => {
        if (k === "bySpace" && failBySpaceSet()) throw new Error("Simulated storage quota failure");
        storageMap.set(k, String(v));
      },
    };
  }

  function makeFakeDate() {
    return class FakeDate extends Date {
      static now() { return nowFn(); }
    };
  }

  return {
    instantiateLink(isolatedGlobal = {}) {
      const FakeDate = makeFakeDate();
      const ls = makeLocalStorage();
      const md = evalMarkdown({}, isolatedGlobal, ls, FakeDate);
      return evalLink({ herdr: api, "./markdown.js": md }, isolatedGlobal, ls, FakeDate);
    },
    instantiateViewer(sharedGlobal = {}) {
      const FakeDate = makeFakeDate();
      const ls = makeLocalStorage();
      const md = evalMarkdown({}, sharedGlobal, ls, FakeDate);
      const gpuiKit = { View: class {}, div: () => ({}), svg: () => ({}), image: () => ({}) };
      const mermaidStub = {
        extractMermaidSource: () => null,
        extractLinkDefinitions: () => "",
        withLinkDefs: (t) => t,
        fnv1aHex: () => "0",
        toggleBoundedSet: () => {},
        mermaidCacheKey: () => "k",
        scaleSvgForDisplay: (s) => s,
        deriveMermaidPalette: () => ({}),
        compileMermaidSvg: () => ({ ok: false }),
      };
      const gpuiBase = {
        v_flex: () => ({}),
        h_flex: () => ({}),
        Editor: { new: () => ({}) },
        EditorState: {
          new: () => ({
            on() {},
            focus() {},
            blur() {},
            release() {},
            value: () => "",
            set_value() {},
            set_selected_range() {},
          }),
        },
        Input: { new: () => ({}) },
        InputState: {
          new: () => ({
            on() {},
            focus() {},
            blur() {},
            release() {},
            value: () => "",
            set_value() {},
          }),
        },
        TextView: { markdown: () => ({}) },
        ScrollHandle: { new: () => ({ scroll_to_item(i) { sharedGlobal.__scrolledTo = i; }, release() {} }) },
      };
      return evalMain(
        {
          "gpui-kit": gpuiKit,
          "gpui-base": gpuiBase,
          herdr: api,
          "fs/promises": {},
          "./markdown.js": md,
          "./data.js": data,
          "./formats.js": formats,
          "./parquet.js": parquet,
          zlib: {},
          crypto: {},
          "./mermaid.js": mermaidStub,
        },
        sharedGlobal,
        ls,
        FakeDate,
      ).default;
    },
  };
}

test("URI, editor scheme, heading-anchor, $HOME, cross-OS SSH, and floating null-cwd rules", () => {
  assert.equal(fileUrlToPath("file:C:/repo/a.md"), "C:/repo/a.md");
  assert.equal(fileUrlToPath("file://C:/repo/a.md"), "C:/repo/a.md");
  assert.equal(fileUrlToPath("file:///c%3A/repo/a.md"), "c:/repo/a.md");
  assert.equal(editorUrlToPath("vscode://file/C:/repo/docs/guide.md:42:7"), "C:/repo/docs/guide.md");
  assert.equal(editorUrlToPath("cursor://file/Users/me/notes.mdx:10", { windows: false }), "/Users/me/notes.mdx");

  assert.equal(extractMarkdownHeadingAnchor("GUIDES/CLAUDE.md#decisions-and-questions"), "decisions-and-questions");
  assert.equal(extractMarkdownHeadingAnchor("file:///C:/repo/CLAUDE.md#multi-session-rules"), "multi-session-rules");
  assert.equal(extractMarkdownHeadingAnchor("GUIDES/CLAUDE.md#L10-L20"), null);
  assert.equal(extractMarkdownHeadingAnchor("file:///c:/repo/R%C3%A9%20%28A%29%23x.md"), null);

  const spaces = [
    { id: "a", active: true, folder: "C:/repo", machine: null, tabs: [{ id: "tb1", active: true }] },
  ];
  const panes = [{ pane: "p1", tab: "tb1", cwd: "C:/repo" }];

  // 1. file:C:/repo/a.md and file:///C:/repo/a.md:12:4
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "file:C:/repo/a.md", path: null },
      source: { space: "a", cwd: "C:/repo" },
      spaces,
      platform: "windows",
    })?.absPath,
    "C:/repo/a.md",
  );
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "file:///C:/repo/a.md:12:4", path: null },
      source: { space: "a", cwd: "C:/repo" },
      spaces,
      platform: "windows",
    })?.absPath,
    "C:/repo/a.md",
  );

  // 2. vscode://file/ and cursor://file/ URLs + #heading-slug + (line,col)
  const vscHit = resolveTerminalMarkdownLink({
    link: { kind: "url", raw: "vscode://file/C:/repo/docs/README.md:15:3#quick-start", url: "vscode://file/C:/repo/docs/README.md:15:3#quick-start" },
    source: { space: "a", cwd: "C:/repo", machine: null },
    spaces,
    platform: "windows",
  });
  assert.deepEqual(vscHit, {
    spaceId: "a",
    spaceActive: true,
    root: "C:/repo",
    path: "docs/README.md",
    absPath: "C:/repo/docs/README.md",
    on: null,
    anchor: "quick-start",
  });

  const msbuildHit = resolveTerminalMarkdownLink({
    link: { kind: "file", raw: "docs/PLAN.md(43,12)#phase-1", path: null },
    source: { space: "a", cwd: "C:/repo", machine: null },
    spaces,
    platform: "windows",
  });
  assert.deepEqual(msbuildHit, {
    spaceId: "a",
    spaceActive: true,
    root: "C:/repo",
    path: "docs/PLAN.md",
    absPath: "C:/repo/docs/PLAN.md",
    on: null,
    anchor: "phase-1",
  });

  // 3. $HOME expansion locally; rejected on remote SSH
  const envHit = resolveTerminalMarkdownLink({
    link: { kind: "file", raw: "$HOME/.claude/USER.md", path: null },
    source: { space: "a", cwd: "C:/repo", machine: null },
    spaces,
    panes,
    homeDir: "C:/Users/demo",
    platform: "windows",
  });
  assert.equal(envHit?.absPath, "C:/Users/demo/.claude/USER.md");
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "$HOME/.claude/USER.md", path: null },
      source: { space: "a", cwd: "/home/x", machine: "ssh" },
      spaces,
      homeDir: "C:/Users/demo",
      platform: "windows",
    }),
    null,
  );

  // 4. Local Windows drive / SMB UNC file: URIs rejected when clicked inside a POSIX remote SSH terminal
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "file:///C:/repo/a.md", path: null },
      source: { space: "a", cwd: "/home/x", machine: "ssh" },
      spaces,
      platform: "windows",
    }),
    null,
  );
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "file://host/share/Doc.md", path: null },
      source: { space: "a", cwd: "/home/x", machine: "ssh" },
      spaces,
      platform: "windows",
    }),
    null,
  );
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "C:/Users/a.md", path: null },
      source: { space: "a", cwd: "/home/x", machine: "ssh" },
      spaces,
      platform: "windows",
    }),
    null,
  );

  // 5. Unattached or null-cwd terminal refuses ambiguous relative paths (never guesses another pane's cwd), allows absolute
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "./x.md", path: null },
      source: { space: null, cwd: null, machine: null },
      spaces,
      platform: "windows",
    }),
    null,
  );
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "docs/a.md", path: null },
      source: { space: "a", cwd: null, machine: null },
      spaces,
      panes: [{ pane: "p1", tab: "tb1", cwd: "C:/repo/docs" }],
      platform: "windows",
    }),
    null,
  );
  assert.equal(
    resolveTerminalMarkdownLink({
      link: { kind: "file", raw: "file:///C:/repo/x.md", path: null },
      source: { space: null, cwd: null, machine: null },
      spaces,
      platform: "windows",
    })?.absPath,
    "C:/repo/x.md",
  );
});

test("isolated-VM handleLink concurrency, multi-Space mailbox, layout switch, directory .md, and dirty/storage resilience", async () => {
  const spaces = [
    { id: "a", active: true, folder: "C:/repo", machine: null, tabs: [] },
    { id: "b", active: false, folder: "C:/other", machine: null, tabs: [] },
  ];
  let tree = { id: "viewer", hidden: true };
  const sharedStore = new Map();
  const storageMap = new Map();
  const pendingReads = [];
  const runs = [];
  let time = 1000;
  let failBySpace = false;
  let allowTheme = false;
  const STOP_RENDER = Symbol("stop-render-at-theme");

  const api = {
    spaces: () => spaces,
    panes: () => [],
    focused: () => null,
    home: () => "C:/Users/demo",
    layout: () => tree,
    window: () => ({ platform: "windows" }),
    settings: () => ({}),
    checking: () => false,
    props: () => ({ bare: true }),
    shared: (k) => sharedStore.get(k),
    setShared: (k, v) => { sharedStore.set(k, v); return null; },
    readTextFile: (p) => new Promise((resolve, reject) => pendingReads.push({ p, resolve, reject })),
    writeTextFile: async () => null,
    watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
    run: (name, args) => { runs.push([name, args]); return null; },
    nextCommand: () => new Promise(() => {}),
    theme: () => {
      if (!allowTheme) throw STOP_RENDER;
      return { ansi1: "#1", ansi2: "#2", ansi3: "#3", ansi4: "#4", ansi5: "#5", ansi6: "#6", dim: "#7", foreground: "#8" };
    },
  };

  const harness = makeIsolatedModHarness({
    api,
    storageMap,
    failBySpaceSet: () => failBySpace,
    nowFn: () => time,
  });

  // 1. Out-of-order completion across completely isolated VMs (both same-ms and advancing clock):
  //    Click 1 (slow.md) starts BEFORE Click 2 (fast.md), finishes AFTER Click 2 -> fast.md MUST win.
  const pSlow = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "slow.md", path: "C:/repo/slow.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  const pFast = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "fast.md", path: "C:/repo/fast.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  time = 1005;
  pendingReads[1].resolve("# Fast");
  await pFast;
  time = 1050;
  pendingReads[0].resolve("# Slow");
  await pSlow;
  assert.equal(sharedStore.get("fileViewer.openLinks").a.path, "fast.md");

  // 2. Per-Space non-interference + Multi-Space cold mailbox:
  //    An in-flight slow read in Space B is NOT cancelled when Space A clicks and finishes first!
  const pSlowSpaceB = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "b.md", path: "C:/other/b.md" },
    source: { space: "b", cwd: "C:/other" },
  });
  const pFastSpaceA = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "a.md", path: "C:/repo/a.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  time = 1100;
  pendingReads.at(-1).resolve("# A");
  await pFastSpaceA;
  time = 1200;
  pendingReads.at(-2).resolve("# B");
  await pSlowSpaceB;
  assert.equal(sharedStore.get("fileViewer.openLinks").b.path, "b.md");
  assert.equal(sharedStore.get("fileViewer.openLinks").a.path, "a.md");

  // 3. Layout switched away from #viewer while readTextFile is in flight -> passes cleanly without layout.show or state mutation
  runs.length = 0;
  const pSwitchLayout = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "late.md", path: "C:/repo/late.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  tree = { id: "terminals-only" };
  pendingReads.at(-1).resolve("# Late");
  assert.equal(await pSwitchLayout, "pass");
  assert.deepEqual(runs, []);

  // 4. Directory ending in .md (Not a regular file) passes through to OS opener;
  //    verified >1 MiB .md file is handled by #viewer (not leaked to external app).
  tree = { id: "viewer", hidden: true };
  const pDirMd = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "folder.md", path: "C:/repo/folder.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).reject(new Error("Not a regular file"));
  assert.equal(await pDirMd, "pass");

  const pHugeMd = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "huge.md", path: "C:/repo/huge.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).reject(new Error("Text file exceeds 1 MiB"));
  assert.equal(await pHugeMd, "handled");
  assert.equal(sharedStore.get("fileViewer.openLinks").a.path, "huge.md");

  // Re-open a.md cleanly before testing dirty buffer protection below
  const pRestoreA = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "a.md", path: "C:/repo/a.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).resolve("# A");
  await pRestoreA;

  // 5. Dirty buffer protection + storage failure retry on restart
  const viewerGlobal = {};
  const ViewerClass = harness.instantiateViewer(viewerGlobal);
  const cx = { timer: { every() {} }, spawn() {}, notify() {} };
  const v = new ViewerClass();
  v.init({}, cx);
  const loaded = [];
  v.loadEntry = (entry) => {
    loaded.push(entry?.path);
    v.loadedEntry = entry;
    v.loadedKey = v.canonicalKey(entry);
    v.loadedSpaceId = "a";
    v.dirty = false;
    v.persistBySpace();
    if (entry?.linkId) v.markSpaceLinkConsumed("a", entry.linkId);
  };
  const renderStop = (inst) => {
    try { inst.render(cx); } catch (e) { if (e !== STOP_RENDER) throw e; }
  };

  renderStop(v);
  assert.equal(loaded.at(-1), "a.md");

  // Make a.md dirty, then send b2.md via openLinks -> pendingSwitch prompts, localStorage keeps a.md!
  v.dirty = true;
  time = 2000;
  sharedStore.set("fileViewer.openLinks", {
    ...sharedStore.get("fileViewer.openLinks"),
    a: { root: "C:/repo", path: "b2.md", on: null, seq: 2000 },
  });
  renderStop(v);
  assert.equal(v.pendingSwitch?.path, "b2.md");
  assert.equal(JSON.parse(storageMap.get("bySpace")).a.path, "a.md");

  // Simulate storage failure on clean c.md, then restart -> c.md is NOT lost and loads after restart!
  v.dirty = false;
  v.pendingSwitch = null;
  failBySpace = true;
  sharedStore.set("fileViewer.openLinks", {
    ...sharedStore.get("fileViewer.openLinks"),
    a: { root: "C:/repo", path: "c.md", on: null, seq: 3000 },
  });
  // Intercept loadEntry so it doesn't clear failBySpace prematurely
  v.loadEntry = () => {};
  renderStop(v);
  failBySpace = false;

  const RestartedClass = harness.instantiateViewer({});
  const v2 = new RestartedClass();
  v2.init({}, cx);
  let restartedLoaded = null;
  v2.loadEntry = (entry) => {
    restartedLoaded = entry?.path ?? null;
    v2.loadedEntry = entry;
    v2.loadedKey = v2.canonicalKey(entry);
    v2.loadedSpaceId = "a";
    v2.persistBySpace();
    if (entry?.linkId) v2.markSpaceLinkConsumed("a", entry.linkId);
  };
  renderStop(v2);
  assert.equal(restartedLoaded, "c.md");

  // 6. Backward wall-clock jump resilience (both when shared.json keeps openLinks AND when shared.json is cleared):
  time = 500; // Clock jumped backward well below 3000!
  const pClockBack = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "clock-back.md", path: "C:/repo/clock-back.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).resolve("# Clock Back");
  await pClockBack;
  renderStop(v2);
  assert.equal(restartedLoaded, "clock-back.md");

  // And if shared.json was wiped while clock is at 500 AND a cold click lands BEFORE viewer init(),
  // startup drops the stale 3001 consumed marker (3001 > 500) and opens the cold-clicked file:
  sharedStore.clear();
  const pAfterWipe = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "after-wipe.md", path: "C:/repo/after-wipe.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).resolve("# After Wipe");
  await pAfterWipe;
  const WipedRestartClass = harness.instantiateViewer({});
  const v3 = new WipedRestartClass();
  v3.init({}, cx);
  let wipedLoaded = null;
  v3.loadEntry = (entry) => {
    wipedLoaded = entry?.path ?? null;
    v3.loadedEntry = entry;
    v3.loadedKey = v3.canonicalKey(entry);
    v3.loadedSpaceId = "a";
    v3.persistBySpace();
    if (entry?.linkId) v3.markSpaceLinkConsumed("a", entry.linkId);
  };
  renderStop(v3);
  assert.equal(wipedLoaded, "after-wipe.md");

  // Live viewer in isolated VM also accepts a new click after shared.json wipe + backward clock jump:
  sharedStore.clear();
  time = 100;
  const pLiveWipe = harness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "live-wipe.md", path: "C:/repo/live-wipe.md" },
    source: { space: "a", cwd: "C:/repo" },
  });
  pendingReads.at(-1).resolve("# Live Wipe");
  await pLiveWipe;
  renderStop(v3);
  assert.equal(wipedLoaded, "live-wipe.md");

  // Opening a newer file from the Files tree (no linkId, higher seq) and restarting NEVER replays the old Ctrl-click:
  const v3Bus = Object.getOwnPropertySymbols(globalThis).length >= 0
    ? (() => {
        // Simulate Files tree click on v3's bus:
        time = 9000;
        const treeEntry = { root: "C:/repo", path: "from-tree.md", on: null, seq: 9000 };
        v3.loadedEntry = treeEntry;
        v3.loadedKey = v3.canonicalKey(treeEntry);
        v3.loadedSpaceId = "a";
        storageMap.set("bySpace", JSON.stringify({ a: treeEntry }));
      })()
    : null;
  void v3Bus;
  const TreeRestartClass = harness.instantiateViewer({});
  const vTree = new TreeRestartClass();
  vTree.init({}, cx);
  let treeRestartLoaded = null;
  vTree.loadEntry = (entry) => { treeRestartLoaded = entry?.path ?? null; };
  renderStop(vTree);
  assert.equal(treeRestartLoaded, "from-tree.md");

  // Upgrading from legacy openLink + numeric consumedLinkSeq ALSO preserves bySpace's tree.md without replaying link.md:
  const upgradeShared = new Map([["fileViewer.openLink", { spaceId: "a", root: "C:/repo", path: "legacy-link.md", on: null, seq: 5000 }]]);
  const upgradeStorage = new Map([
    ["consumedLinkSeq", "5000"],
    ["bySpace", JSON.stringify({ a: { root: "C:/repo", path: "tree.md", on: null, seq: 9000 } })],
  ]);
  const upgradeHarness = makeIsolatedModHarness({
    api: { ...api, shared: (k) => upgradeShared.get(k), setShared: (k, val) => { upgradeShared.set(k, val); return null; } },
    storageMap: upgradeStorage,
    nowFn: () => 9100,
  });
  const UpgradeViewerClass = upgradeHarness.instantiateViewer({});
  const vUpgrade = new UpgradeViewerClass();
  vUpgrade.init({}, cx);
  let upgradeLoaded = null;
  vUpgrade.loadEntry = (entry) => { upgradeLoaded = entry?.path ?? null; };
  renderStop(vUpgrade);
  assert.equal(upgradeLoaded, "tree.md");

  // 7. Clicking a #heading anchor in Visual Edit mode activates and scrolls to the heading block without throwing:
  allowTheme = true;
  const anchorGlobal = {};
  const AnchorViewerClass = harness.instantiateViewer(anchorGlobal);
  const v4 = new AnchorViewerClass();
  v4.init({}, cx);
  v4.loadedSpaceId = "a";
  v4.loadedEntry = { root: "C:/repo", path: "after-wipe.md", on: null, seq: 600 };
  v4.loadedKey = v4.canonicalKey(v4.loadedEntry);
  v4.applyLoadedText("# Intro\n\nBody\n\n## Decisions and questions\n\nDetails\n", true);
  v4.enterEditMode("visual", cx);
  assert.doesNotThrow(() => v4.openAnchor("decisions-and-questions", cx));
  assert.equal(v4.activeBlock, 2);
  assert.equal(anchorGlobal.__scrolledTo, 2);
});

test("isolated-VM file-viewer.open preserves literal # / ? filenames and resolves heading vs disk probes", async () => {
  const cmds = [];
  const nextCmd = () => new Promise((resolve) => { cmds.push(resolve); });
  const disk = new Map([
    ["/work/p/notes#draft.md", "# Draft"],
    ["/work/p/notes?draft.md", "# Query"],
    ["/work/p/docs/guide.md", "# Top\n\n## Setup\n\nSteps"],
    ["/work/p/notes.md#backup", "# Literal Backup"],
    ["/work/p/newer.md", "# Newer"],
    ["/work/p/newer-iso.md", "# Newer Iso"],
  ]);
  const readPaths = [];
  let currentActiveSpace = "a";
  const runs = [];
  const rejectReads = new Map();
  const deferredReads = new Map();
  const sharedMap = new Map();
  const openGlobal = {};
  const openStorage = new Map();
  const openHarness = makeIsolatedModHarness({
    api: {
      spaces: () => [
        { id: "a", active: currentActiveSpace === "a", folder: "/work/p", machine: null, tabs: [] },
        { id: "b", active: currentActiveSpace === "b", folder: "/work/b", machine: null, tabs: [] },
      ],
      panes: () => [],
      focused: () => null,
      home: () => "/home/me",
      layout: () => ({ id: "viewer", hidden: false }),
      window: () => ({ platform: "linux" }),
      settings: () => ({}),
      checking: () => false,
      props: () => ({ bare: true }),
      shared: (k) => sharedMap.get(k),
      setShared: (k, v) => { sharedMap.set(k, v); return null; },
      readTextFile: (p) => {
        readPaths.push(p);
        if (rejectReads.has(p)) return Promise.reject(rejectReads.get(p));
        if (deferredReads.has(p)) return deferredReads.get(p).promise;
        return Promise.resolve(disk.has(p) ? disk.get(p) : null);
      },
      writeTextFile: async () => null,
      watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
      run: (name, args) => { runs.push([name, args]); return null; },
      nextCommand: nextCmd,
      theme: () => ({ ansi1: "#1", ansi2: "#2", ansi3: "#3", ansi4: "#4", ansi5: "#5", ansi6: "#6", dim: "#7", foreground: "#8" }),
    },
    storageMap: openStorage,
  });

  const makeDeferred = (p) => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const d = { promise, resolve, reject };
    deferredReads.set(p, d);
    return d;
  };

  const OpenViewerClass = openHarness.instantiateViewer(openGlobal);
  const v = new OpenViewerClass();
  const cmdsDone = [];
  const spawnCx = {
    timer: { every() {} },
    spawn(fn) {
      cmdsDone.push(fn(spawnCx));
    },
    notify() {},
  };
  v.init({}, spawnCx);
  // Note: init() already calls startWakeLoop, startDiskWatchBridge, and listenCommands in that order;
  // track only the listenCommands task (`cmdsDone[2]`) so resolve-on-close settles cleanly.
  const cmdTask = cmdsDone[2];

  const sym = Symbol.for("herdr.fileViewer.bus.v2");
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };

  cmds.shift()("open:notes#draft.md");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes#draft.md");

  cmds.shift()("open:notes?draft.md");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes?draft.md");

  cmds.shift()("open:docs/guide.md:12:4#setup");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "docs/guide.md");
  assert.equal(openGlobal[sym].bySpace.a.anchor, "setup");

  cmds.shift()("open:notes.md#backup");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes.md#backup");
  assert.equal(openGlobal[sym].bySpace.a.anchor, undefined);
  assert.ok(readPaths.includes("/work/p/notes.md#backup"));
  assert.ok(readPaths.includes("/work/p/docs/guide.md:12:4#setup"));

  // Same-VM terminal-link click during slow open:notes.md#slow1 probe supersedes the probe:
  const dSlow1 = makeDeferred("/work/p/notes.md#slow1");
  cmds.shift()("open:notes.md#slow1");
  await settle();
  const linkSame = openHarness.instantiateLink(openGlobal);
  assert.equal(
    await linkSame.handleLink({
      link: { kind: "file", raw: "newer.md", path: "/work/p/newer.md" },
      source: { space: "a", cwd: "/work/p" },
    }),
    "handled",
  );
  assert.equal(openGlobal[sym].bySpace.a.path, "newer.md");
  dSlow1.resolve("# Late Slow 1");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "newer.md");

  // Isolated-VM terminal-link click (separate globalThis) during slow open:notes.md#slow2 also supersedes via openLinks/linkIntent:
  const dSlow2 = makeDeferred("/work/p/notes.md#slow2");
  cmds.shift()("open:notes.md#slow2");
  await settle();
  const linkIso = openHarness.instantiateLink({});
  assert.equal(
    await linkIso.handleLink({
      link: { kind: "file", raw: "newer-iso.md", path: "/work/p/newer-iso.md" },
      source: { space: "a", cwd: "/work/p" },
    }),
    "handled",
  );
  v.syncOpenLinkRequest(openGlobal[sym]);
  assert.equal(openGlobal[sym].bySpace.a.path, "newer-iso.md");
  dSlow2.resolve("# Late Slow 2");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "newer-iso.md");

  // Rapid second open:notes#draft.md while open:notes.md#slow3 is in flight executes without waiting and supersedes slow3:
  const dSlow3 = makeDeferred("/work/p/notes.md#slow3");
  cmds.shift()("open:notes.md#slow3");
  await settle();
  cmds.shift()("open:notes#draft.md");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes#draft.md");
  dSlow3.resolve("# Late Slow 3");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes#draft.md");

  // 4. Watcher invalidation during in-flight open probe prevents seeding stale cached text:
  const dWatch = makeDeferred("/work/p/doc.md#watch");
  cmds.shift()("open:doc.md#watch");
  await settle();
  openGlobal[sym].watchGen++;
  openGlobal[sym].watchEpoch++;
  openGlobal[sym].onDiskChange?.(["/work/p/doc.md#watch"]);
  deferredReads.delete("/work/p/doc.md#watch");
  disk.set("/work/p/doc.md#watch", "# Fresh Disk");
  dWatch.resolve("# Stale Probe");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "doc.md#watch");
  v.loadEntry(openGlobal[sym].bySpace.a, spawnCx);
  await settle();
  assert.equal(v.workingText, "# Fresh Disk");

  // 5. Reverse cross-VM ordering: older isolated-VM handleLink started BEFORE newer open:/close cannot overwrite it:
  const dRev = makeDeferred("/work/p/older-rev.md");
  const pOldIsoClick = openHarness.instantiateLink({}).handleLink({
    link: { kind: "file", raw: "older-rev.md", path: "/work/p/older-rev.md" },
    source: { space: "a", cwd: "/work/p" },
  });
  cmds.shift()("open:notes#draft.md");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "notes#draft.md");
  dRev.resolve("# Old Rev");
  assert.equal(await pOldIsoClick, "handled");
  v.syncOpenLinkRequest(openGlobal[sym]);
  assert.equal(openGlobal[sym].bySpace.a.path, "notes#draft.md");

  // 6. Active-Space close routing after switching a -> b before render() preserves dirty edits in a:
  v.activeSpaceId = "a";
  v.loadedSpaceId = "a";
  v.loadedEntry = { root: "/work/p", path: "notes#draft.md", on: null, seq: 1 };
  v.loadedKey = v.canonicalKey(v.loadedEntry);
  v.diskText = "# Draft";
  v.workingText = "# Edited Draft";
  v.dirty = true;
  currentActiveSpace = "b";
  runs.length = 0;
  const dHoldB = makeDeferred("/work/b/doc.md#hold");
  cmds.shift()("open:doc.md#hold");
  await settle();
  cmds.shift()("close");
  await settle();
  dHoldB.resolve("# Late B");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a?.path, "notes#draft.md");
  assert.equal(openGlobal[sym].bySpace.b, undefined);
  assert.equal(v.spaceBuffers.get("a")?.dirty, true);
  assert.ok(runs.some(([fn, arg]) => fn === "layout.hide" && arg?.id === "viewer"));

  // 7. Oversize literal file error preserves literal target rather than silently opening stripped basename:
  currentActiveSpace = "a";
  v.dirty = false;
  rejectReads.set("/work/p/big.md#v2", new Error("Text file exceeds 1 MiB"));
  cmds.shift()("open:big.md#v2");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "big.md#v2");
  assert.equal(openGlobal[sym].bySpace.a.anchor, undefined);

  // 8. UTF-8 read failure on literal doc.md#bad keeps doc.md#bad rather than falling back to doc.md:
  rejectReads.set("/work/p/doc.md#bad", new Error("stream did not contain valid UTF-8"));
  cmds.shift()("open:doc.md#bad");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "doc.md#bad");

  // 8b. EACCES error mentioning #ENOENT in filename keeps guide.md#ENOENT (not guide.md):
  rejectReads.set("/work/p/guide.md#ENOENT", new Error("EACCES: permission denied, open '/work/p/guide.md#ENOENT'"));
  cmds.shift()("open:guide.md#ENOENT");
  await settle();
  assert.equal(openGlobal[sym].bySpace.a.path, "guide.md#ENOENT");

  // 9. handleLink completing after watchGen++ does not seed stale text into bus.cache:
  openGlobal[sym].cache.clear();
  const dLinkWatch = makeDeferred("/work/p/link-watch.md");
  const pLinkWatch = openHarness.instantiateLink(openGlobal).handleLink({
    link: { kind: "file", raw: "link-watch.md", path: "/work/p/link-watch.md" },
    source: { space: "a", cwd: "/work/p" },
  });
  openGlobal[sym].watchGen++;
  dLinkWatch.resolve("# Stale Link Text");
  await pLinkWatch;
  assert.equal(openGlobal[sym].cache.has("|/work/p/link-watch.md"), false);

  // 10. Stale legacy openLink does not overwrite consumedLinkIdsBySpace[a] for the newer openLinks entry:
  const newerId = "5000-new";
  v.consumedLinkIdsBySpace.a = newerId;
  sharedMap.set("fileViewer.linkIntentBySpace", { a: 6000 });
  sharedMap.set("fileViewer.openLinks", { a: { root: "/work/p", path: "new.md", on: null, seq: 6000, linkId: newerId } });
  sharedMap.set("fileViewer.openLink", { spaceId: "a", root: "/work/p", path: "old-legacy.md", on: null, seq: 1000, linkId: "1000-old" });
  v.syncOpenLinkRequest(openGlobal[sym]);
  assert.equal(v.consumedLinkIdsBySpace.a, newerId);

  // 11. Save & Close in Space a finishing after A -> edit B -> switch back to A pre-render preserves B's dirty live buffer:
  currentActiveSpace = "a";
  v.activeSpaceId = "b";
  v.loadedSpaceId = "b";
  v.loadedEntry = { root: "/work/b", path: "edit-b.md", on: null, seq: 1 };
  v.loadedKey = v.canonicalKey(v.loadedEntry);
  v.diskText = "# B Orig";
  v.workingText = "# B Unsaved Edits";
  v.dirty = true;
  openGlobal[sym].bySpace.a = { root: "/work/p", path: "notes#draft.md", on: null, seq: 7000 };
  v.closeViewer(true, spawnCx, "a", v.canonicalKey(openGlobal[sym].bySpace.a));
  assert.equal(v.dirty, true);
  assert.equal(v.workingText, "# B Unsaved Edits");
  assert.equal(openGlobal[sym].bySpace.a, undefined);

  v.close();
  while (cmds.length) cmds.shift()("close");
  await cmdTask;
});

test("Back returns through followed links, per Space, and survives restart, Stay here and reopening the same file", async () => {
  const STOP = Symbol("stop");
  const spaces = [
    { id: "a", active: true, folder: "C:/repo", machine: null, tabs: [] },
    { id: "b", active: false, folder: "C:/other", machine: null, tabs: [] },
  ];
  const files = { "C:/repo/one.md": "# One\n\nText\n\n[two](docs/two.md)", "C:/repo/docs/two.md": "# Two", "C:/repo/three.md": "# Three", "C:/other/b.md": "# B" };
  const storageMap = new Map(), sharedStore = new Map(), cmds = [];
  const api = {
    spaces: () => spaces, panes: () => [], focused: () => null, home: () => "C:/Users/demo",
    layout: () => ({ id: "viewer", hidden: false }), window: () => ({ platform: "windows" }), settings: () => ({}),
    checking: () => false, props: () => ({ bare: true }),
    shared: (k) => sharedStore.get(k), setShared: (k, v) => { sharedStore.set(k, v); return null; },
    readTextFile: async (p) => files[p.replaceAll("\\", "/")] ?? null,
    writeTextFile: async () => null,
    watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
    run: () => null, nextCommand: () => new Promise((resolve) => { cmds.push(resolve); }),
    theme: () => { throw STOP; },
  };
  const harness = makeIsolatedModHarness({ api, storageMap });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const cx = { timer: { every() {} }, spawn(fn) { void fn({ sleep: () => new Promise(() => {}), spawn: cx.spawn, notify() {} }); }, notify() {} };
  const render = async (v) => { try { v.render(cx); } catch (e) { if (e !== STOP) throw e; } await settle(); };
  const start = async (g = {}) => { const v = new (harness.instantiateViewer(g))(); v.init({}, cx); await render(v); return v; };
  const sym = Symbol.for("herdr.fileViewer.bus.v2");
  const open = (g, sid, root, path) => { const prev = g[sym].bySpace[sid]; g[sym].bySpace[sid] = { root, path, on: null, seq: (prev?.seq ?? Date.now()) + 1 }; };

  const g = {};
  let v = await start(g);
  assert.equal(v.backTarget(), null);
  open(g, "a", "C:/repo", "one.md");
  await render(v);
  assert.equal(v.loadedEntry.path, "one.md");
  assert.equal(v.backTarget(), null, "a file opened from Files has no Back");
  v.goBack(cx);
  await render(v);
  assert.equal(v.loadedEntry.path, "one.md");

  // Follow one -> docs/two -> three; a same-file link adds nothing.
  v.openLink("docs/two.md", cx, "2");
  await render(v);
  assert.equal(v.loadedEntry.path, "docs/two.md");
  v.openLink("two.md#two", cx, "0");
  await render(v);
  assert.equal(v.loadedEntry.back.length, 1);
  v.openLink("../three.md", cx, "0");
  await render(v);
  assert.equal(v.loadedEntry.path, "three.md");
  assert.deepEqual(v.loadedEntry.back.map((e) => e.path), ["one.md", "docs/two.md"]);

  // Opening the current file again from Files keeps the trail, also in storage after the next save.
  open(g, "a", "C:/repo", "three.md");
  await render(v);
  assert.equal(v.backTarget().path, "docs/two.md");
  assert.equal(g[sym].bySpace.a.back.length, 2);

  // Another Space has its own trail.
  spaces[0].active = false; spaces[1].active = true;
  open(g, "b", "C:/other", "b.md");
  await render(v);
  assert.equal(v.loadedEntry.path, "b.md");
  assert.equal(v.backTarget(), null);
  spaces[0].active = true; spaces[1].active = false;
  await render(v);
  assert.equal(v.backTarget().path, "docs/two.md");

  // Unsaved edits: Back asks first, and the trail stays until the switch happens.
  v.dirty = true;
  v.goBack(cx);
  await render(v);
  assert.equal(v.loadedEntry.path, "three.md");
  assert.equal(v.pendingSwitch.path, "docs/two.md");
  v.goBack(cx);
  await render(v);
  assert.equal(v.pendingSwitch.path, "docs/two.md", "a second press does not skip a file");
  assert.equal(JSON.parse(storageMap.get("bySpace")).a.back.length, 2);
  v.dirty = false;
  await render(v);
  assert.equal(v.loadedEntry.path, "docs/two.md");

  // Restart, then the `back` command returns to the block that held the link.
  const g2 = {};
  v = await start(g2);
  assert.equal(v.backTarget().path, "one.md");
  cmds.at(-1)("back");
  await settle();
  await render(v);
  assert.equal(v.loadedEntry.path, "one.md");
  assert.equal(v.backTarget(), null);
  assert.equal(g2.__scrolledTo, 2);
  assert.equal(v.loadedEntry.block, undefined);

  // A new file from Files starts over, and the trail is capped.
  for (let i = 0; i < 60; i++) { v.openLink(i % 2 ? "../one.md" : "docs/two.md", cx, "0"); await render(v); }
  assert.equal(v.loadedEntry.back.length, 50);
  open(g2, "a", "C:/repo", "three.md");
  await render(v);
  assert.equal(v.backTarget(), null);
});
