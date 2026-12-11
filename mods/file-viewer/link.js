// Terminal Ctrl/Cmd-click handler: opens Markdown links in the side-by-side #viewer panel.
import { spaces, panes, home, layout, readTextFile, run, shared, setShared, window, settings } from "herdr";
import { normKey, resolveTerminalMarkdownLink } from "./markdown.js";

const BUS_SYM = Symbol.for("herdr.fileViewer.bus.v2");

// Scoped per Space so a click in Space B never cancels an in-flight read in Space A.
const latestClickTokenBySpace = Object.create(null);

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
  bus.latestLinkSeqBySpace ??= {};
  bus.loadedBySpace ??= {};
  return bus;
}

function readSharedSpaceMaxSeq(spaceId) {
  let max = 0;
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
  return max;
}

// Strictly increasing across link.js, Files, viewer, isolated VMs, and backward clock jumps.
function nextBusSeq(bus) {
  const now = Date.now();
  bus.lastSeq = now > bus.lastSeq ? now : bus.lastSeq + 1;
  return bus.lastSeq;
}

function cacheDrop(bus, k) {
  bus.cache.delete(k);
  bus.freshAt?.delete(k);
  bus.cacheEpoch?.delete(k);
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

export async function handleLink(click) {
  const viewerNode = findNode(layout(), "viewer");
  if (!viewerNode) return "pass";

  const target = resolveTerminalMarkdownLink({
    link: click?.link,
    source: click?.source,
    spaces: spaces(),
    panes: panes(),
    homeDir: home(),
    platform: window()?.platform,
    wsl: Boolean(settings()?.wsl),
  });
  if (!target) return "pass";

  const sid = target.spaceId;
  const bus = getBus();
  const hadLiveViewer = typeof bus.wakeViewer === "function";
  const token = (latestClickTokenBySpace[sid] = (latestClickTokenBySpace[sid] ?? 0) + 1);
  const spaceNav = (bus.navTokenBySpace[sid] = (bus.navTokenBySpace[sid] ?? 0) + 1);
  ++bus.navToken;

  const prevBusSpaceSeq = Number(bus.bySpace[sid]?.seq) || 0;
  const clickSeq = Math.max(nextBusSeq(bus), prevBusSpaceSeq + 1, readSharedSpaceMaxSeq(sid) + 1);
  bus.lastSeq = Math.max(bus.lastSeq, clickSeq);
  bus.latestLinkSeqBySpace[sid] = clickSeq;
  try {
    const prevIntents = shared("fileViewer.linkIntentBySpace");
    const nextIntents = prevIntents && typeof prevIntents === "object" && !Array.isArray(prevIntents)
      ? { ...prevIntents }
      : {};
    if (clickSeq > (Number(nextIntents[sid]) || 0)) {
      nextIntents[sid] = clickSeq;
      setShared("fileViewer.linkIntentBySpace", nextIntents);
    }
  } catch {}

  const isSuperseded = () =>
    token !== latestClickTokenBySpace[sid]
    || spaceNav !== bus.navTokenBySpace[sid]
    || clickSeq < (bus.latestLinkSeqBySpace[sid] ?? 0)
    || (!hadLiveViewer && typeof bus.wakeViewer !== "function" && clickSeq < readSharedSpaceMaxSeq(sid));

  const genAtStart = bus.watchGen;
  const epochAtStart = bus.watchEpoch;
  const isWinPath = !target.on && (/^(?:[a-zA-Z]:[\\/]|\\\\|\/\/[^/])/.test(target.absPath) || (window()?.platform === "windows" && !settings()?.wsl));
  const ck = `${target.on ?? ""}|${normKey(target.absPath, { windows: isWinPath, caseInsensitive: isWinPath })}`;
  try {
    const text = await readTextFile(target.absPath, { on: target.on });
    if (text === null) cacheDrop(bus, ck);
    if (text === null && !click?.link?.path) return "pass";
    if (isSuperseded()) return "handled";
    if (typeof text === "string" && !target.on && bus.watchGen === genAtStart && bus.watchEpoch === epochAtStart) {
      cachePut(bus, ck, text, epochAtStart, true);
    }
  } catch (err) {
    if (isSuperseded()) return "handled";
    const msg = String(err ?? "");
    if (/not a regular file|is a directory|EISDIR/i.test(msg)) return "pass";
    if (!click?.link?.path && !/too large|exceeds|1 MiB/i.test(msg)) return "pass";
  }
  if (isSuperseded()) return "handled";

  // Re-check layout after I/O: if the user switched to a layout without #viewer, pass to native opener
  // without mutating viewer state.
  const node = findNode(layout(), "viewer");
  if (!node) return "pass";

  const linkId = `${clickSeq}-${Math.random().toString(36).slice(2, 10)}`;
  const entry = {
    root: target.root,
    path: target.path,
    on: target.on,
    seq: clickSeq,
    linkId,
    ...(target.anchor ? { anchor: target.anchor } : {}),
  };
  const curSpaceSeq = Number(bus.bySpace[sid]?.seq) || 0;
  if (clickSeq < curSpaceSeq) return "handled";
  bus.bySpace[sid] = entry;

  if (typeof bus.wakeViewer !== "function") {
    const prevMap = shared("fileViewer.openLinks");
    const nextMap = prevMap && typeof prevMap === "object" && !Array.isArray(prevMap) ? { ...prevMap } : {};
    if (clickSeq > (Number(nextMap[sid]?.seq) || 0)) {
      nextMap[sid] = entry;
      setShared("fileViewer.openLinks", nextMap);
    }
  }

  const stillActive = spaces().find((s) => s.active)?.id === sid;
  if (stillActive) {
    if (node.hidden) run("layout.show", { id: "viewer" });
    bus.viewerShown = true;
  }

  bus.wakeViewer?.();
  bus.wakeFiles?.();
  return "handled";
}
