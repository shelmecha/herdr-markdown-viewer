// Pure favorites model + platform-aware path helpers (no Herdr host imports).
//
// Windows paths (`C:\x`, `\\server\share`) are slash-normalized and compared case-insensitively.
// POSIX paths (local Linux/WSL or any remote `on` machine) are kept literal and case-sensitive.

const DRIVE_RE = /^[a-zA-Z]:(?:[\\/]|$)/;
const VERBATIM_UNC_RE = /^(?:\\\\\?\\UNC\\|\/\/\?\/UNC\/)/i;
const VERBATIM_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)(?=[a-zA-Z]:[\\/])/i;
const stripVerbatimPrefix = (raw) => {
  if (VERBATIM_UNC_RE.test(raw)) return "//" + raw.slice(8);
  if (VERBATIM_DRIVE_RE.test(raw)) return raw.slice(4);
  return raw;
};

const isDriveOrUncBackslash = (raw) => {
  const s = stripVerbatimPrefix(raw);
  return DRIVE_RE.test(s) || /^\\\\/.test(s);
};
const isWinLike = (raw) => {
  const s = stripVerbatimPrefix(raw);
  return DRIVE_RE.test(s) || /^\\\\/.test(s) || /^\/\/[^/]/.test(s);
};

export function isWindowsTarget(path = "", { on = null, platform = "windows", wsl = false } = {}) {
  const raw = String(path ?? "");
  if (isDriveOrUncBackslash(raw)) return true;
  if (on !== null && on !== undefined) return false;
  if (platform !== "windows" || Boolean(wsl)) return false;
  return true;
}

export function normSlash(path, { windows = null } = {}) {
  let raw = String(path ?? "");
  const hasVerbatim = VERBATIM_UNC_RE.test(raw) || VERBATIM_DRIVE_RE.test(raw);
  const win = windows ?? (hasVerbatim || isDriveOrUncBackslash(raw) || (!raw.startsWith("/") && raw.includes("\\")));
  if (win && hasVerbatim) raw = stripVerbatimPrefix(raw);
  let clean = win ? raw.replace(/\\/g, "/") : raw;
  // POSIX treats a leading "//" (any run of slashes) as "/", never as a UNC share.
  if (windows === false) clean = clean.replace(/^\/{2,}/, "/");
  if (win && /^\/\/[^/]+(?:\/[^/]+)?\/?$/.test(clean)) return clean.replace(/\/+$/, "");
  if (/^(?:[a-z]:)?\/+$/i.test(clean)) {
    return clean.startsWith("/") && !win ? "/" : clean.replace(/\/+$/, "/");
  }
  return clean.replace(/\/+$/, "");
}

export function normKey(path, opts = {}) {
  const raw = String(path ?? "");
  const win = opts.windows ?? isWinLike(raw);
  const clean = normSlash(raw, { windows: win });
  const caseInsensitive = typeof opts.caseInsensitive === "boolean" ? opts.caseInsensitive : win;
  return caseInsensitive ? clean.toLowerCase() : clean;
}

// Remote hosts are POSIX unless the path is a drive / backslash-UNC path (remote Windows SSH host).
export function targetWindows(path, on = null, opts = {}) {
  if (!on) return opts.windows;
  return isDriveOrUncBackslash(String(path ?? ""));
}

export function resolvePathWindows(path, on = null, opts = {}) {
  if (isDriveOrUncBackslash(String(path ?? ""))) return true;
  if (typeof opts.targetWindows === "boolean") return opts.targetWindows;
  return Boolean(targetWindows(path, on, opts));
}

export function formatCopyPath(path, on = null, opts = {}) {
  if (typeof path !== "string" || !path) return "";
  return normSlash(path, { windows: resolvePathWindows(path, on, opts) });
}

export function favItemKey(path, on = null, opts = {}) {
  return `${on ?? ""}|${normKey(path, { windows: resolvePathWindows(path, on, opts) })}`;
}

export function itemTargetOpts(item, opts = {}) {
  if (typeof item?.windows === "boolean") return { ...opts, targetWindows: item.windows };
  if (item?.unc) return { ...opts, targetWindows: true };
  return opts;
}

const winFor = (raw, opts = {}) => opts.windows ?? isWinLike(raw);

