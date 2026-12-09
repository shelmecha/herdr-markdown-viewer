# Changelog

## 0.2.0 — 2026-12-09

### Added
- **Right-click path copy in `Files` (`mods/files-editor`):** Right-click any file, folder, Space-pinned Favorite (including expanded sub-rows), or folder breadcrumb under `Files` to copy its normalized path to the clipboard with a 1.4-second inline/header `Copied path` confirmation and zero vertical layout shift.
- **Platform-aware path style & UNC favorite identity (`mods/files-editor/favorites.js`):** Added `resolvePathWindows`, `formatCopyPath`, and `itemTargetOpts` so Windows drive and UNC paths normalize to forward slashes while POSIX, WSL, and remote SSH paths preserve literal backslashes and root slashes, and tagged UNC favorites (`unc: true`) pin, unpin, prefetch, and deduplicate consistently across reloads.

## 0.1.0 — 2026-12-05

### Added
- Initial release of `file-viewer` and `files-editor` for Herdr Desktop (`Preview`, `Visual`, and `Source` modes, persistent `Files` tree with Space-pinned Favorites, Mermaid diagram rendering, heading outline, breadcrumbs, and terminal Markdown link handler).
