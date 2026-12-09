import test from "node:test";
import assert from "node:assert/strict";
import {
  normSlash, normKey, favItemKey, under, baseName, parentDir, parentHint, favoriteHint, resolveSpaceHome, resolveOpenTarget, resolvePathWindows, formatCopyPath, buildBreadcrumbs,
  parseFavoritesStore, serializeFavoritesStore, makeSpaceFolderKey, ensureSpaceRecord, isFavorited,
  addFavorite, removeFavorite, toggleFavorite, setFavoritesCollapsed, toggleFavFolderOpen,
  isWindowsTarget, encodeOpenFolderKey, decodeOpenFolderKey, syncFolderKey, pruneClosedSpaces, translatePickerPathForWsl,
} from "../mods/files-editor/favorites.js";

const space = { id: "first", folder: "C:/Work/Repo" };
const file = { path: "C:/Work/Repo/docs/guide.md", dir: false, now: 123 };
const folder = { path: "C:/Work/Repo/docs/", dir: true, now: 124 };

test("parsing handles empty, corrupt, unsupported and malformed stores", () => {
  const empty = { version: 1, bySpaceId: {}, byFolderKey: {} };
  for (const raw of [null, undefined, "", "{broken", "[]", "2", "null", '{"version":2}', '{"version":1,"bySpaceId":[],"byFolderKey":"x"}']) {
    assert.deepEqual(parseFavoritesStore(raw), empty);
  }

  const store = parseFavoritesStore(JSON.stringify({
    version: 1,
    bySpaceId: {
      invalid: [],
      first: {
        folderKey: 42,
        openFolders: [null, "|c:/work/repo/docs::", "|c:/work/repo/docs::"],
        items: [null, { path: 10 }, { path: "relative.md" },
          { path: "C:\\Work\\Repo\\docs\\", dir: true, on: false, addedAt: "yesterday" }],
      },
    },
    byFolderKey: { "|c:/work/repo": null },
  }));
  assert.deepEqual(store, {
    version: 1,
    bySpaceId: { first: {
      folderKey: null,
      collapsed: false,
      openFolders: [encodeOpenFolderKey("|c:/work/repo/docs", "")],
      items: [{ path: "C:/Work/Repo/docs", dir: true, on: null, addedAt: 0 }],
      hydrated: true,
    } },
    byFolderKey: { "|c:/work/repo": [] },
  });
  assert.deepEqual(parseFavoritesStore(serializeFavoritesStore(store)), store);
});

test("Space IDs isolate favorites, folding, and expansion", () => {
  const store = parseFavoritesStore(null);
  const other = { id: "second", folder: "D:/Different" };
  assert.deepEqual(ensureSpaceRecord(store, null), { record: null, mutated: false });
  assert.equal(ensureSpaceRecord(store, space).mutated, true);
  assert.equal(ensureSpaceRecord(store, space).mutated, false);
  addFavorite(store, space, file);
  addFavorite(store, other, folder);
  setFavoritesCollapsed(store, space, true);
  const folderKey = encodeOpenFolderKey(favItemKey(folder.path));
  toggleFavFolderOpen(store, other, folderKey);
  assert.deepEqual(store.bySpaceId.first.items.map((item) => item.path), [file.path]);
  assert.deepEqual(store.bySpaceId.second.items.map((item) => item.path), [normSlash(folder.path)]);
  assert.equal(store.bySpaceId.first.collapsed, true);
  assert.equal(store.bySpaceId.second.collapsed, false);
  assert.deepEqual(store.bySpaceId.first.openFolders, []);
  assert.deepEqual(store.bySpaceId.second.openFolders, [folderKey]);
});

test("recreated Space hydrates cloned pins and respects deliberate removal of the last favorite", () => {
  let store = parseFavoritesStore(null);
  addFavorite(store, space, file);
  addFavorite(store, space, folder);
  setFavoritesCollapsed(store, space, true);
  toggleFavFolderOpen(store, space, encodeOpenFolderKey(favItemKey(folder.path)));
  store = parseFavoritesStore(serializeFavoritesStore(store));
  const reopened = { id: "reopened", folder: "c:\\work\\repo\\" };
  const { record, mutated } = ensureSpaceRecord(store, reopened);
  assert.equal(mutated, true);
  assert.deepEqual(record.items, store.bySpaceId.first.items);
  assert.notEqual(record.items[0], store.bySpaceId.first.items[0]);
  assert.notEqual(record.items[0], store.byFolderKey[record.folderKey][0]);
  assert.equal(record.collapsed, false);
  assert.deepEqual(record.openFolders, []);
  assert.deepEqual(ensureSpaceRecord(store, { ...reopened, id: "remote", machine: "ssh" }).record.items, []);
  removeFavorite(store, reopened, file.path);
  removeFavorite(store, reopened, folder.path);
  assert.deepEqual(store.byFolderKey[record.folderKey], []);
  assert.deepEqual(ensureSpaceRecord(store, { ...reopened, id: "reopened-again" }).record.items, []);
  assert.equal(store.bySpaceId.first.items.length, 2);
});

test("the recorded home survives terminal cd and existing Spaces hydrate only when first created", () => {
  const store = parseFavoritesStore(null), fallback = { id: "fallback", machine: "dev" };
  assert.equal(makeSpaceFolderKey(null), null);
  assert.equal(makeSpaceFolderKey({ ...fallback, folder: "/Work/" }, "/tmp"), "dev|/tmp");
  assert.equal(ensureSpaceRecord(store, fallback, "/Work").record.folderKey, "dev|/Work");
  addFavorite(store, fallback, { ...file, on: "dev" }, "/Work/docs");
  assert.equal(ensureSpaceRecord(store, fallback, "/tmp").record.folderKey, "dev|/Work");
  assert.equal(store.byFolderKey["dev|/Work"].length, 1);
  const late = { id: "late", machine: "dev" };
  ensureSpaceRecord(store, late);
  const result = ensureSpaceRecord(store, late, "/Work");
  assert.equal(result.mutated, true);
  assert.equal(result.record.folderKey, "dev|/Work");
  assert.deepEqual(result.record.items, store.byFolderKey["dev|/Work"]);
  assert.equal(ensureSpaceRecord(store, { ...fallback, folder: "/Real" }, "/tmp").record.folderKey, "dev|/Work");
  const reopened = { id: "reopened", machine: "dev", folder: "/Old" };
  assert.deepEqual(ensureSpaceRecord(store, reopened, "/Work").record.items, store.bySpaceId.fallback.items);
});

