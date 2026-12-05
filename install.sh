#!/bin/sh
set -eu

# The same order as Herdr: HERDR_APP_HOME, then XDG_CONFIG_HOME/herdr-app, then ~/.config/herdr-app. An empty value counts as not set.
HERDR_HOME="${HERDR_APP_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app}"
REPO_ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
MODS_SRC="$REPO_ROOT/mods"
MODS_DEST="$HERDR_HOME/mods"

mkdir -p "$MODS_DEST"
RESOLVED_SRC="$(CDPATH= cd -- "$MODS_SRC" && pwd)"
RESOLVED_DST="$(CDPATH= cd -- "$MODS_DEST" && pwd)"
if [ "$RESOLVED_SRC" = "$RESOLVED_DST" ]; then
  echo "Refusing to install: source mods folder and destination '$MODS_DEST' are the same directory." >&2
  exit 1
fi

LOCK_DIR="$MODS_DEST/.install-md-viewer.lock"
ACQUIRED_LOCK=0
attempt=0
missing_pid=0
while [ "$attempt" -lt 40 ]; do
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s' "$$" > "$LOCK_DIR/pid"
    ACQUIRED_LOCK=1
    break
  fi
  if [ -f "$LOCK_DIR/pid" ]; then
    missing_pid=0
    owner_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -n "$owner_pid" ] && ! kill -0 "$owner_pid" 2>/dev/null && ! ps -p "$owner_pid" >/dev/null 2>&1; then
      if mv "$LOCK_DIR" "$MODS_DEST/.stale-lock-$$" 2>/dev/null; then
        rm -rf "$MODS_DEST/.stale-lock-$$" 2>/dev/null || true
      fi
    fi
  else
    missing_pid=$((missing_pid + 1))
    if [ "$missing_pid" -ge 2 ]; then
      if mv "$LOCK_DIR" "$MODS_DEST/.stale-lock-$$" 2>/dev/null; then
        rm -rf "$MODS_DEST/.stale-lock-$$" 2>/dev/null || true
      fi
      missing_pid=0
    fi
  fi
  attempt=$((attempt + 1))
  sleep 1
done

if [ "$ACQUIRED_LOCK" -ne 1 ]; then
  echo "Another herdr-markdown-viewer install is already running (lock: $LOCK_DIR)." >&2
  exit 1
fi

HAVE_HERDR=0
if command -v herdr-app >/dev/null 2>&1; then
  HAVE_HERDR=1
fi

MOVED_FV=0
MOVED_FE=0
COMMITTED=0

rollback() {
  for mod in file-viewer files-editor; do
    rm -rf "$MODS_DEST/.staging-$mod-$$" 2>/dev/null || true
  done
  if [ "$MOVED_FV" -eq 1 ]; then rm -rf "$MODS_DEST/file-viewer" 2>/dev/null || true; fi
  if [ "$MOVED_FE" -eq 1 ]; then rm -rf "$MODS_DEST/files-editor" 2>/dev/null || true; fi
  for mod in file-viewer files-editor; do
    if [ -d "$MODS_DEST/.backup-$mod-$$" ] && [ ! -e "$MODS_DEST/$mod" ]; then
      mv "$MODS_DEST/.backup-$mod-$$" "$MODS_DEST/$mod" 2>/dev/null || true
    fi
  done
}

cleanup() {
  if [ "$COMMITTED" -ne 1 ]; then
    rollback
  fi
  if [ "$ACQUIRED_LOCK" -eq 1 ]; then
    rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

for mod in file-viewer files-editor; do
  stage="$MODS_DEST/.staging-$mod-$$"
  backup="$MODS_DEST/.backup-$mod-$$"
  rm -rf "$stage" "$backup"
  cp -R "$MODS_SRC/$mod" "$stage"
  if [ "$HAVE_HERDR" -eq 1 ]; then
    herdr-app check "$stage"
  fi
  rm -f "$stage/gpui-kit.d.ts"
done

if [ -e "$MODS_DEST/file-viewer" ]; then
  mv "$MODS_DEST/file-viewer" "$MODS_DEST/.backup-file-viewer-$$"
fi
mv "$MODS_DEST/.staging-file-viewer-$$" "$MODS_DEST/file-viewer"
MOVED_FV=1

if [ -e "$MODS_DEST/files-editor" ]; then
  mv "$MODS_DEST/files-editor" "$MODS_DEST/.backup-files-editor-$$"
fi
mv "$MODS_DEST/.staging-files-editor-$$" "$MODS_DEST/files-editor"
MOVED_FE=1

for mod in file-viewer files-editor; do
  if [ "$HAVE_HERDR" -eq 1 ]; then
    herdr-app check "$MODS_DEST/$mod"
  fi
  echo "Installed $mod -> $MODS_DEST/$mod"
done

COMMITTED=1
for mod in file-viewer files-editor; do
  rm -rf "$MODS_DEST/.backup-$mod-$$" 2>/dev/null || true
done

if [ "${1:-}" = "--with-layout" ]; then
  mkdir -p "$HERDR_HOME/layouts"
  LAYOUT_DST="$HERDR_HOME/layouts/markdown-viewer.json"
  if [ ! -e "$LAYOUT_DST" ]; then
    cp "$REPO_ROOT/layouts/markdown-viewer.json" "$LAYOUT_DST"
    echo "Installed layout -> $LAYOUT_DST"
  elif command -v node >/dev/null 2>&1; then
    TMP_LAYOUT="$LAYOUT_DST.tmp-$$"
    node -e '
      const fs = require("fs"), p = process.argv[1], tmp = process.argv[2];
      const obj = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
      const cur = Array.isArray(obj.link_handlers) ? obj.link_handlers : [];
      if (!cur.includes("file-viewer")) {
        obj.link_handlers = ["file-viewer", ...cur];
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
        fs.renameSync(tmp, p);
        console.log("Added file-viewer link_handler -> " + p);
      } else {
        console.log("Skipped layout (already exists with file-viewer link_handler at " + p + ")");
      }
    ' "$LAYOUT_DST" "$TMP_LAYOUT" || { rm -f "$TMP_LAYOUT" 2>/dev/null || true; echo "Skipped layout (already exists at $LAYOUT_DST)"; }
  else
    echo "Skipped layout (already exists at $LAYOUT_DST). Node.js was not found, so the layout was not checked."
    echo "For links from the terminal to open in the viewer, \"link_handlers\" in that file must list \"file-viewer\". Add it, or run this installer again with Node.js on PATH."
  fi
fi

if [ "$HAVE_HERDR" -eq 1 ]; then
  echo "Verified file-viewer and files-editor with 'herdr-app check' (0 errors)."
fi
