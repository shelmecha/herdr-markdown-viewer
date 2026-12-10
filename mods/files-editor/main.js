// Fast persistent file tree with hover prefetch and direct VM bus to file-viewer.
// Adapted from the default `files` mod of Herdr Desktop (https://github.com/herdrdev/herdr-app,
// defaults/mods/files/main.js), which is licensed under the Apache License 2.0.
// This file was changed from the original. See THIRD-PARTY-NOTICES.md in the repository.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Popover, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, checking, exec, readTextFile, watchFolder, pickFiles, pickFolder, theme, settings, window, props, layout, run, home, shared, setShared } from "herdr";
import {
  normKey, favItemKey, itemTargetOpts, under, baseName, favoriteHint, resolveSpaceHome, resolveOpenTarget, resolvePathWindows, formatCopyPath,
  parseFavoritesStore, serializeFavoritesStore, ensureSpaceRecord, isFavorited,
  addFavorite, toggleFavorite, setFavoritesCollapsed, toggleFavFolderOpen,
  encodeOpenFolderKey, decodeOpenFolderKey,
  pruneClosedSpaces, translatePickerPathForWsl, computeRevealPlan, buildBreadcrumbs,
} from "./favorites.js";

const BUS_SYM = Symbol.for("herdr.fileViewer.bus.v2");
const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();
const favoriteStores = new Map();

function getBus() {
  const bus = globalThis[BUS_SYM] ??= {
    bySpace: {},
    hydrated: false,
    viewerShown: null,
    cache: new Map(),
    wakeViewer: null,
    wakeFiles: null,
    onDiskChange: null,
  };
  bus.watchGen ??= 0;
  bus.watchEpoch ??= 0;
  bus.watchedRoot ??= null;
  bus.freshAt ??= new Map();
  bus.cacheEpoch ??= new Map();
  bus.navToken ??= 0;
  bus.navTokenBySpace ??= {};
  bus.lastSeq ??= 0;
  bus.loadedBySpace ??= {};
  return bus;
}

// Strictly increasing across link.js, Files and the viewer, even within one millisecond.
function nextBusSeq(bus) {
  const now = Date.now();
  bus.lastSeq = now > bus.lastSeq ? now : bus.lastSeq + 1;
  return bus.lastSeq;
}

function readSharedSpaceMaxSeq(spaceId) {
  if (!spaceId) return 0;
  let max = 0;
  try {
    const intents = shared("fileViewer.linkIntentBySpace");
    if (intents && typeof intents === "object" && !Array.isArray(intents)) {
      max = Math.max(max, Number(intents[spaceId]) || 0);
    }
    const legacy = shared("fileViewer.openLink");
    if (legacy && typeof legacy === "object" && legacy.spaceId === spaceId) {
      max = Math.max(max, Number(legacy.seq) || 0);
    }
    const map = shared("fileViewer.openLinks");
    if (map && typeof map === "object" && !Array.isArray(map)) {
      max = Math.max(max, Number(map[spaceId]?.seq) || 0);
    }
  } catch {}
  return max;
}

function mintSpaceNavSeq(bus, spaceId) {
  const prev = Math.max(
    Number(bus.bySpace[spaceId]?.seq) || 0,
    Number(bus.latestLinkSeqBySpace?.[spaceId]) || 0,
    readSharedSpaceMaxSeq(spaceId),
  );
  const seq = Math.max(nextBusSeq(bus), prev + 1);
  bus.lastSeq = Math.max(bus.lastSeq ?? 0, seq);
  if (spaceId && !checking()) {
    try {
      const prevIntents = shared("fileViewer.linkIntentBySpace");
      const nextIntents = prevIntents && typeof prevIntents === "object" && !Array.isArray(prevIntents)
        ? { ...prevIntents }
        : {};
      if (seq > (Number(nextIntents[spaceId]) || 0)) {
        nextIntents[spaceId] = seq;
        setShared("fileViewer.linkIntentBySpace", nextIntents);
      }
    } catch {}
  }
  return seq;
}

function cacheDrop(bus, k) {
  bus.cache.delete(k);
  bus.freshAt?.delete(k);
  bus.cacheEpoch?.delete(k);
}

// A new watch root / context makes every cached text untrustworthy.
function cacheReset(bus) {
  bus.watchEpoch++;
  bus.cache.clear();
  bus.freshAt.clear();
  bus.cacheEpoch.clear();
}

// Bounded cache: evicting the oldest text also evicts its freshAt / cacheEpoch metadata.
function cachePut(bus, k, text, epoch = bus.watchEpoch, fresh = false) {
  if (typeof text !== "string" || text.length > 512000 || text.includes("\0")) return;
  if (bus.cache.has(k)) bus.cache.delete(k);
  bus.cache.set(k, text);
  bus.cacheEpoch.set(k, epoch);
  if (fresh) bus.freshAt.set(k, Date.now());
  while (bus.cache.size > 28) {
    const oldest = bus.cache.keys().next().value;
    if (oldest === undefined) break;
    cacheDrop(bus, oldest);
  }
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25);
        if (!allowInactive && window()?.active === false) return;
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    while (current() && !scan.pollAt && !scan.task.is_done()) await cx.sleep(50);
    if (!current()) return null;
    if (!scan.pollAt) continue;
    return scan;
  }
  return null;
}

function terminalLocation(space) {
  const f = focused(), allPanes = panes();
  const pane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  const tabPane = !pane?.cwd && f?.tab ? allPanes.find((p) => p.tab === f.tab && p.cwd) : null;
  const spacePane = !pane?.cwd && !tabPane?.cwd && space
    ? allPanes.find((p) => space.tabs.some((t) => t.id === p.tab) && p.cwd)
    : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || tabPane?.cwd || spacePane?.cwd || space?.folder, on, space: space?.id };
}