test("favorite identity deduplicates slash and case variants and distinguishes machines", () => {
  const store = parseFavoritesStore(null), path = "c:\\work\\REPO\\DOCS\\";
  addFavorite(store, space, { ...folder, dir: false });
  addFavorite(store, space, { path, dir: true, now: 999 });
  const record = store.bySpaceId.first;
  assert.deepEqual(record.items, [{ path: normSlash(folder.path), dir: true, on: null, addedAt: 124 }]);
  assert.equal(isFavorited(record, path), true);
  assert.equal(isFavorited(record, path, "dev"), false);
  assert.deepEqual(toggleFavorite(store, space, { path, dir: true, on: "dev", now: 125 }), { favorited: true });
  assert.deepEqual(toggleFavorite(store, space, { path, dir: true }), { favorited: false });
  assert.equal(isFavorited(record, path), false);
  assert.equal(isFavorited(record, path, "dev"), true);
});

test("folder collapse prunes descendants only and removing a favorite prunes its expansion", () => {
  const store = parseFavoritesStore(null);
  addFavorite(store, space, folder);
  addFavorite(store, space, { ...folder, on: "dev" });
  const rk = favItemKey(folder.path), root = encodeOpenFolderKey(rk), remote = encodeOpenFolderKey(favItemKey(folder.path, "dev"));
  const sub = (s) => encodeOpenFolderKey(rk, s);
  const record = store.bySpaceId.first;
  for (const key of [root, sub("sub"), sub("sub/nested"), sub("subother"), remote]) {
    toggleFavFolderOpen(store, space, key);
  }
  toggleFavFolderOpen(store, space, sub("sub"));
  assert.deepEqual(record.openFolders, [root, sub("subother"), remote]);
  toggleFavFolderOpen(store, space, root);
  assert.deepEqual(record.openFolders, [remote]);
  toggleFavFolderOpen(store, space, root);
  toggleFavFolderOpen(store, space, sub("child"));
  removeFavorite(store, space, folder.path);
  assert.deepEqual(record.openFolders, [remote]);
  assert.equal(record.items.length, 1);
});

test("path helpers preserve roots, normalize Windows paths, and disambiguate favorite parents", () => {
  assert.equal(normSlash("C:\\Users\\demo\\Docs\\\\"), "C:/Users/demo/Docs");
  assert.equal(normKey("C:\\Users\\demo\\Docs\\"), "c:/users/demo/docs");
  assert.equal(normSlash("C:\\"), "C:/");
  assert.equal(normSlash("/"), "/");
  assert.equal(under("/", "/docs/notes.md"), "/docs/notes.md");
  assert.equal(under("C:\\", "docs\\notes.md"), "C:/docs/notes.md");
  assert.equal(under("\\\\Server\\Share\\", ""), "//Server/Share");
  assert.equal(baseName("C:/a/b/foo.md"), "foo.md");
  assert.equal(baseName("C:/"), "C:/");
  assert.equal(baseName("/"), "/");
  assert.equal(parentDir("C:/a/b/foo.md"), "C:/a/b");
  assert.equal(parentDir("C:/foo.md"), "C:/");
  assert.equal(parentDir("/foo.md"), "/");
  assert.equal(parentHint(file.path, "c:\\work\\repo"), "docs");
  assert.equal(parentHint("C:/Work/Repo/readme.md", space.folder), "");
  assert.equal(parentHint("D:/scratch/notes.md", space.folder), "scratch");
});

test("copied Windows paths use forward slashes and preserve drive and UNC roots", () => {
  const opts = { windows: true };
  assert.equal(formatCopyPath("C:\\Work\\Notes.md", null, opts), "C:/Work/Notes.md");
  assert.equal(formatCopyPath("C:\\Work\\Docs\\\\", null, opts), "C:/Work/Docs");
  assert.equal(formatCopyPath("C:/", null, opts), "C:/");
  assert.equal(formatCopyPath("C:\\", null, opts), "C:/");
  assert.equal(formatCopyPath("\\\\server\\share\\", null, opts), "//server/share");
  assert.equal(formatCopyPath("//server/share", null, opts), "//server/share");
});

test("copied POSIX and WSL paths preserve the root and literal backslashes", () => {
  const opts = { windows: false };
  assert.equal(formatCopyPath("/", null, opts), "/");
  assert.equal(formatCopyPath("/home/user/dir/", null, opts), "/home/user/dir");
  assert.equal(formatCopyPath("/home/user/a\\b.md", null, opts), "/home/user/a\\b.md");
  assert.equal(formatCopyPath("/mnt/c/a\\b.md", null, opts), "/mnt/c/a\\b.md");
  assert.equal(formatCopyPath("C:\\Work\\Notes.md", null, opts), "C:/Work/Notes.md");
});

test("copied remote paths use the target path style", () => {
  assert.equal(formatCopyPath("/home/user/a\\b.md", "dev", { windows: true }), "/home/user/a\\b.md");
  assert.equal(formatCopyPath("//home/user/dir/", "dev", { windows: true }), "/home/user/dir");
  assert.equal(formatCopyPath("D:\\Work\\Notes.md", "win", { windows: false }), "D:/Work/Notes.md");
  assert.equal(formatCopyPath("\\\\server\\share\\", "win", { windows: false }), "//server/share");
});