export function under(root, rel, opts = {}) {
  const win = opts.windows ?? (isWinLike(String(root ?? "")) || (!String(root ?? "").startsWith("/") && String(root ?? "").includes("\\")));
  const base = normSlash(root, { windows: win });
  const text = String(rel ?? "");
  const tail = (win ? text.replace(/\\/g, "/") : text).replace(/^\/+/, "").replace(/\/+$/, "");
  return base && tail ? `${base.endsWith("/") ? base : base + "/"}${tail}` : base || tail;
}

export function baseName(path, opts = {}) {
  const clean = normSlash(path, { windows: opts.windows ?? null });
  return clean.endsWith("/") ? clean : clean.slice(clean.lastIndexOf("/") + 1);
}

export function parentDir(path, opts = {}) {
  const clean = normSlash(path, { windows: opts.windows ?? null });
  if (clean.endsWith("/")) return clean;
  // A UNC server or share root is its own root, like "C:/" and "/".
  if (opts.windows !== false && /^\/\/[^/]+(?:\/[^/]+)?$/.test(clean)) return clean;
  const slash = clean.lastIndexOf("/");
  if (slash === 0 || (slash === 2 && /^[a-z]:/i.test(clean))) return clean.slice(0, slash + 1);
  return slash < 0 ? "" : clean.slice(0, slash);
}

export function relativeTo(path, root, opts = {}) {
  if (!root) return null;
  const win = opts.windows ?? (winFor(String(root), {}) || winFor(String(path ?? ""), {}));
  const clean = normSlash(root, { windows: win });
  const prefix = clean.endsWith("/") ? clean : clean + "/";
  const full = normSlash(path, { windows: win });
  if (full.length <= prefix.length) return null;
  const same = win ? full.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() : full.startsWith(prefix);
  return same ? full.slice(prefix.length) : null;
}