const activeSpace = () => spaces().find((space) => space.active);
const treeKey = ({ cwd, on, space }) => JSON.stringify([cwd, on, space]);
const icon = (name) => svg(`mods/files-editor/${name}.svg`);
const sortEntries = (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name);
const PER_FOLDER = 500, TOTAL = 5000;
const MAX_VISIBLE_FAV_ROWS = 6;

// UTF-8 -> Base64 without Buffer (QuickJS has no Buffer).
function utf8ToBase64(str) {
  const bytes = [];
  for (const ch of String(str ?? "")) {
    let c = ch.codePointAt(0);
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += A[(n >> 18) & 63] + A[(n >> 12) & 63]
      + (i + 1 < bytes.length ? A[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? A[n & 63] : "=");
  }
  return out;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + utf8ToBase64(path) + "')))"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.rootOverrideBySpace = new Map();
    this.favStore = parseFavoritesStore(null);
    this.favEntries = new Map();
    this.favPending = new Set();
    this.favErrors = new Map();
    this.addMenuOpen = false;
    this.marks = {};
    this.alive = true;
    this.hoverSeq = 0;
    this.copiedId = null;
    this.copiedStamp = 0;
    this.treeScroll = ScrollHandle.new();
    this.revealSeqBySpace = new Map();
    this.consumedRevealIds = new Set();
    this.pendingReveal = null;
    this.revealedKey = null;
    if (checking()) return;
    if (typeof localStorage !== "undefined") {
      try {
        const parsed = JSON.parse(localStorage.getItem("consumedRevealIds.v1") ?? "[]");
        if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === "string") this.consumedRevealIds.add(id);
      } catch {}
    }
    // Copies of this view with the same props share the native storage scope.
    const storageScope = JSON.stringify(props() ?? {});
    if (favoriteStores.has(storageScope)) {
      this.favStore = favoriteStores.get(storageScope);
    } else {
      if (typeof localStorage !== "undefined") {
        try { this.favStore = parseFavoritesStore(localStorage.getItem("favorites.v1")); } catch {}
      }
      favoriteStores.set(storageScope, this.favStore);
    }
    const bus = getBus();
    if (bus.viewerShown === null) {
      bus.viewerShown = !findNode(layout(), "viewer")?.hidden;
    }
    this.startWakeLoop(cx);
    this.refresh(cx);
    cx.timer.every(500, (cx) => {
      this.syncRevealRequest(activeSpace(), cx);
      this.refreshIfDue(cx);
    });
  }

  close() {
    this.alive = false;
    const bus = getBus();
    if (bus.wakeFiles === this.wakeFn) bus.wakeFiles = null;
    this.clearWatchedRoot();
    this.wakeResolve?.();
    this.context?.watch?.pending?.cancel();
    this.treeScroll.release();
  }

  effectiveLocation(space = activeSpace()) {
    const base = terminalLocation(space);
    const override = this.rootOverrideBySpace.get(space?.id);
    return { ...base, ...override, terminalCwd: base.cwd, overridden: Boolean(override) };
  }

  syncRevealRequest(space, cx) {
    if (!space) return;
    const bus = getBus();
    const requests = [bus.revealRequest, shared("fileViewer.revealRequest")];
    const request = requests.filter((r) => r?.spaceId === space.id && r.fullPath && Number.isFinite(r.seq))
      .sort((a, b) => b.seq - a.seq)[0];
    const reqId = request ? (typeof request.id === "string" && request.id ? request.id : `${request.spaceId}:${request.seq}`) : "";
    if (request && !this.consumedRevealIds.has(reqId) && request.seq > (this.revealSeqBySpace.get(space.id) ?? 0)) {
      this.revealSeqBySpace.set(space.id, request.seq);
      this.consumedRevealIds.add(reqId);
      if (this.consumedRevealIds.size > 64) {
        const trimmed = [...this.consumedRevealIds].slice(-48);
        this.consumedRevealIds = new Set(trimmed);
      }
      if (typeof localStorage !== "undefined") {
        try { localStorage.setItem("consumedRevealIds.v1", JSON.stringify([...this.consumedRevealIds])); } catch {}
      }
      if (bus.revealRequest?.id === request.id && bus.revealRequest?.seq === request.seq) bus.revealRequest = null;
      const current = this.effectiveLocation(space), terminal = terminalLocation(space);
      const plan = computeRevealPlan(request.fullPath, request.on, {
        currentRoot: current.cwd, currentOn: current.on, terminalCwd: terminal.cwd, terminalOn: terminal.on,
        windows: request.on ? undefined : window()?.platform === "windows" && !settings()?.wsl,
      });
      this.pendingReveal = plan ? { plan, spaceId: space.id, seq: request.seq } : null;
      this.revealedKey = null;
      if (plan?.action === "follow") this.rootOverrideBySpace.delete(space.id);
      if (plan?.action === "override") this.rootOverrideBySpace.set(space.id, { cwd: plan.root, on: plan.on, windows: plan.windows });
      if (plan && treeKey(this.effectiveLocation(space)) !== this.context?.key) this.refresh(cx);
    }
    const pending = this.pendingReveal;
    if (!pending || pending.spaceId !== space.id || pending.started) return;
    const context = this.context;
    if (!context || !this.entries.has("")) {
      if (context && !this.loading && this.error) this.pendingReveal = null;
      return;
    }
    const { plan } = pending, opts = { windows: plan.windows };
    if ((context.on ?? null) !== plan.on || normKey(context.cwd, opts) !== normKey(plan.root, opts)) {
      this.pendingReveal = null;
      return;
    }
    pending.started = true;
    const current = () => this.alive && this.pendingReveal === pending && this.current(context);
    cx.spawn(async (cx) => {
      try {
        let parent = "";
        const segments = plan.path.split("/");
        for (let i = 0; i < segments.length; i++) {
          if (!current()) return;
          const dir = i < segments.length - 1;
          const target = normKey(segments[i], opts);
          const entry = this.entries.get(parent)?.find((entry) => entry.dir === dir && normKey(entry.name, opts) === target);
          if (!entry) return;
          parent = parent ? parent + "/" + entry.name : entry.name;
          if (dir) {
            this.folders.add(parent);
            if (!this.entries.has(parent)) await this.loadFolder(parent, context);
          }
        }
        if (!current()) return;
        pending.rowPath = parent;
        pending.context = context;
        this.revealedKey = { path: parent, context };
        const highlight = this.revealedKey;
        cx.timer.after(1500, (cx) => {
          if (this.revealedKey === highlight) { this.revealedKey = null; cx.notify(); }
        });
      } catch (e) {
        if (current()) this.error = String(e);
      } finally {
        if (this.pendingReveal === pending && !pending.rowPath) this.pendingReveal = null;
        cx.notify();
      }
    });
  }

  saveFavStore() {
    if (checking() || typeof localStorage === "undefined") return;
    try { localStorage.setItem("favorites.v1", serializeFavoritesStore(this.favStore)); } catch {}
  }

  clearRootOverride(space, cx) {
    this.rootOverrideBySpace.delete(space.id);
    cx.notify();
  }

  toggleRootOverride(space, { path, on, windows }, cx) {
    const targetWin = resolvePathWindows(path, on, { windows: this.localWindows(), targetWindows: windows });
    const override = this.rootOverrideBySpace.get(space.id);
    if (override && favItemKey(override.cwd, override.on, { windows: this.localWindows(), targetWindows: override.windows }) === favItemKey(path, on, { windows: this.localWindows(), targetWindows: targetWin })) {
      this.clearRootOverride(space, cx);
      return;
    }
    this.rootOverrideBySpace.set(space.id, {
      cwd: path,
      on,
      windows: targetWin,
    });
    cx.notify();
  }

  localWindows() {
    return !this.on && window()?.platform === "windows" && !settings()?.wsl;
  }

  rootWindows(space = activeSpace()) {
    const override = space ? this.rootOverrideBySpace.get(space.id) : null;
    if (typeof override?.windows === "boolean" && (override.on ?? null) === (this.on ?? null)) return override.windows;
    return resolvePathWindows(this.root, this.on, { windows: this.localWindows() });
  }

  favOpts() {
    return {
      userHome: home(),
      windows: this.localWindows(),
      liveSpaceIds: new Set(spaces().map((s) => s.id)),
    };
  }

  toggleFav(space, item, cx) {
    const opts = this.favOpts();
    const effOpts = itemTargetOpts(item, opts);
    const { favorited } = toggleFavorite(this.favStore, space, item, resolveSpaceHome(space, panes(), opts), effOpts);
    if (!favorited) {
      const override = this.rootOverrideBySpace.get(space.id);
      if (item.dir && override && favItemKey(override.cwd, override.on, { ...opts, targetWindows: override.windows }) === favItemKey(item.path, item.on, effOpts)) {
        this.rootOverrideBySpace.delete(space.id);
      }
      if (this.hovered?.startsWith("fav-file-")) this.hovered = null;
      if (this.copiedId?.startsWith("fav-file-")) {
        this.copiedId = null;
        this.copiedStamp++;
      }
    }
    this.saveFavStore();
    cx.notify();
  }

  toggleFavSection(space, record, cx) {
    setFavoritesCollapsed(this.favStore, space, !record.collapsed, resolveSpaceHome(space, panes()), this.favOpts());
    this.saveFavStore();
    cx.notify();
  }

  async loadFavFolder(path, on, cx, targetWindows) {
    const key = favItemKey(path, on, { windows: this.localWindows(), targetWindows });
    if (this.favPending.has(key)) return;
    this.favPending.add(key);
    try {
      const entries = await directory(path, on);
      this.favEntries.set(key, entries.slice(0, PER_FOLDER).sort(sortEntries));
      this.favErrors.delete(key);
    } catch (error) {
      this.favEntries.delete(key);
      this.favErrors.set(key, String(error));
    } finally {
      this.favPending.delete(key);
      if (this.alive) cx.notify();
    }
  }

  ensureOpenFavFoldersLoaded(record, cx, refresh = false) {
    for (const fav of record?.items ?? []) {
      if (!fav.dir) continue;
      const favWin = Boolean(fav.unc) || resolvePathWindows(fav.path, fav.on, { windows: this.localWindows() });
      const keyOpts = { windows: this.localWindows(), targetWindows: favWin };
      const favKey = favItemKey(fav.path, fav.on, keyOpts);
      for (const open of record.openFolders) {
        const [k, sub] = decodeOpenFolderKey(open);
        if (k !== favKey) continue;
        const path = sub ? under(fav.path, sub, { windows: favWin }) : fav.path;
        const key = favItemKey(path, fav.on, keyOpts);
        if (!this.favPending.has(key) && (refresh || !this.favEntries.has(key))) {
          cx.spawn((cx) => this.loadFavFolder(path, fav.on, cx, favWin));
        }
      }
    }
  }

  toggleFavFolder(space, record, fav, rel, cx) {
    const favWin = Boolean(fav.unc) || resolvePathWindows(fav.path, fav.on, { windows: this.localWindows() });
    const favKey = favItemKey(fav.path, fav.on, { windows: this.localWindows(), targetWindows: favWin });
    toggleFavFolderOpen(this.favStore, space, encodeOpenFolderKey(favKey, rel), resolveSpaceHome(space, panes()), this.favOpts());
    this.saveFavStore();
    this.ensureOpenFavFoldersLoaded(record, cx);
    cx.notify();
  }

  pickFavorites(space, dir, cx) {
    this.addMenuOpen = false;
    cx.notify();
    const spaceHome = resolveSpaceHome(space, panes());
    // Capture the target Space's platform now: the user may switch Spaces while the OS dialog is open.
    const targetOn = space.machine ?? null;
    const useWsl = !targetOn && window()?.platform === "windows" && Boolean(settings()?.wsl);
    const wslDistro = String(settings()?.wsl || "");
    const targetWindows = !targetOn && window()?.platform === "windows" && !settings()?.wsl;
    cx.spawn(async (cx) => {
      try {
        const paths = dir ? [await pickFolder({ prompt: "Add Favorite" })]
          : await pickFiles({ prompt: "Add Favorite", multiple: true });
        const picked = paths?.filter(Boolean);
        if (!this.alive || !picked?.length) return;
        const opts = { ...this.favOpts(), windows: targetWindows };
        for (const rawPath of picked) {
          let path = rawPath;
          if (useWsl) {
            let translated = "";
            try {
              const r = await exec("wslpath", ["-u", rawPath]);
              const out = String(r?.stdout ?? "").replace(/\r?\n$/, "");
              if (r?.code === 0 && out) translated = out;
            } catch {}
            path = translated || translatePickerPathForWsl(rawPath, wslDistro);
          }
          addFavorite(this.favStore, space, { path, dir }, spaceHome, opts);
        }
        this.saveFavStore();
        cx.notify();
      } catch (error) {
        if (!this.alive || activeSpace()?.id !== space.id) return;
        this.pickerError = String(error);
        cx.notify();
      }
    });
  }

  startWakeLoop(cx) {
    const bus = getBus();
    this.wakeFn = () => this.wakeResolve?.();
    bus.wakeFiles = this.wakeFn;
    cx.spawn(async (cx) => {
      while (this.alive) {
        await new Promise((r) => { this.wakeResolve = r; });
        this.wakeResolve = null;
        if (!this.alive) break;
        cx.notify();
      }
    });
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  clearWatchedRoot() {
    const bus = getBus();
    if (this.watchedRootRef && bus.watchedRoot === this.watchedRootRef) {
      bus.watchedRoot = null;
      cacheReset(bus);
    }
    this.watchedRootRef = null;
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    {
      const bus = getBus();
      cacheReset(bus);
      this.watchedRootRef = bus.watchedRoot = {
        root, on: null, linuxSkipIgnored: window()?.platform === "linux" || Boolean(settings()?.wsl),
      };
    }
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch && this.alive) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            const bus = getBus();
            bus.watchGen++;
            const normRoot = normKey(root);
            const hitRoot = paths.some((p) => normKey(p) === normRoot);
            if (hitRoot) {
              bus.cache.clear();
              bus.freshAt.clear();
              bus.cacheEpoch.clear();
            } else {
              for (const changed of paths) {
                const nc = normKey(changed);
                const prefix = nc.endsWith("/") ? nc : nc + "/";
                for (const k of [...bus.cache.keys()]) {
                  if (k.endsWith(`|${nc}`) || k.includes(`|${prefix}`)) cacheDrop(bus, k);
                }
              }
            }
            bus.onDiskChange?.(paths);
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) {
          context.watch = null;
          this.clearWatchedRoot();
        }
      }
    });
  }

  current(context) {
    return this.context === context && treeKey(this.effectiveLocation()) === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort(sortEntries));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    if (checking()) return;
    const space = activeSpace();
    const location = this.effectiveLocation(space);
    const { cwd, on } = location, next = treeKey(location);
    const visiting = next !== this.context?.key;
    if (visiting) {
      cacheReset(getBus());
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders });
        this.context.watch?.pending?.cancel();
        this.clearWatchedRoot();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 };
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = {};
      this.hovered = null;
      this.copiedId = null;
      this.copiedStamp++;
      this.prefetchedHoverKey = null;
      this.hoverSeq++;
      this.pickerError = null;
      if (space?.id !== this.activeSpaceId) this.addMenuOpen = false;
      this.activeSpaceId = space?.id;
      this.error = null;
      this.limited = false;
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    const fopts = this.favOpts();
    const { record, mutated } = ensureSpaceRecord(this.favStore, space, resolveSpaceHome(space, panes(), fopts), fopts);
    const pruned = pruneClosedSpaces(this.favStore, fopts.liveSpaceIds, new Set(
      Object.values(this.favStore.bySpaceId).map((r) => r.folderKey?.split("|")[0]).filter((m) => m && !spaces().some((s) => s.machine === m))));
    if (mutated || pruned) this.saveFavStore();
    if (!this.loading) this.ensureOpenFavFoldersLoaded(record, cx, true);
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) return;
    if (context.catchUp && !context.dirtyAt) context.dirtyAt = now + 1;
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async (cx) => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        try {
          await this.loadFolder("", context);
        } catch (e) {
          // A pinned root that no longer exists falls back to the terminal folder.
          if (space?.id && this.rootOverrideBySpace.has(space.id) && this.current(context)) {
            this.rootOverrideBySpace.delete(space.id);
            return;
          }
          throw e;
        }
        for (const sub of [...this.folders]) {
          if (!this.current(context)) return;
          try {
            await this.loadFolder(sub, context);
          } catch {
            // The expanded subfolder was deleted or renamed: drop it and keep refreshing the rest.
            if (!this.current(context)) return;
            for (const folder of [...this.folders]) if (folder === sub || folder.startsWith(sub + "/")) {
              this.folders.delete(folder);
              this.entries.delete(folder);
            }
          }
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) return;
        const marks = {};
        const addMarks = (root, status) => {
          if (status?.code !== 0) return;
          for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[normKey(under(root, entry.slice(3)))] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        };
        let covered = dirtyAtListing;
        const rootTop = top?.code === 0 ? top.stdout.trim() : "";
        if (rootTop) {
          const scan = await repoStatus(rootTop, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) return;
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) context.catchUp = true;
          addMarks(rootTop, status);
        } else {
          context.watchAt = Date.now();
        }
        // Pinned repo files keep their git badges when the terminal cds outside the Space home repo.
        const spaceHome = resolveSpaceHome(space, panes(), { windows: this.localWindows() });
        if (spaceHome && (space?.machine ?? null) === (on ?? null)
          && normKey(spaceHome) !== normKey(cwd)
          && (!rootTop || (normKey(spaceHome) !== normKey(rootTop) && resolveOpenTarget(spaceHome, [rootTop]).root !== rootTop))) {
          const homeTop = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: spaceHome, on }).catch(() => null);
          const homeRoot = homeTop?.code === 0 ? homeTop.stdout.trim() : "";
          if (homeRoot && normKey(homeRoot) !== normKey(rootTop)) {
            const scan = await repoStatus(homeRoot, on, request, cx, () => this.context === context).catch(() => null);
            if (scan?.status) addMarks(homeRoot, scan.status);
          }
        }
        if (!this.current(context)) return;
        if (context.dirtyAt <= covered) context.dirtyAt = 0;
        this.marks = marks;
        this.error = null;
      } catch (e) {
        if (this.current(context)) this.error = String(e);
      } finally {
        if (this.context === context) this.loading = false;
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  prefetchAbs(absPath, on, cx, targetWindows) {
    if (on) return;
    const bus = getBus(), ck = favItemKey(absPath, on, { windows: this.localWindows(), targetWindows });
    const watched = this.treeWatches(absPath, targetWindows);
    if (watched && bus.cache.has(ck) && bus.cacheEpoch.get(ck) === bus.watchEpoch) return;
    const seq = this.hoverSeq;
    cx.timer.after(40, (cx) => {
      if (this.hoverSeq !== seq || !this.alive) return;
      cx.spawn(async () => {
        try {
          const startGen = bus.watchGen, startEpoch = bus.watchEpoch;
          const text = await readTextFile(absPath, { on: null });
          if (!this.alive || this.hoverSeq !== seq || bus.watchGen !== startGen || bus.watchEpoch !== startEpoch || typeof text !== "string") return;
          if (!watched) cacheDrop(bus, ck);
          cachePut(bus, ck, text, startEpoch, true);
          if (!watched && bus.cache.has(ck)) this.prefetchedHoverKey = ck;
        } catch {}
      });
    });
  }

  treeWatches(absPath, targetWindows) {
    const root = this.context?.watch?.root;
    const win = resolvePathWindows(absPath, null, { windows: this.localWindows(), targetWindows });
    return Boolean(root && resolveOpenTarget(absPath, [root], { windows: win }).root === root);
  }

  openAbsFile(absPath, on, cx, targetWindows) {
    const space = activeSpace();
    if (!space) return;
    const openWin = resolvePathWindows(absPath, on, { windows: this.localWindows(), targetWindows });
    const roots = [
      (space.machine ?? null) === (on ?? null) ? resolveSpaceHome(space, panes(), { windows: openWin }) : null,
      (this.on ?? null) === (on ?? null) ? this.root : null,
    ];
    const { root, path } = resolveOpenTarget(absPath, roots, { windows: openWin });
    const bus = getBus();
    // Outside the tree's watcher, only reuse text read during this hover.
    if (!on && !this.treeWatches(absPath, openWin)) {
      const ck = favItemKey(absPath, on, { windows: this.localWindows(), targetWindows: openWin });
      if (this.prefetchedHoverKey !== ck) cacheDrop(bus, ck);
      this.prefetchedHoverKey = null;
      this.hoverSeq++;
    }
    ++bus.navToken;
    bus.navTokenBySpace[space.id] = (bus.navTokenBySpace[space.id] ?? 0) + 1;
    bus.bySpace[space.id] = { root, path, on: on ?? null, windows: openWin, seq: mintSpaceNavSeq(bus, space.id) };
    const viewerHidden = Boolean(findNode(layout(), "viewer")?.hidden);
    if (!bus.viewerShown || viewerHidden) {
      bus.viewerShown = true;
      run("layout.show", { id: "viewer" });
    }
    bus.wakeViewer?.();
    cx.notify();
  }

  copyPath(id, rawPath, on, cx, targetWindows) {
    const text = formatCopyPath(rawPath, on, { windows: this.localWindows(), targetWindows });
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedId = id;
    const stamp = ++this.copiedStamp;
    cx.notify();
    cx.spawn(async (acx) => {
      await acx.sleep(1400);
      if (!this.alive || this.copiedStamp !== stamp) return;
      this.copiedId = null;
      acx.notify();
    });
  }

  row({ id, item, depth, open, hint, selected, revealed, rootActive, showChevronSlot, onClick }, t) {
    const { path, dir, on, windows } = item;
    const copied = this.copiedId === id;
    const mark = on === this.on ? this.marks[normKey(path)] : null;
    return h_flex().id(id).h(28).flex_none().pl(8 + depth * 16).pr(6).gap(7).items_center().rounded(6).cursor_pointer()
      .when(selected, (el) => el.bg(t.selected).font_medium())
      .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
      .when(Boolean(revealed), (el) => el.bg(t.accent + "32"))
      .drag_paths([path], { on })
      .on_hover((over, cx) => {
        const hovered = over ? id : this.hovered === id ? null : this.hovered;
        if (hovered === this.hovered) return;
        this.hovered = hovered;
        this.prefetchedHoverKey = null;
        this.hoverSeq++;
        if (over && !dir) this.prefetchAbs(path, on, cx, windows);
        cx.notify();
      })
      .on_click(onClick)
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.copyPath(id, path, on, cx, windows);
      })
      .when(showChevronSlot, (el) => el.child(dir
        ? icon(open ? "chevron-down" : "chevron-right").size(12).flex_none().text_color(t.dim)
        : div().w(12).flex_none()))
      .child(icon(dir ? "folder" : "file").size(14).flex_none().text_color(selected || rootActive ? t.accent : t.muted))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(baseName(path)))
      .when(copied, (el) =>
        el.child(div().flex_none().whitespace_nowrap().text_size(11).text_color(t.dim).child("Copied path")))
      .when(!copied && Boolean(hint) && this.hovered !== id && !rootActive, (el) =>
        el.child(div().flex_none().max_w(96).truncate().text_size(11).text_color(t.dim).child(hint)))
      .when(!copied && Boolean(mark), (el) => el.child(div().flex_none().text_size(11)
        .text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)));
  }

  starButton(id, space, item, filled, t) {
    return h_flex().id(id).size(19).items_center().justify_center().rounded(4).flex_none()
      .cursor_pointer().text_color(filled ? t.accent : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(filled ? "Remove from Space favorites" : "Add to Space favorites")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.toggleFav(space, item, cx);
      })
      .child(icon(filled ? "star-filled" : "star").size(12.5).flex_none());
  }

  starIndicator(t) {
    return h_flex().size(19).flex_none().items_center().justify_center()
      .child(icon("star-filled").size(11.5).flex_none().text_color(t.accent).opacity(0.8));
  }

  rows(prefix, depth, out, t, space, record, activeKey, reveal) {
    if (out.length >= TOTAL || depth > 40) return out;
    const win = this.rootWindows(space);
    const keyOpts = { windows: this.localWindows(), targetWindows: win };
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? prefix + "/" + entry.name : entry.name;
      const item = { path: under(this.root, path, { windows: win }), dir: entry.dir, on: this.on, windows: win };
      const id = "file-" + path;
      const open = this.folders.has(path);
      const filled = isFavorited(record, item.path, item.on, keyOpts);
      const revealed = !item.dir && this.revealedKey?.context === this.context && this.revealedKey?.path === path;
      if (!item.dir && reveal?.rowPath === path) reveal.rowIndex = out.length;
      const row = this.row({
        id, item, depth, open, showChevronSlot: true,
        revealed,
        selected: !item.dir && activeKey === favItemKey(item.path, item.on, keyOpts),
        onClick: (_e, cx) => item.dir ? this.toggle(path, cx) : this.openAbsFile(item.path, item.on, cx, item.windows),
      }, t);
      if (space && this.hovered === id) row.child(this.starButton(id + "-star", space, item, filled, t));
      else if (filled) row.child(this.starIndicator(t));
      out.push(row);
      if (entry.dir && open) this.rows(path, depth + 1, out, t, space, record, activeKey, reveal);
    }
    return out;
  }

  favoriteRows(fav, rel, depth, out, context) {
    if (out.length >= TOTAL || depth > 40) return;
    const { t, space, record, openFolders, activeKey, overrideKey, hint, hasDirFav } = context;
    const top = depth === 0;
    const favWin = Boolean(fav.unc) || resolvePathWindows(fav.path, fav.on, { windows: this.localWindows() });
    const keyOpts = { windows: this.localWindows(), targetWindows: favWin };
    const path = top ? fav.path : under(fav.path, rel.path, { windows: favWin });
    const item = { path, dir: top ? fav.dir : rel.dir, on: fav.on, unc: Boolean(fav.unc), windows: favWin };
    const key = favItemKey(path, fav.on, keyOpts);
    const subpath = rel?.path ?? "";
    const folderKey = encodeOpenFolderKey(favItemKey(fav.path, fav.on, keyOpts), subpath);
    const id = "fav-file-" + folderKey;
    const open = item.dir && openFolders.has(folderKey);
    const rootActive = top && item.dir && overrideKey === key;
    const hovered = this.hovered === id;
    const row = this.row({
      id, item, depth, open, hint: top ? hint : "", showChevronSlot: !top || hasDirFav,
      selected: !item.dir && activeKey === key,
      rootActive,
      onClick: (_e, cx) => item.dir ? this.toggleFavFolder(space, record, fav, subpath, cx) : this.openAbsFile(path, item.on, cx, item.windows),
    }, t);

    if (top) {
      row.tooltip(path);
      if (item.dir && (hovered || rootActive)) row.child(
        div().id(id + "-root").p(3).rounded(4).flex_none().cursor_pointer().text_color(rootActive ? t.accent : t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(rootActive ? "Following folder · click to follow terminal again" : "Open as Files root")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.toggleRootOverride(space, item, cx);
          })
          .child(icon("folder-input").size(13).flex_none())
      );
    }
    const filled = isFavorited(record, path, item.on, keyOpts);
    if (hovered || rootActive) row.child(this.starButton(id + "-star", space, item, filled, t));
    else if (!top && filled) row.child(this.starIndicator(t));
    out.push(row);
    if (!open) return;
    const entries = this.favEntries.get(key);
    if (!entries?.length) {
      out.push(div().flex_none().pl(27 + (depth + 1) * 16).py(4).text_size(11.5).text_color(t.dim)
        .child(this.favErrors.get(key) || (entries ? "No files" : "Loading files…")));
      return;
    }
    for (const entry of entries) {
      if (out.length >= TOTAL) break;
      const child = { path: subpath ? subpath + "/" + entry.name : entry.name, dir: entry.dir };
      this.favoriteRows(fav, child, depth + 1, out, context);
    }
  }

  favoritesSection(space, record, activeKey, overrideKey, t) {
    const { items, collapsed } = record;
    const section = v_flex().w_full().flex_none().pt(10);
    section.child(h_flex().id("fav-section-toggle").mx(8).h(26).px(8).gap(6).flex_none().items_center().rounded(6)
      .cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleFavSection(space, record, cx))
      .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Favorites"))
      .child(div().text_size(11).text_color(t.dim).opacity(0.75).child(String(items.length)))
      .child(div().flex_1())
      .child(icon(collapsed ? "chevron-right" : "chevron-down").size(12).flex_none().text_color(t.dim)));
    if (collapsed) {
      section.child(div().h(8).flex_none());
    } else {
      const names = new Map(), rows = [];
      const openFolders = new Set(record.openFolders);
      const hasDirFav = items.some((fav) => fav.dir);
      const spaceHome = resolveSpaceHome(space, panes(), { windows: this.localWindows() });
      for (const { path } of items) {
        const name = baseName(path).toLowerCase();
        names.set(name, (names.get(name) ?? 0) + 1);
      }
      for (const fav of items) {
        const duplicate = names.get(baseName(fav.path).toLowerCase()) > 1;
        const hint = favoriteHint(fav.path, { currentRoot: this.root, spaceHome, duplicate });
        this.favoriteRows(fav, null, 0, rows, { t, space, record, openFolders, activeKey, overrideKey, hint, hasDirFav });
      }
      const list = v_flex().id("files-favorites-list").flex_none();
      // GPUI's scrollbar wrapper fills its parent, so only use it with a definite height.
      const body = rows.length > MAX_VISIBLE_FAV_ROWS
        ? list.h(this.favListHeight()).overflow_y_scrollbar().mode("hover")
        : list;
      section.child(body.px(8).pt(2).pb(10).gap(1).children(rows));
    }
    return section.child(this.divider(t));
  }

  favListHeight() {
    const logicalH = (this.panelHeight ?? 600) / (Number(settings()?.zoom) || 1);
    return Math.min(MAX_VISIBLE_FAV_ROWS * 29 + 12, Math.max(64, Math.floor((logicalH - 56) * 0.45)));
  }

  divider(t) {
    return div().h(1).w_full().flex_none().bg(t.border);
  }

  navigateToBreadcrumb(space, targetPath, cx, targetWindows) {
    if (!space || !targetPath) return;
    const terminal = terminalLocation(space);
    const opts = { windows: this.localWindows() };
    const win = resolvePathWindows(targetPath, this.on, { ...opts, targetWindows });
    const termWin = terminal.cwd ? resolvePathWindows(terminal.cwd, terminal.on, opts) : false;
    if (terminal.cwd && (this.on ?? null) === (terminal.on ?? null)
      && favItemKey(targetPath, this.on, { ...opts, targetWindows: win }) === favItemKey(terminal.cwd, terminal.on, { ...opts, targetWindows: termWin })) {
      this.clearRootOverride(space, cx);
      return;
    }
    this.rootOverrideBySpace.set(space.id, {
      cwd: targetPath,
      on: this.on ?? null,
      windows: win,
    });
    cx.notify();
  }

  breadcrumbsBar(space, overridden, terminalCwd, t) {
    const win = this.rootWindows(space);
    const crumbs = buildBreadcrumbs(this.root, {
      userHome: this.on ? "" : home(),
      windows: win,
    });
    if (!crumbs.length) return null;
    const bar = h_flex().id("files-breadcrumbs").w_full().flex_none().flex_wrap()
      .px(10).py(6).gap_x(2).gap_y(2).items_center().bg(t.raised + "44");
    for (let i = 0; i < crumbs.length; i++) {
      const crumb = crumbs[i];
      const isLast = i === crumbs.length - 1;
      if (i > 0) bar.child(icon("chevron-right").size(10).flex_none().text_color(t.dim).opacity(0.6));
      if (isLast) {
        bar.child(
          div().id(`files-crumb-${i}`).px(4).py(1).rounded(4).text_size(11.5).font_medium()
            .text_color(overridden ? t.accent : t.foreground)
            .tooltip(overridden ? `${this.root} (browsing outside ${terminalCwd || "terminal folder"})` : this.root)
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              this.copyPath(`files-crumb-${i}`, crumb.path, this.on, cx, win);
            })
            .child(crumb.label)
        );
      } else {
        bar.child(
          div().id(`files-crumb-${i}`).px(4).py(1).rounded(4).cursor_pointer().text_size(11.5)
            .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(crumb.path)
            .accessibility_label(`Open folder ${crumb.path}`)
            .on_click((_e, cx) => this.navigateToBreadcrumb(space, crumb.path, cx, win))
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              this.copyPath(`files-crumb-${i}`, crumb.path, this.on, cx, win);
            })
            .child(crumb.label)
        );
      }
    }
    return v_flex().w_full().flex_none().child(bar).child(this.divider(t));
  }

  addMenu(space, record, t) {
    const menu = v_flex().rounded(9).p(4).w(212).bg(t.popover ?? t.raised ?? t.surface ?? t.background)
      .border_1().border_color(t.border).shadow_md();
    const action = (id, label, image, onClick) => h_flex().id(id).h(26).px(8).gap(7).items_center().rounded(5)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click(onClick)
      .child(icon(image).size(14).flex_none().text_color(t.muted))
      .child(div().text_size(12).child(label));
    const { root, on } = this;
    if (root) {
      const win = this.rootWindows(space);
      const pinned = isFavorited(record, root, on, { windows: this.localWindows(), targetWindows: win });
      menu.child(action("fav-add-current", pinned ? "Unpin current folder" : "Pin current folder",
        pinned ? "star-filled" : "folder-plus", (_e, cx) => {
          this.addMenuOpen = false;
          this.toggleFav(space, { path: root, dir: true, on, windows: win }, cx);
        }));
    }
    if (!on) {
      menu.child(action("fav-add-file", "Add favorite file…", "file-plus", (_e, cx) => this.pickFavorites(space, false, cx)));
      menu.child(action("fav-add-folder", "Add favorite folder…", "folder-plus", (_e, cx) => this.pickFavorites(space, true, cx)));
    } else {
      menu.child(div().text_size(11.5).text_color(t.dim).px(8).py(4).child("Hover any tree row to star it"));
    }
    return Popover.new("fav-add-menu").anchor("top_right").open(this.addMenuOpen)
      .on_open_change((open, cx) => {
        this.addMenuOpen = open;
        this.pickerError = null;
        cx.notify();
      })
      .trigger(h_flex().id("files-fav-add-btn").size(24).flex_none().items_center().justify_center().rounded(5)
        .cursor_pointer().text_color(this.addMenuOpen ? t.foreground : t.muted)
        .when(this.addMenuOpen, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Add favorite file or folder")
        .child(icon("plus").size(14).flex_none()))
      .content(menu);
  }

  render(cx) {
    const space = activeSpace();
    if (!checking()) this.syncRevealRequest(space, cx);
    const location = this.effectiveLocation(space);
    const { overridden, terminalCwd } = location;
    if (!checking()) {
      if (treeKey(location) !== this.context?.key) this.refresh(cx);
      else this.refreshIfDue(cx);
    }
    const t = theme();
    const bare = props()?.bare === true;
    const bus = getBus();
    const viewerNode = findNode(layout(), "viewer");
    if (viewerNode) bus.viewerShown = !viewerNode.hidden;
    const currentOpen = space ? (bus.loadedBySpace?.[space.id] ?? bus.bySpace[space.id]) : null;
    const openWin = currentOpen
      ? (typeof currentOpen.windows === "boolean"
        ? currentOpen.windows
        : resolvePathWindows(currentOpen.root, currentOpen.on, { windows: !currentOpen.on && window()?.platform === "windows" && !settings()?.wsl }))
      : false;
    const activeKey = bus.viewerShown && currentOpen ? favItemKey(under(currentOpen.root, currentOpen.path, { windows: openWin }), currentOpen.on, { targetWindows: openWin }) : null;
    const record = space ? this.favStore.bySpaceId[space.id] : null;
    const overrideKey = overridden ? favItemKey(this.root, this.on, { windows: this.localWindows(), targetWindows: this.rootWindows(space) }) : null;
    const header = h_flex().h(bare ? 32 : 40).flex_none().px(12).gap(6).items_center()
      .when(bare, (el) => el.text_size(12.5))
      .child(icon("folder").size(14).flex_none().text_color(overridden ? t.accent : t.muted))
      .child((bare ? div().font_medium() : div().font_semibold()).flex_none().child("Files"))
      .when(this.copiedId?.startsWith("files-crumb-"), (el) =>
        el.child(div().flex_none().whitespace_nowrap().text_size(11.5).text_color(t.dim).child("Copied path")))
      .child(div().flex_1());
    if (overridden) header.child(
      h_flex().id("files-reset-root").size(24).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(t.accent).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Follow terminal folder again")
        .on_click((_e, cx) => this.clearRootOverride(space, cx))
        .child(icon("rotate-ccw").size(13).flex_none())
    );
    if (space) header.child(this.addMenu(space, record, t));
    const breadcrumbs = this.root ? this.breadcrumbsBar(space, overridden, terminalCwd, t) : null;

    const pending = this.pendingReveal;
    const reveal = pending?.rowPath && pending.context === this.context && pending.spaceId === space?.id ? pending : null;
    if (reveal) reveal.rowIndex = null;
    const treeRows = this.rows("", 0, [], t, space, record, activeKey, reveal);
    if (reveal && !reveal.scrollScheduled) {
      reveal.scrollScheduled = true;
      // Scroll after the expanded rows have been laid out.
      cx.timer.after(16, () => {
        if (this.pendingReveal !== reveal || activeSpace()?.id !== reveal.spaceId || !this.current(reveal.context)) return;
        this.pendingReveal = null;
        if (reveal.rowIndex !== null) this.treeScroll.scroll_to_item(reveal.rowIndex, "center");
      });
    }

    return v_flex().id("files").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .on_size_change(({ height }, cx) => { if (height !== this.panelHeight) { this.panelHeight = height; cx.notify(); } })
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(header)
      .child(this.divider(t))
      .when(Boolean(breadcrumbs), (el) => el.child(breadcrumbs))
      .when(Boolean(this.pickerError), (el) => el.child(div().px(12).py(4).text_size(11.5).text_color(t.dim)
        .child("Could not open the picker. Try again from +. " + this.pickerError)))
      .when(Boolean(record?.items.length), (el) => el.child(this.favoritesSection(space, record, activeKey, overrideKey, t)))
      .child(
        v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").px(8).pt(12).pb(8).gap(1)
          .track_scroll(this.treeScroll)
          .children(treeRows)
          .when(Boolean(this.error) || !this.entries.get("")?.length, (el) =>
            el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")))
          )
          .when(this.limited, (el) =>
            el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))
          )
      );
  }
}