test("copy formatting ignores empty and non-string paths", () => {
  for (const value of ["", null, undefined, 42, false, {}]) {
    assert.equal(formatCopyPath(value), "");
  }
});

test("composed path style preserves remote/WSL UNC shares, navigated breadcrumbs, favorites, and POSIX backslashes", () => {
  const uncRoot = "\\\\server\\share\\Docs";
  const uncWin = resolvePathWindows(uncRoot, "win", { windows: false });
  assert.equal(uncWin, true);

  const rowPath = under(uncRoot, "Readme.md", { windows: uncWin });
  assert.equal(formatCopyPath(rowPath, "win", { windows: false, targetWindows: uncWin }), "//server/share/Docs/Readme.md");

  const crumbs = buildBreadcrumbs(uncRoot, { windows: uncWin });
  assert.equal(formatCopyPath(crumbs.at(-1).path, "win", { windows: false, targetWindows: uncWin }), "//server/share/Docs");

  // Navigating to the share breadcrumb keeps targetWindows=true even though its path starts with "//".
  const navRoot = crumbs[0].path;
  assert.equal(navRoot, "//server/share");
  const navWin = resolvePathWindows(navRoot, "win", { windows: false, targetWindows: uncWin });
  assert.equal(formatCopyPath(under(navRoot, "Docs", { windows: navWin }), "win", { windows: false, targetWindows: navWin }), "//server/share/Docs");

  // Both tree-pinned UNC items (windows: true) and legacy persisted raw UNC items preserve unc: true across JSON round-trips.
  const store = parseFavoritesStore(null);
  const winSpace = { id: "win-1", folder: uncRoot, machine: "win" };
  addFavorite(store, winSpace, { path: rowPath, dir: false, on: "win", windows: uncWin }, uncRoot, { windows: false });
  addFavorite(store, winSpace, { path: "/home/dev/plain.md", dir: false, on: "linux" }, "/home/dev", { windows: false });
  const reloaded = parseFavoritesStore(serializeFavoritesStore(store));
  const uncFav = reloaded.bySpaceId["win-1"].items.find((i) => i.path === "//server/share/Docs/Readme.md");
  const plainFav = reloaded.bySpaceId["win-1"].items.find((i) => i.path === "/home/dev/plain.md");
  assert.equal(uncFav?.unc, true);
  assert.equal("unc" in plainFav, false);
  assert.equal(formatCopyPath(uncFav.path, uncFav.on, { windows: false, targetWindows: Boolean(uncFav.unc) }), "//server/share/Docs/Readme.md");

  const legacyUnc = parseFavoritesStore(JSON.stringify({
    version: 1,
    bySpaceId: { s: { items: [{ path: uncRoot, dir: true, on: "win" }] } },
    byFolderKey: {},
  })).bySpaceId.s.items[0];
  assert.equal(legacyUnc.unc, true);
  assert.equal(formatCopyPath(legacyUnc.path, legacyUnc.on, { windows: false, targetWindows: Boolean(legacyUnc.unc) }), "//server/share/Docs");

  // Remote POSIX control: even on a Windows host (windows: true), // collapses and literal backslashes stay intact.
  const posixRoot = "//home/dev/dir";
  const posixWin = resolvePathWindows(posixRoot, "linux", { windows: false });
  assert.equal(posixWin, false);
  assert.equal(formatCopyPath(under(posixRoot, "a\\b.md", { windows: posixWin }), "linux", { windows: true, targetWindows: posixWin }), "/home/dev/dir/a\\b.md");
  const posixCrumb = buildBreadcrumbs("/home/dev/a\\b", { windows: posixWin }).at(-1).path;
  assert.equal(formatCopyPath(posixCrumb, "linux", { windows: true, targetWindows: posixWin }), "/home/dev/a\\b");
});

test("raw and normalized UNC roots pin, unpin, and deduplicate case-insensitively under WSL and remote Windows", () => {
  const uncRoot = "\\\\server\\share\\Docs";

  // WSL mode (windows: false, on: null): Pin current folder toggles cleanly on repeated clicks.
  const wslStore = parseFavoritesStore(null);
  const wslSpace = { id: "wsl-unc", folder: uncRoot, machine: null };
  const wslOpts = { windows: false };
  const wslRootWin = resolvePathWindows(uncRoot, null, wslOpts);
  assert.equal(isFavorited(wslStore.bySpaceId[wslSpace.id], uncRoot, null, { ...wslOpts, targetWindows: wslRootWin }), false);
  assert.equal(toggleFavorite(wslStore, wslSpace, { path: uncRoot, dir: true, on: null, windows: wslRootWin }, uncRoot, wslOpts).favorited, true);
  assert.equal(wslStore.bySpaceId[wslSpace.id].items.length, 1);
  assert.equal(isFavorited(wslStore.bySpaceId[wslSpace.id], uncRoot, null, { ...wslOpts, targetWindows: wslRootWin }), true);
  assert.equal(toggleFavorite(wslStore, wslSpace, { path: uncRoot, dir: true, on: null, windows: wslRootWin }, uncRoot, wslOpts).favorited, false);
  assert.equal(wslStore.bySpaceId[wslSpace.id].items.length, 0);

  // Remote Windows (on: "win"): immediate unpin, post-reload unpin from normalized path, and case deduplication.
  const remStore = parseFavoritesStore(null);
  const remSpace = { id: "rem-unc", folder: uncRoot, machine: "win" };
  const remWin = resolvePathWindows(uncRoot, "win", { windows: false });
  assert.equal(toggleFavorite(remStore, remSpace, { path: uncRoot, dir: true, on: "win", windows: remWin }, uncRoot, { windows: false }).favorited, true);
  assert.equal(isFavorited(remStore.bySpaceId[remSpace.id], uncRoot, "win", { windows: false, targetWindows: remWin }), true);
  assert.equal(toggleFavorite(remStore, remSpace, { path: uncRoot, dir: true, on: "win", windows: remWin }, uncRoot, { windows: false }).favorited, false);
  assert.equal(remStore.bySpaceId[remSpace.id].items.length, 0);

  addFavorite(remStore, remSpace, { path: uncRoot, dir: true, on: "win", windows: true }, uncRoot, { windows: false });
  addFavorite(remStore, remSpace, { path: "//SERVER/SHARE/docs", dir: true, on: "win", windows: true }, uncRoot, { windows: false });
  const reloaded = parseFavoritesStore(serializeFavoritesStore(remStore));
  assert.equal(reloaded.bySpaceId[remSpace.id].items.length, 1);
  assert.equal(toggleFavorite(reloaded, remSpace, { path: "//server/share/Docs", dir: true, on: "win", windows: true }, uncRoot, { windows: false }).favorited, false);
  assert.equal(reloaded.bySpaceId[remSpace.id].items.length, 0);
});

