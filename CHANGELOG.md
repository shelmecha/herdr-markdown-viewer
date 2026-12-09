# Changelog

## 0.2.0 — 2026-12-09

### Added
- **Right-click path copy in `Files` (`mods/files-editor`):** Right-click any file, folder, Space-pinned Favorite (including expanded sub-rows), or folder breadcrumb under `Files` to copy its normalized path to the clipboard with a 1.4-second inline/header `Copied path` confirmation and zero vertical layout shift.
- **Platform-aware path style & UNC favorite identity (`mods/files-editor/favorites.js`):** Added `resolvePathWindows`, `formatCopyPath`, and `itemTargetOpts` so Windows drive and UNC paths normalize to forward slashes while POSIX, WSL, and remote SSH paths preserve literal backslashes and root slashes, and tagged UNC favorites (`unc: true`) pin, unpin, prefetch, and deduplicate consistently across reloads.

### Fixed
- **Mermaid, link-definition, and `file-viewer.open:` fixes (`mods/file-viewer`):** Avoided double-flipping bidirectional `*-start` arrow markers (`normalizeMarkersForUsvg`), protected literal `<text>` diagram labels, de-indented 1–3 space CommonMark Mermaid fences, enforced strict CommonMark §4.7 link-reference definitions (`withLinkDefs`), versioned and self-healed on-disk Mermaid SVG cache entries + added a QuickJS `atob` shim, content-keyed Mermaid card zoom/source toggles with bounded sets, and parsed `#heading` / `:line:col` / `~` / `$HOME` / UNC arguments in `file-viewer.open:<arg>`.
- **Optical geometry & unified `24x24` icon grid (`mods/file-viewer`):** Replaced `16x16` `close.svg` with canonical `24x24` Lucide `x` (enforced across all 56 SVGs), aligned the `Outline` header (`32px`, `1px` hairline, `12px` top scroll breathing room), and used concentric `rounded(5)` chips in `Properties` cards.

## 0.1.0 — 2026-12-05

### Added
- Initial release of `file-viewer` and `files-editor` for Herdr Desktop (`Preview`, `Visual`, and `Source` modes, persistent `Files` tree with Space-pinned Favorites, Mermaid diagram rendering, heading outline, breadcrumbs, and terminal Markdown link handler).