export function computeRevealPlan(fullPath, on, { currentRoot, currentOn, terminalCwd, terminalOn, windows } = {}) {
  const machine = on ?? null;
  const win = isDriveOrUncBackslash(String(fullPath ?? "")) || (windows ?? isWinLike(String(fullPath ?? "")));
  const opts = { windows: win };
  const absolute = normSlash(fullPath, opts);
  if (!(win ? /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/)/i : /^\//).test(absolute)) return null;
  for (const [action, root, rootOn] of [["keep", currentRoot, currentOn], ["follow", terminalCwd, terminalOn]]) {
    if (machine !== (rootOn ?? null)) continue;
    const path = relativeTo(absolute, root, opts);
    if (path !== null) return { action, root, on: machine, path, windows: win };
  }
  const root = parentDir(absolute, opts);
  const path = relativeTo(absolute, root, opts);
  return path === null ? null : { action: "override", root, on: machine, path, windows: win };
}

export function buildBreadcrumbs(rootPath, { userHome = "", windows } = {}) {
  if (!rootPath) return [];
  const win = isDriveOrUncBackslash(String(rootPath)) || (windows ?? isWinLike(String(rootPath)));
  const opts = { windows: win };
  const clean = normSlash(rootPath, opts);
  const trimmed = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+|\/)$/i.test(clean) ? clean : clean.replace(/\/+$/, "");
  if (!trimmed) return [];

  if (userHome) {
    const cleanHome = normSlash(userHome, opts).replace(/(?<=.)\/+$/, "");
    if (cleanHome) {
      if (normKey(trimmed, opts) === normKey(cleanHome, opts)) {
        return [{ label: "~", path: cleanHome }];
      }
      const rel = relativeTo(trimmed, cleanHome, opts);
      if (rel !== null) {
        const crumbs = [{ label: "~", path: cleanHome }];
        let acc = cleanHome;
        for (const part of rel.split("/").filter(Boolean)) {
          acc = under(acc, part, opts);
          crumbs.push({ label: part, path: acc });
        }
        return crumbs;
      }
    }
  }

  const unc = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/.exec(trimmed);
  if (win && unc) {
    const crumbs = [{ label: unc[1], path: unc[1] }];
    let acc = unc[1];
    for (const part of (unc[2] ?? "").split("/").filter(Boolean)) {
      acc = under(acc, part, opts);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const drive = /^([a-z]:)(?:\/(.*))?$/i.exec(trimmed);
  if (win && drive) {
    const driveRoot = `${drive[1]}/`;
    const crumbs = [{ label: drive[1], path: driveRoot }];
    let acc = driveRoot;
    for (const part of (drive[2] ?? "").split("/").filter(Boolean)) {
      acc = under(acc, part, opts);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (trimmed.startsWith("/")) {
    const crumbs = [{ label: "/", path: "/" }];
    let acc = "/";
    for (const part of trimmed.slice(1).split("/").filter(Boolean)) {
      acc = under(acc, part, opts);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const parts = trimmed.split("/").filter(Boolean);
  const crumbs = [];
  let acc = "";
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

export function favoriteHint(favPath, { currentRoot = "", spaceHome = "", duplicate = false, windows } = {}) {
  const opts = { windows };
  const cleanFav = normSlash(favPath, opts), key = normKey(cleanFav, opts);
  if (key === normKey(currentRoot, opts) || key === normKey(spaceHome, opts)) return "";
  for (const root of [currentRoot, spaceHome]) {
    const rel = relativeTo(cleanFav, root, opts);
    if (rel !== null) return parentDir(rel, opts) || (duplicate ? baseName(root, opts) : "");
  }
  return baseName(parentDir(cleanFav, opts), opts);
}

export function parentHint(favPath, spaceHome, opts = {}) {
  return favoriteHint(favPath, { spaceHome, windows: opts.windows });
}

export function resolveSpaceHome(space, allPanes = [], opts = {}) {
  if (!space) return "";
  const tabIds = new Set((space.tabs ?? []).map((tab) => tab.id));
  const live = allPanes.find((pane) => tabIds.has(pane.tab) && pane.cwd)?.cwd;
  return normSlash(live || space.folder || "", { windows: opts.windows ?? null });
}

export function resolveOpenTarget(absPath, candidateRoots = [], opts = {}) {
  for (const root of candidateRoots) {
    const path = relativeTo(absPath, root, opts);
    if (path !== null) return { root, path };
  }
  return { root: parentDir(absPath, opts), path: baseName(absPath, opts) };
}

// Translate a path from the native (Windows) picker into the WSL distro's namespace.
export function translatePickerPathForWsl(winPath, wslDistro = "") {
  const raw = String(winPath ?? "");
  if (!wslDistro) return raw;
  const back = raw.replace(/\//g, "\\");
  const unc = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(?:\\(.*))?$/i.exec(back);
  if (unc && unc[1].toLowerCase() === String(wslDistro).toLowerCase()) {
    return "/" + (unc[2] ?? "").replace(/\\/g, "/");
  }
  if (raw.startsWith("/")) return raw;
  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(raw);
  if (drive) {
    const rest = drive[2].replace(/\\/g, "/");
    return ("/mnt/" + drive[1].toLowerCase() + "/" + rest).replace(/\/+$/, "") || "/";
  }
  return raw;
}

export const encodeOpenFolderKey = (favKey, rel = "") => JSON.stringify([String(favKey ?? ""), String(rel ?? "")]);

// Decode `[favKey, rel]` from JSON or the legacy `favKey::rel` string. `knownFavKeys` (the
// favItemKeys of the record) disambiguates legacy strings whose child name contains "::".
export function decodeOpenFolderKey(raw, knownFavKeys = null) {
  if (typeof raw !== "string") return ["", ""];
  if (raw.startsWith("[")) {
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && typeof v[1] === "string") return [v[0], v[1]];
    } catch {}
  }
  if (knownFavKeys) {
    let best = null;
    for (const k of knownFavKeys) {
      if (raw.startsWith(k + "::") && (best === null || k.length > best.length)) best = k;
    }
    if (best !== null) return [best, raw.slice(best.length + 2)];
  }
  const idx = raw.indexOf("::");
  return idx < 0 ? [raw, ""] : [raw.slice(0, idx), raw.slice(idx + 2)];
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function normalizeItems(items) {
  const normalized = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!isRecord(item) || typeof item.path !== "string") continue;
    const unc = item.unc === true || /^\\\\/.test(item.path);
    const path = normSlash(item.path, unc ? { windows: true } : {});
    if (!/^(?:[a-z]:)?\//i.test(path)) continue;
    const on = typeof item.on === "string" ? item.on : null;
    const key = favItemKey(path, on, unc ? { targetWindows: true } : {});
    if (!normalized.has(key)) {
      const entry = { path, dir: Boolean(item.dir), on, addedAt: Number.isFinite(item.addedAt) ? item.addedAt : 0 };
      if (unc && /^\/\/[^/]/.test(path)) entry.unc = true;
      normalized.set(key, entry);
    }
  }
  return [...normalized.values()];
}

export function parseFavoritesStore(rawJson) {
  let raw;
  try { raw = JSON.parse(rawJson); } catch {}
  const store = { version: 1, bySpaceId: {}, byFolderKey: {} };
  if (raw?.version !== 1) return store;
  if (isRecord(raw.bySpaceId)) {
    store.bySpaceId = Object.fromEntries(Object.entries(raw.bySpaceId).filter(([, value]) => isRecord(value)).map(([id, value]) => {
      const folderKey = typeof value.folderKey === "string" && value.folderKey ? value.folderKey : null;
      const items = normalizeItems(value.items);
      const known = new Set(items.map((item) => itemKey(item)));
      return [id, {
        folderKey,
        collapsed: Boolean(value.collapsed),
        openFolders: Array.isArray(value.openFolders) ? [...new Set(value.openFolders.filter((key) => typeof key === "string").map((key) => encodeOpenFolderKey(...decodeOpenFolderKey(key, known))))] : [],
        items,
        hydrated: typeof value.hydrated === "boolean" ? value.hydrated : folderKey !== null || items.length > 0,
      }];
    }));
  }
  if (isRecord(raw.byFolderKey)) {
    store.byFolderKey = Object.fromEntries(Object.entries(raw.byFolderKey).map(([key, items]) => [key, normalizeItems(items)]));
  }
  return store;
}

export const serializeFavoritesStore = (store) => JSON.stringify(store);

// The shared folder key for a Space. A bare OS home directory is never a shared repo key.
export function makeSpaceFolderKey(space, liveHome = null, { userHome = "", windows } = {}) {
  const candidate = liveHome || space?.folder || "";
  const candKey = normKey(candidate, { windows });
  const homeKey = userHome ? normKey(userHome, { windows }) : "";
  if (!candKey || (homeKey && candKey === homeKey)) return null;
  return `${space?.machine ?? ""}|${candKey}`;
}

const cloneItem = (item) => ({ ...item });
const itemKey = (item, opts = {}) => favItemKey(item.path, item.on, itemTargetOpts(item, opts));

// Accept either `(liveHome, opts)` or a bare `opts` object in the liveHome slot.
function splitArgs(liveHome, opts) {
  if (liveHome !== null && typeof liveHome === "object") return [null, liveHome];
  return [liveHome ?? null, opts ?? {}];
}

function toSet(ids) {
  if (!ids) return null;
  return ids instanceof Set ? ids : new Set(ids);
}

// Mirror a record's pins into byFolderKey. Records of other *open* Spaces on the same
// folder keep their pins alive so one Space's unpin never clobbers a live sibling.
export function syncFolderKey(store, folderKey, changedRecord, liveSpaceIds = null, opts = {}) {
  if (folderKey === null || folderKey === undefined) return;
  const live = toSet(liveSpaceIds);
  const merged = new Map();
  for (const item of changedRecord.items) merged.set(itemKey(item, opts), cloneItem(item));
  if (live) {
    for (const [id, other] of Object.entries(store.bySpaceId)) {
      if (other === changedRecord || !live.has(id) || other.folderKey !== folderKey) continue;
      for (const item of other.items) {
        const key = itemKey(item, opts);
        if (!merged.has(key)) merged.set(key, cloneItem(item));
      }
    }
  }
  store.byFolderKey[folderKey] = [...merged.values()];
}

// Drop records for Spaces that closed. Records on machines with no open Spaces are kept
// (the machine may be loading or unavailable). Returns true when anything was removed.
export function pruneClosedSpaces(store, liveSpaceIds, unavailableMachines = new Set()) {
  const live = toSet(liveSpaceIds);
  if (!live || live.size === 0) return false;
  let pruned = false;
  const next = {};
  for (const [id, record] of Object.entries(store.bySpaceId)) {
    const machine = record.folderKey ? record.folderKey.slice(0, record.folderKey.indexOf("|")) : "";
    const keep = live.has(id) || (machine && unavailableMachines.has(machine))
      || (!record.folderKey && unavailableMachines.size > 0);
    if (keep) next[id] = record; else pruned = true;
  }
  if (pruned) store.bySpaceId = next;
  return pruned;
}

export function ensureSpaceRecord(store, space, liveHome = null, opts = {}) {
  if (!space?.id) return { record: null, mutated: false };
  const keyOpts = { userHome: opts.userHome ?? "", windows: opts.windows };
  const nextKey = makeSpaceFolderKey(space, liveHome, keyOpts);

  if (!Object.hasOwn(store.bySpaceId, space.id)) {
    const fallbackItems = nextKey && store.byFolderKey[nextKey];
    const items = Array.isArray(fallbackItems) ? fallbackItems.map(cloneItem) : [];
    const record = { folderKey: nextKey, collapsed: false, openFolders: [], items, hydrated: Boolean(nextKey) };
    store.bySpaceId = { ...store.bySpaceId, [space.id]: record };
    return { record, mutated: items.length > 0 || Boolean(nextKey) };
  }

  const record = store.bySpaceId[space.id];
  record.hydrated ??= record.folderKey !== null || record.items.length > 0;
  let mutated = false;
  const machine = space.machine ?? "";
  const norm = (path) => normKey(path, { windows: opts.windows });

  // Self-heal stores written before the fix, where Herdr's stale creation folder became the key.
  const staleCreationKey = space.folder && liveHome && norm(space.folder) !== norm(liveHome)
    ? makeSpaceFolderKey(space, space.folder, keyOpts) : null;
  if (record.folderKey && staleCreationKey && record.folderKey === staleCreationKey && nextKey && nextKey !== record.folderKey) {
    const relOpts = { windows: opts.windows };
    const underHome = (item) => norm(item.path) === norm(liveHome) || relativeTo(item.path, liveHome, relOpts) !== null;
    // Pins already saved under the new key join the record so later toggles never overwrite them.
    const importSaved = () => {
      const have = new Map(record.items.map((item, i) => [itemKey(item, relOpts), i]));
      const saved = Array.isArray(store.byFolderKey[nextKey]) ? store.byFolderKey[nextKey] : [];
      for (const item of saved) {
        const key = itemKey(item, relOpts);
        // The destination's saved entry wins for a duplicate (keeps its original addedAt).
        if (have.has(key)) record.items[have.get(key)] = cloneItem(item);
        else { have.set(key, record.items.length); record.items.push(cloneItem(item)); }
      }
    };
    if (record.items.length === 0) {
      importSaved();
      record.folderKey = nextKey;
      mutated = true;
    } else if (record.items.every(underHome)) {
      const moved = new Set(record.items.map((item) => itemKey(item, relOpts)));
      // Another live Space still keyed by the stale folder keeps its pins there.
      const live = toSet(opts.liveSpaceIds);
      const stillPinned = new Set();
      if (live) {
        for (const [id, other] of Object.entries(store.bySpaceId)) {
          if (other === record || !live.has(id) || other.folderKey !== staleCreationKey) continue;
          for (const item of other.items) stillPinned.add(itemKey(item, relOpts));
        }
      }
      const stale = store.byFolderKey[staleCreationKey];
      if (Array.isArray(stale)) {
        store.byFolderKey[staleCreationKey] = stale.filter((item) => {
          const key = itemKey(item, relOpts);
          return !moved.has(key) || stillPinned.has(key);
        });
      }
      importSaved();
      store.byFolderKey[nextKey] = record.items.map(cloneItem);
      record.folderKey = nextKey;
      mutated = true;
    }
  }

  // A Space that started in the OS home directory must not keep the home as a shared key.
  if (record.folderKey && opts.userHome && record.folderKey === `${machine}|${norm(opts.userHome)}`) {
    delete store.byFolderKey[record.folderKey];
    record.folderKey = null;
    mutated = true;
  }

  // Late cwd (or `~` -> repo) arrival.
  if (record.folderKey === null && nextKey !== null) {
    record.folderKey = nextKey;
    mutated = true;
    if (!record.hydrated && record.items.length === 0) {
      const fallbackItems = store.byFolderKey[nextKey];
      if (Array.isArray(fallbackItems) && fallbackItems.length > 0) record.items = fallbackItems.map(cloneItem);
    } else if (record.items.length > 0) {
      // Union the Space pins with whatever the repo already had saved (neither side is lost).
      const have = new Set(record.items.map((item) => itemKey(item, { windows: opts.windows })));
      const saved = Array.isArray(store.byFolderKey[nextKey]) ? store.byFolderKey[nextKey] : [];
      for (const item of saved) {
        const key = itemKey(item, { windows: opts.windows });
        if (!have.has(key)) { have.add(key); record.items.push(cloneItem(item)); }
      }
      syncFolderKey(store, nextKey, record, opts.liveSpaceIds, { windows: opts.windows });
    }
    record.hydrated = true;
  }
  return { record, mutated };
}

export function isFavorited(record, absPath, on = null, opts = {}) {
  const key = favItemKey(absPath, on, opts);
  return record?.items.some((item) => itemKey(item, opts) === key) ?? false;
}

function mirrorItems(store, record, opts) {
  syncFolderKey(store, record.folderKey, record, opts.liveSpaceIds, { windows: opts.windows });
}

export function addFavorite(store, space, { path, dir, on = null, unc = false, windows, now = Date.now() }, liveHomeArg = null, optsArg = {}) {
  const [liveHome, opts] = splitArgs(liveHomeArg, optsArg);
  const { record } = ensureSpaceRecord(store, space, liveHome, opts);
  if (!record) return;
  const effOpts = itemTargetOpts({ unc, windows }, opts);
  const win = resolvePathWindows(path, on, effOpts);
  const clean = normSlash(path, { windows: win }), key = favItemKey(clean, on, { ...opts, targetWindows: win });
  const isUnc = win && /^\/\/[^/]/.test(clean);
  const existing = record.items.find((item) => itemKey(item, opts) === key);
  if (existing) {
    existing.dir = Boolean(dir);
    if (isUnc) existing.unc = true; else delete existing.unc;
  } else {
    const entry = { path: clean, dir: Boolean(dir), on: on ?? null, addedAt: now };
    if (isUnc) entry.unc = true;
    record.items.push(entry);
  }
  if (!dir) record.openFolders = record.openFolders.filter((open) => decodeOpenFolderKey(open)[0] !== key);
  mirrorItems(store, record, opts);
}

export function removeFavorite(store, space, absPath, on = null, liveHomeArg = null, optsArg = {}) {
  const [liveHome, opts] = splitArgs(liveHomeArg, optsArg);
  const { record } = ensureSpaceRecord(store, space, liveHome, opts);
  if (!record) return;
  const key = favItemKey(absPath, on, opts);
  record.items = record.items.filter((item) => itemKey(item, opts) !== key);
  record.openFolders = record.openFolders.filter((open) => decodeOpenFolderKey(open)[0] !== key);
  mirrorItems(store, record, opts);
}

export function toggleFavorite(store, space, item, liveHomeArg = null, optsArg = {}) {
  const [liveHome, opts] = splitArgs(liveHomeArg, optsArg);
  const { record } = ensureSpaceRecord(store, space, liveHome, opts);
  if (!record) return { favorited: false };
  const effOpts = itemTargetOpts(item, opts);
  const favorited = !isFavorited(record, item.path, item.on, effOpts);
  if (favorited) addFavorite(store, space, item, liveHome, effOpts);
  else removeFavorite(store, space, item.path, item.on, liveHome, effOpts);
  return { favorited };
}

export function setFavoritesCollapsed(store, space, collapsed, liveHomeArg = null, optsArg = {}) {
  const [liveHome, opts] = splitArgs(liveHomeArg, optsArg);
  const { record } = ensureSpaceRecord(store, space, liveHome, opts);
  if (record) record.collapsed = Boolean(collapsed);
}

export function toggleFavFolderOpen(store, space, favFolderKey, liveHomeArg = null, optsArg = {}) {
  const [liveHome, opts] = splitArgs(liveHomeArg, optsArg);
  const { record } = ensureSpaceRecord(store, space, liveHome, opts);
  if (!record) return;
  const [favKey, sub] = decodeOpenFolderKey(favFolderKey);
  const target = encodeOpenFolderKey(favKey, sub);
  if (record.openFolders.includes(target)) {
    record.openFolders = record.openFolders.filter((open) => {
      const [k, s] = decodeOpenFolderKey(open);
      if (k !== favKey) return true;
      if (sub === "") return false;
      return s !== sub && !s.startsWith(sub + "/");
    });
  } else {
    record.openFolders.push(target);
  }
}