test("Space home uses the first live cwd in the Space's tabs", () => {
  const moved = { ...space, tabs: [{ id: "first-tab" }, { id: "second-tab" }] };
  const panes = [
    { tab: "unrelated", cwd: "D:/Elsewhere" },
    { tab: "first-tab", cwd: "" },
    { tab: "second-tab", cwd: "D:\\worktrees\\hook-review\\" },
    { tab: "first-tab", cwd: "D:/another" },
  ];
  assert.equal(resolveSpaceHome(moved, panes), "D:/worktrees/hook-review");
  assert.equal(resolveSpaceHome(moved, panes.slice(0, 2)), space.folder);
  assert.equal(resolveSpaceHome(space, panes), space.folder);
  assert.equal(resolveSpaceHome({}, panes), "");
  assert.equal(resolveSpaceHome(null, panes), "");
});

test("favorite hints use the current root first and only qualify direct children with duplicate names", () => {
  const scope = { currentRoot: "D:/worktrees/hook-review/src", spaceHome: "D:/worktrees/hook-review" };
  const duplicate = { ...scope, duplicate: true };
  assert.equal(favoriteHint("d:\\Worktrees\\hook-review\\src\\CLAUDE.md", scope), "");
  assert.equal(favoriteHint("D:/worktrees/hook-review/CLAUDE.md", scope), "");
  assert.equal(favoriteHint("D:/worktrees/hook-review/scripts", scope), "");
  assert.equal(favoriteHint("D:/worktrees/hook-review/src/CLAUDE.md", duplicate), "src");
  assert.equal(favoriteHint("D:/worktrees/hook-review/CLAUDE.md", duplicate), "hook-review");
  assert.equal(favoriteHint("D:/worktrees/hook-review/src/ideas/101/notes.md", scope), "ideas/101");
  assert.equal(favoriteHint("D:/worktrees/hook-review/docs/api/notes.md", scope), "docs/api");
  assert.equal(favoriteHint("D:/scratch/notes.md", scope), "scratch");
  assert.equal(favoriteHint("D:/worktrees/hook-review-extra/notes.md", scope), "hook-review-extra");
  assert.equal(favoriteHint(scope.currentRoot, duplicate), "");
  assert.equal(favoriteHint(scope.spaceHome, duplicate), "");
});

test("open targets use the first containing root and keep forward-slash Markdown subpaths", () => {
  assert.deepEqual(resolveOpenTarget("c:\\work\\repo\\docs\\guide.md", ["C:/Work/Repo/docs", space.folder]),
    { root: "C:/Work/Repo/docs", path: "guide.md" });
  assert.deepEqual(resolveOpenTarget(file.path, [undefined, "C:/Work/Repo/src", "c:\\work\\repo\\"]),
    { root: "c:\\work\\repo\\", path: "docs/guide.md" });
  assert.deepEqual(resolveOpenTarget("C:/Work/Repository/guide.md", [space.folder]),
    { root: "C:/Work/Repository", path: "guide.md" });
  assert.deepEqual(resolveOpenTarget("D:/scratch/notes.md", [space.folder]),
    { root: "D:/scratch", path: "notes.md" });
  assert.deepEqual(resolveOpenTarget("/root.md", ["/"]), { root: "/", path: "root.md" });
  assert.deepEqual(resolveOpenTarget("C:/file.md", ["C:/file.md"]), { root: "C:/", path: "file.md" });
});

const posix = { id: "p1", folder: "/home/demo/repo" };
const paths = (record) => record.items.map((item) => item.path);

test("platform-aware paths: POSIX and remote stay case-sensitive and literal, Windows folds case", () => {
  assert.equal(isWindowsTarget("C:\\x"), true);
  assert.equal(isWindowsTarget("\\\\srv\\share"), true);
  assert.equal(isWindowsTarget("relative", { platform: "windows" }), true);
  assert.equal(isWindowsTarget("/repo", { on: "dev" }), false);
  assert.equal(isWindowsTarget("/repo", { platform: "linux" }), false);
  assert.equal(isWindowsTarget("/repo", { platform: "windows", wsl: "Ubuntu" }), false);
  assert.equal(normSlash("/home/a\\b.md"), "/home/a\\b.md");
  assert.equal(normSlash("a\\b"), "a/b");
  assert.equal(normSlash("/home/a/"), "/home/a");
  assert.equal(normKey("/Repo/Makefile"), "/Repo/Makefile");
  assert.notEqual(normKey("/Repo"), normKey("/repo"));
  assert.notEqual(normKey("/repo/Makefile"), normKey("/repo/makefile"));
  assert.equal(normKey("C:\\Repo"), normKey("c:/repo"));
  assert.equal(normKey("\\\\Server\\Share\\Dir"), normKey("//server/share/dir"));
  assert.equal(normKey("/Repo", { windows: true }), "/repo");
  assert.equal(normKey("C:/Repo", { caseInsensitive: false }), "C:/Repo");
  assert.equal(favItemKey("/Repo", "dev"), "dev|/Repo");
  assert.notEqual(favItemKey("/Repo", "dev"), favItemKey("/repo", "dev"));
  assert.equal(favItemKey("c:\\Repo"), favItemKey("C:/repo"));
  assert.equal(favItemKey("/a/a\\b.md", "dev"), "dev|/a/a\\b.md");
  assert.equal(under("/repo", "a\\b.md"), "/repo/a\\b.md");
  assert.equal(under("C:\\repo", "a\\b.md"), "C:/repo/a/b.md");

  const store = parseFavoritesStore(null);
  addFavorite(store, posix, { path: "/home/demo/repo/Makefile", dir: false });
  addFavorite(store, posix, { path: "/home/demo/repo/makefile", dir: false });
  addFavorite(store, posix, { path: "/home/demo/repo/a\\b.md", dir: false });
  assert.deepEqual(paths(store.bySpaceId.p1), ["/home/demo/repo/Makefile", "/home/demo/repo/makefile", "/home/demo/repo/a\\b.md"]);
  assert.equal(isFavorited(store.bySpaceId.p1, "/home/demo/repo/MAKEFILE"), false);
});

test("UNC roots are their own root; parent, base and containment are platform-aware", () => {
  assert.equal(normSlash("\\\\Server\\Share\\"), "//Server/Share");
  assert.equal(normSlash("\\\\Server\\"), "//Server");
  assert.equal(parentDir("//Server/Share/dir/a.md"), "//Server/Share/dir");
  assert.equal(parentDir("//Server/Share/a.md"), "//Server/Share");
  assert.equal(parentDir("//Server/Share"), "//Server/Share");
  assert.equal(baseName("//Server/Share"), "Share");
  assert.equal(baseName("C:/"), "C:/");
  assert.equal(parentDir("\\\\Server\\Share\\dir\\a.md"), "//Server/Share/dir");
  assert.deepEqual(resolveOpenTarget("//server/SHARE/dir/a.md", ["\\\\Server\\Share"]), { root: "\\\\Server\\Share", path: "dir/a.md" });
  assert.deepEqual(resolveOpenTarget("/repo/other.md", ["/Repo", "/repo"]), { root: "/repo", path: "other.md" });
  assert.deepEqual(resolveOpenTarget("/Repo/a.md", ["/repo"]), { root: "/Repo", path: "a.md" });
  assert.deepEqual(resolveOpenTarget("C:\\Repo\\a.md", ["c:/repo"]), { root: "c:/repo", path: "a.md" });
  assert.equal(favoriteHint("/Repo/docs/a.md", { currentRoot: "/repo" }), "docs");
  assert.equal(favoriteHint("/Repo/docs/a.md", { currentRoot: "/Repo" }), "docs");
});

test("a Space created in the OS home never freezes ~ as its folder key and promotes to the repo on cd", () => {
  const userHome = "/home/demo";
  assert.equal(makeSpaceFolderKey({ id: "h", folder: "/home/demo/" }, null, { userHome }), null);
  assert.equal(makeSpaceFolderKey({ id: "h", folder: "C:/Users/demo" }, "c:\\users\\demo\\", { userHome: "C:/Users/demo" }), null);
  assert.equal(makeSpaceFolderKey({ id: "h", machine: "dev" }, "/home/demo/repo", { userHome }), "dev|/home/demo/repo");
  const store = parseFavoritesStore(null), homeSpace = { id: "h", folder: "/home/demo" };
  const opts = { userHome };
  const created = ensureSpaceRecord(store, homeSpace, "/home/demo", opts);
  assert.equal(created.record.folderKey, null);
  assert.equal(created.record.hydrated, false);
  addFavorite(store, homeSpace, { path: "/home/demo/notes.md", dir: false }, "/home/demo", opts);
  assert.deepEqual(store.byFolderKey, {});
  store.byFolderKey["|/home/demo/repo"] = [{ path: "/home/demo/repo/x.md", dir: false, on: null, addedAt: 1 }];
  const moved = ensureSpaceRecord(store, homeSpace, "/home/demo/repo", opts);
  assert.equal(moved.mutated, true);
  assert.equal(moved.record.folderKey, "|/home/demo/repo");
  assert.deepEqual(paths(moved.record), ["/home/demo/notes.md", "/home/demo/repo/x.md"]);
  assert.deepEqual(store.byFolderKey["|/home/demo/repo"].map((i) => i.path), ["/home/demo/notes.md", "/home/demo/repo/x.md"]);

  const empty = parseFavoritesStore(null), fresh = { id: "f", folder: "/home/demo" };
  ensureSpaceRecord(empty, fresh, null, opts);
  empty.byFolderKey["|/home/demo/repo"] = [{ path: "/home/demo/repo/x.md", dir: false, on: null, addedAt: 1 }];
  assert.deepEqual(paths(ensureSpaceRecord(empty, fresh, "/home/demo/repo", opts).record), ["/home/demo/repo/x.md"]);
});

test("pre-fix stores with a frozen ~ key or stale creation key self-heal", () => {
  const userHome = "/home/demo";
  const store = parseFavoritesStore(JSON.stringify({
    version: 1,
    bySpaceId: { s: { folderKey: "|/home/demo", items: [], openFolders: [] } },
    byFolderKey: { "|/home/demo": [{ path: "/home/demo/a.md", dir: false }] },
  }));
  const healed = ensureSpaceRecord(store, { id: "s", folder: "/home/demo" }, "/home/demo", { userHome });
  assert.equal(healed.record.folderKey, null);
  assert.equal(healed.mutated, true);
  assert.equal(store.byFolderKey["|/home/demo"], undefined);

  const stale = parseFavoritesStore(null), sp = { id: "t", folder: "/work/grayswan" };
  const live = "/work/hook-review";
  stale.bySpaceId.t = { folderKey: "|/work/grayswan", collapsed: false, openFolders: [], hydrated: true, items: [
    { path: "/work/hook-review/a.md", dir: false, on: null, addedAt: 1 }] };
  stale.byFolderKey["|/work/grayswan"] = stale.bySpaceId.t.items.map((i) => ({ ...i }));
  const res = ensureSpaceRecord(stale, sp, live);
  assert.equal(res.record.folderKey, "|/work/hook-review");
  assert.deepEqual(stale.byFolderKey["|/work/grayswan"], []);
  assert.deepEqual(stale.byFolderKey["|/work/hook-review"].map((i) => i.path), ["/work/hook-review/a.md"]);

  const empty = parseFavoritesStore(null);
  empty.bySpaceId.e = { folderKey: "|/work/grayswan", collapsed: false, openFolders: [], hydrated: true, items: [] };
  assert.equal(ensureSpaceRecord(empty, sp, live).record.folderKey, "|/work/hook-review");

  const outside = parseFavoritesStore(null);
  outside.bySpaceId.t = { folderKey: "|/work/grayswan", collapsed: false, openFolders: [], hydrated: true, items: [
    { path: "/work/grayswan/z.md", dir: false, on: null, addedAt: 1 }] };
  assert.equal(ensureSpaceRecord(outside, sp, live).record.folderKey, "|/work/grayswan");
});

test("a recreated Space that renders before its first cwd hydrates once cwd arrives", () => {
  const store = parseFavoritesStore(null), opts = { userHome: "/home/demo" };
  const original = { id: "o", folder: "/home/repo" };
  addFavorite(store, original, { path: "/home/repo/a.md", dir: false }, null, opts);
  const recreated = { id: "r", folder: "" };
  const tick1 = ensureSpaceRecord(store, recreated, "", opts);
  assert.equal(tick1.record.folderKey, null);
  assert.equal(tick1.record.hydrated, false);
  assert.deepEqual(tick1.record.items, []);
  const tick2 = ensureSpaceRecord(store, recreated, "/home/repo", opts);
  assert.equal(tick2.mutated, true);
  assert.equal(tick2.record.folderKey, "|/home/repo");
  assert.deepEqual(paths(tick2.record), ["/home/repo/a.md"]);
  assert.notEqual(tick2.record.items[0], store.byFolderKey["|/home/repo"][0]);
  assert.equal(ensureSpaceRecord(store, recreated, "/home/repo", opts).mutated, false);
  const reloaded = parseFavoritesStore(serializeFavoritesStore(store));
  assert.equal(reloaded.bySpaceId.r.hydrated, true);
});

test("sibling live Spaces on one folder do not clobber each other; a sole Space still clears it", () => {
  const store = parseFavoritesStore(null), key = "|/home/repo";
  const a = { id: "a", folder: "/home/repo" }, b = { id: "b", folder: "/home/repo" };
  const live = { liveSpaceIds: new Set(["a", "b"]) };
  addFavorite(store, a, { path: "/home/repo/a.md", dir: false }, null, live);
  addFavorite(store, a, { path: "/home/repo/b.md", dir: false }, null, live);
  const ensured = ensureSpaceRecord(store, b, null, live);
  assert.deepEqual(paths(ensured.record), ["/home/repo/a.md", "/home/repo/b.md"]);
  removeFavorite(store, b, "/home/repo/b.md", null, null, live);
  removeFavorite(store, b, "/home/repo/a.md", null, null, live);
  assert.deepEqual(paths(store.bySpaceId.b), []);
  assert.deepEqual(store.byFolderKey[key].map((i) => i.path), ["/home/repo/a.md", "/home/repo/b.md"]);
  assert.deepEqual(toggleFavorite(store, b, { path: "/home/repo/c.md", dir: false }, null, live), { favorited: true });
  assert.deepEqual(store.byFolderKey[key].map((i) => i.path), ["/home/repo/c.md", "/home/repo/a.md", "/home/repo/b.md"]);

  const solo = parseFavoritesStore(null), only = { liveSpaceIds: ["a"] };
  addFavorite(solo, a, { path: "/home/repo/a.md", dir: false }, null, only);
  removeFavorite(solo, a, "/home/repo/a.md", null, null, only);
  assert.deepEqual(solo.byFolderKey[key], []);

  // A closed Space still in bySpaceId is not a live sibling.
  const closed = parseFavoritesStore(null);
  addFavorite(closed, a, { path: "/home/repo/a.md", dir: false }, null, { liveSpaceIds: ["a", "b"] });
  ensureSpaceRecord(closed, b, null, { liveSpaceIds: ["b"] });
  removeFavorite(closed, b, "/home/repo/a.md", null, null, { liveSpaceIds: ["b"] });
  assert.deepEqual(closed.byFolderKey[key], []);
  syncFolderKey(closed, null, closed.bySpaceId.a);
  assert.deepEqual(closed.byFolderKey[key], []);
});

test("pruneClosedSpaces drops closed Spaces but keeps unavailable machines", () => {
  const store = parseFavoritesStore(null);
  for (const [id, machine] of [["live", ""], ["gone", ""], ["remote", "dev"]]) {
    ensureSpaceRecord(store, { id, machine: machine || undefined, folder: `/w/${id}` });
  }
  assert.equal(pruneClosedSpaces(store, new Set(), new Set()), false);
  assert.equal(pruneClosedSpaces(store, new Set(["live"]), new Set(["dev"])), true);
  assert.deepEqual(Object.keys(store.bySpaceId).sort(), ["live", "remote"]);
});

test("translatePickerPathForWsl maps drives and the matching distro, and passes POSIX paths through", () => {
  assert.equal(translatePickerPathForWsl("C:\\Users\\demo\\a.md", "Ubuntu"), "/mnt/c/Users/demo/a.md");
  assert.equal(translatePickerPathForWsl("D:\\", "Ubuntu"), "/mnt/d");
  assert.equal(translatePickerPathForWsl("\\\\wsl.localhost\\Ubuntu\\home\\me\\a.md", "ubuntu"), "/home/me/a.md");
  assert.equal(translatePickerPathForWsl("\\\\wsl$\\Ubuntu\\home\\me", "Ubuntu"), "/home/me");
  assert.equal(translatePickerPathForWsl("//wsl.localhost/Ubuntu/home/me", "Ubuntu"), "/home/me");
  assert.equal(translatePickerPathForWsl("\\\\wsl.localhost\\Debian\\home", "Ubuntu"), "\\\\wsl.localhost\\Debian\\home");
  assert.equal(translatePickerPathForWsl("/home/me", "Ubuntu"), "/home/me");
  assert.equal(translatePickerPathForWsl("C:\\x", ""), "C:\\x");
});
test("openFolders keys survive `::` in directory names and decode legacy strings", () => {
  assert.deepEqual(decodeOpenFolderKey(encodeOpenFolderKey("|/tmp/a::other", "x::y")), ["|/tmp/a::other", "x::y"]);
  assert.deepEqual(decodeOpenFolderKey("|/tmp/a::sub/dir"), ["|/tmp/a", "sub/dir"]);
  assert.deepEqual(decodeOpenFolderKey("|/tmp/a::"), ["|/tmp/a", ""]);
  const store = parseFavoritesStore(JSON.stringify({ version: 1, bySpaceId: { s: {
    folderKey: null, openFolders: ["|/tmp/a::", "|/tmp/a::sub", encodeOpenFolderKey("|/tmp/a", "sub")], items: [] } } }));
  assert.deepEqual(store.bySpaceId.s.openFolders, [encodeOpenFolderKey("|/tmp/a", ""), encodeOpenFolderKey("|/tmp/a", "sub")]);

  const posix = { id: "p", machine: "dev" };
  const a = { path: "/tmp/a", dir: true, on: "dev" }, b = { path: "/tmp/a::other", dir: true, on: "dev" };
  addFavorite(store, posix, a, "/work");
  addFavorite(store, posix, b, "/work");
  const ka = favItemKey(a.path, "dev"), kb = favItemKey(b.path, "dev");
  const record = store.bySpaceId.p;
  for (const k of [encodeOpenFolderKey(ka, ""), encodeOpenFolderKey(ka, "sub"), encodeOpenFolderKey(ka, "sub/n"), encodeOpenFolderKey(kb, ""), encodeOpenFolderKey(kb, "sub")]) {
    toggleFavFolderOpen(store, posix, k, "/work");
  }
  toggleFavFolderOpen(store, posix, encodeOpenFolderKey(ka, "sub"), "/work");
  assert.deepEqual(record.openFolders, [encodeOpenFolderKey(ka, ""), encodeOpenFolderKey(kb, ""), encodeOpenFolderKey(kb, "sub")]);
  toggleFavFolderOpen(store, posix, encodeOpenFolderKey(ka, ""), "/work");
  assert.deepEqual(record.openFolders, [encodeOpenFolderKey(kb, ""), encodeOpenFolderKey(kb, "sub")]);
  toggleFavFolderOpen(store, posix, encodeOpenFolderKey(ka, ""), "/work");
  removeFavorite(store, posix, a.path, "dev", "/work");
  assert.deepEqual(record.openFolders, [encodeOpenFolderKey(kb, ""), encodeOpenFolderKey(kb, "sub")]);
});

test("stale-creation folderKey migration unions with existing destination pins", () => {
  const store = parseFavoritesStore(null);
  const sp = { id: "m", folder: "/old", machine: "dev" };
  store.bySpaceId.m = { folderKey: "dev|/old", collapsed: false, openFolders: [], hydrated: true,
    items: [{ path: "/home/me/repo/a.md", dir: false, on: "dev", addedAt: 1 }] };
  store.byFolderKey["dev|/old"] = store.bySpaceId.m.items.map((i) => ({ ...i }));
  store.byFolderKey["dev|/home/me/repo"] = [
    { path: "/home/me/repo/b.md", dir: false, on: "dev", addedAt: 2 },
    { path: "/home/me/repo/a.md", dir: false, on: "dev", addedAt: 3 },
  ];
  const { record, mutated } = ensureSpaceRecord(store, sp, "/home/me/repo");
  assert.equal(mutated, true);
  assert.equal(record.folderKey, "dev|/home/me/repo");
  assert.deepEqual(store.byFolderKey["dev|/home/me/repo"].map((i) => i.path).sort(), ["/home/me/repo/a.md", "/home/me/repo/b.md"]);
  assert.equal(store.byFolderKey["dev|/home/me/repo"].find((i) => i.path.endsWith("a.md")).addedAt, 3);
});

// ---- Round 3 regressions ----

test("legacy openFolders strings split on the first :: and honour known favorite keys", () => {
  assert.deepEqual(decodeOpenFolderKey("|/repo/fav::tail::"), ["|/repo/fav", "tail::"]);
  assert.deepEqual(decodeOpenFolderKey("|/repo/fav::"), ["|/repo/fav", ""]);
  assert.deepEqual(decodeOpenFolderKey("|/repo/fav"), ["|/repo/fav", ""]);
  assert.deepEqual(decodeOpenFolderKey("|/repo/fav::a::b", new Set(["|/repo/fav"])), ["|/repo/fav", "a::b"]);
  // A favorite whose own key contains "::" wins when it is known.
  assert.deepEqual(decodeOpenFolderKey("|/repo/a::b::sub", new Set(["|/repo/a::b"])), ["|/repo/a::b", "sub"]);
  assert.deepEqual(decodeOpenFolderKey(encodeOpenFolderKey("|/r", "x::y")), ["|/r", "x::y"]);
  const store = parseFavoritesStore(JSON.stringify({
    version: 1,
    bySpaceId: { s: { folderKey: "|/repo", items: [{ path: "/repo/fav", dir: true }], openFolders: ["|/repo/fav::tail::"] } },
  }));
  assert.deepEqual(store.bySpaceId.s.openFolders, [encodeOpenFolderKey("|/repo/fav", "tail::")]);
});

test("POSIX // collapses and stays case-sensitive; remote Windows paths keep drive semantics", () => {
  assert.equal(normSlash("//repo/a", { windows: false }), "/repo/a");
  assert.equal(normKey("//repo/A", { windows: false }), "/repo/A");
  assert.notEqual(normKey("//repo/A", { windows: false }), normKey("//repo/a", { windows: false }));
  assert.equal(favItemKey("//repo/A", "dev"), "dev|/repo/A");
  assert.notEqual(favItemKey("//repo/A", "dev"), favItemKey("//repo/a", "dev"));
  assert.equal(favItemKey("//repo/a", "dev"), favItemKey("/repo/a", "dev"));
  // Windows UNC stays a share root and folds case.
  assert.equal(favItemKey("//Srv/Share/A", null, { windows: true }), "|//srv/share/a");
  // Remote Windows SSH host.
  assert.equal(favItemKey("C:\\Work\\A.md", "winbox"), "winbox|c:/work/a.md");
  assert.equal(favItemKey("\\\\srv\\share\\A.md", "winbox"), "winbox|//srv/share/a.md");
  assert.equal(favItemKey("/Repo/A.md", "winbox"), "winbox|/Repo/A.md");
});

test("~ -> repo cd unions the Space pins with the repo's saved pins", () => {
  const userHome = "/home/me", opts = { userHome, windows: false, liveSpaceIds: new Set(["h"]) };
  const store = parseFavoritesStore(null), sp = { id: "h", folder: "/home/me" };
  ensureSpaceRecord(store, sp, "/home/me", opts);
  addFavorite(store, sp, { path: "/home/me/notes.md", dir: false }, "/home/me", opts);
  store.byFolderKey["|/home/me/repo"] = [{ path: "/home/me/repo/x.md", dir: false, on: null, addedAt: 1 }];
  const { record } = ensureSpaceRecord(store, sp, "/home/me/repo", opts);
  assert.deepEqual(record.items.map((i) => i.path), ["/home/me/notes.md", "/home/me/repo/x.md"]);
  assert.deepEqual(store.byFolderKey["|/home/me/repo"].map((i) => i.path).sort(), ["/home/me/notes.md", "/home/me/repo/x.md"]);
  // Later star toggles keep the repo's pins.
  toggleFavorite(store, sp, { path: "/home/me/repo/y.md", dir: false }, "/home/me/repo", opts);
  assert.deepEqual(store.byFolderKey["|/home/me/repo"].map((i) => i.path).sort(),
    ["/home/me/notes.md", "/home/me/repo/x.md", "/home/me/repo/y.md"]);
});

test("stale-creation migration imports destination pins and keeps pins a live sibling still needs", () => {
  const opts = { windows: false, liveSpaceIds: new Set(["a", "b"]) };
  const store = parseFavoritesStore(null);
  const pin = (path, addedAt = 1) => ({ path, dir: false, on: null, addedAt });
  store.bySpaceId.a = { folderKey: "|/work/old", collapsed: false, openFolders: [], hydrated: true, items: [pin("/work/new/a.md")] };
  store.bySpaceId.b = { folderKey: "|/work/old", collapsed: false, openFolders: [], hydrated: true, items: [pin("/work/new/a.md"), pin("/work/old/b.md")] };
  store.byFolderKey["|/work/old"] = [pin("/work/new/a.md"), pin("/work/old/b.md")];
  store.byFolderKey["|/work/new"] = [pin("/work/new/saved.md", 5)];
  const { record } = ensureSpaceRecord(store, { id: "a", folder: "/work/old" }, "/work/new", opts);
  assert.equal(record.folderKey, "|/work/new");
  assert.deepEqual(record.items.map((i) => i.path).sort(), ["/work/new/a.md", "/work/new/saved.md"]);
  // Sibling B (live, still on the stale key) still pins a.md, so it stays in the stale list.
  assert.deepEqual(store.byFolderKey["|/work/old"].map((i) => i.path).sort(), ["/work/new/a.md", "/work/old/b.md"]);
  // Star toggles on the record preserve the imported pins.
  toggleFavorite(store, { id: "a", folder: "/work/old" }, { path: "/work/new/z.md", dir: false }, "/work/new", opts);
  assert.ok(store.byFolderKey["|/work/new"].some((i) => i.path === "/work/new/saved.md"));

  // With no live sibling the migrated pin leaves the stale list.
  const solo = parseFavoritesStore(null);
  solo.bySpaceId.a = { folderKey: "|/work/old", collapsed: false, openFolders: [], hydrated: true, items: [pin("/work/new/a.md")] };
  solo.byFolderKey["|/work/old"] = [pin("/work/new/a.md")];
  ensureSpaceRecord(solo, { id: "a", folder: "/work/old" }, "/work/new", { windows: false, liveSpaceIds: new Set(["a"]) });
  assert.deepEqual(solo.byFolderKey["|/work/old"], []);
});
