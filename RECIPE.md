# Herdr Side-by-Side Markdown Viewer

A sheet layout and two-mod pair (`files-editor` + `file-viewer`) that keeps the **Files** tree permanently visible on the right while opening Markdown and code files in a resizable **Viewer** column beside it, with **Preview**, **Obsidian-style Visual Live Preview**, and **Source** modes.

![Markdown Viewer for Herdr: read, edit, and diagram your docs beside your terminals](assets/banner.svg)

## What you see

- **Left sidebar (`#sidebar`, 268px):** Herdr's shipped `sheet-side` spaces and agents lists.
- **Workspace sheet (`#sheet`, 11px rounded corners, 1px `border` dividers with `accent` hover/drag):**
  1. **Terminals (`#main`):** Active tab's terminal panes with 32px `sheet-pane` headers.
  2. **Viewer (`#viewer`, 500px default, 280–1200px resizable, hidden until a file is opened):**
     - **32px header:** Back arrow (after you follow a link between files), file icon, `6px` accent dirty dot when modified, filename + dim directory hint, a concentric 3-icon capsule (`eye` **Preview** · `square-pen` **Visual Edit** · `code-xml` **Source Edit**), `save` (`check` flash on save), and `close` (`×`).
     - **14-icon Lucide formatting bar (in Visual & Source edit modes):** `bold`, `italic`, `underline`, `strikethrough` | `heading-1`, `heading-2`, `heading-3` | `list`, `list-ordered`, `list-checks`, `quote` | `code`, `link`, `minus`.
     - **Document body:** Scrollable rendered Markdown (`Preview`), rendered clickable blocks with inline single-block editing and 1-click task checkboxes (`Visual`), or full syntax-highlighted source (`Source` / non-Markdown code files with `wrap-text` toggle). Data files get their own `Preview`: a filterable record list over the selected record's JSON (`.jsonl`, `.ndjson`), a pinned-header table (`.csv`, `.tsv`, `.tab`, `.psv`, Excel sheets with tabs, Parquet pages, archive listings), rendered cells (`.ipynb`) or text (`.docx`, `.pptx`), formatted JSON (minified `.json`), a fitted picture (images, `.svg`, Poppler-drawn PDF pages), or the file inside a `.gz`.
- **Mermaid diagrams:** Fenced `mermaid` blocks render natively in both `Preview` and `Visual` modes as concentric-radius, theme-derived SVG cards (cached under `data/file-viewer/mermaid`) with a source toggle, `1:1`/`Fit` zoom, zero layout shift, and a quiet fallback to source on incomplete syntax.
  3. **Files / Changes (`#panel`, 300px default, 210–700px resizable):** The Files header shows the current folder beside the title and favorite controls on the right. Below it, collapsible Space Favorites sit above the scrollable tree (`files-editor`), which shows git status badges (`M`, `A`, `D`, `U`) and highlights the active file.

## How it behaves

- **Instant file switching & terminal `Ctrl+Click`:** Hovering a file in `files-editor` for `40ms` prefetches it into a 28-entry in-memory LRU cache (`globalThis[Symbol.for("herdr.fileViewer.bus.v2")]`). Clicking in `Files` or `Ctrl+Click` / `Cmd+Click`ing a `.md`, `.markdown`, `.mdx`, `.mdc`, `.jsonl`, `.ndjson`, `.ipynb`, `.csv`, or `.tsv` terminal path or OSC 8 `file://` link (`mods/file-viewer/link.js`) opens it directly in `#viewer` on the right without launching an external app, calling `layout.show { id: "viewer" }` when `#viewer` was hidden.
- **Live disk reload:** The local Files tree watcher invalidates cached entries and notifies `file-viewer` when a file under the current tree root changes on disk. Reload pauses while local edits are unsaved.
- **Per-space memory:** Switching spaces hides `#viewer` if the target space has no open file and restores it when returning.
- **Space-Pinned Favorites:** Hover any tree row to star or unstar it. The `+` menu pins the current folder and can pick external files and folders locally. Click a favorite folder to expand it inline. Its **Open as Files root** button makes the main tree follow that folder across tab and terminal folder changes in the Space. The header reset button returns the tree to the terminal folder.
- **Favorite persistence:** The `favorites.v1` store keeps pins, section collapse, and inline folder expansion per Space. Recreating a Space in the same folder on the same machine restores its pins. A Space whose folder is the OS home folder has no shared folder key, so its pins do not come back in a recreated Space.
- **Zero header layout shift (`Δx = 0px`):** Switching between `Preview`, `Visual`, and `Source` keeps all header icons fixed in place.

## Built from

- **Layout (`layouts/markdown-viewer.json`):** Cloned from `main`, adding `#viewer` (`type: "column"` wrapping `file-viewer` with `props: { bare: true }`) between `#main` and `#panel` (including matching `pane_gaps` `4`/`8`/`12` corner patches) and pointing `#files` at `files-editor`.
- **Mods:**
  - `mods/files-editor` (`main.js`, `favorites.js`, `mod.json`, 11 SVGs): uses Herdr's terminal location, folder listing, native pickers, and `localStorage`. The standalone `favorites.js` module handles path normalization and per-Space state.
  - `mods/file-viewer` (`main.js`, `link.js`, `markdown.js`, `data.js`, `formats.js`, `parquet.js`, `mermaid.js`, `mod.json`, 47 Lucide SVGs): uses `TextView.markdown`, `EditorState`, `Editor`, `v_virtual_list`, `readTextFile()`, `writeTextFile()`, `hc()` (`hc file read` pages for files above 1 MiB), `localStorage`, `shared()` / `setShared()`, `nextCommand()`, `run()`, `checking()`, and `handleLink()`.

## Watch out

- **`#viewer` must be a `column` (not a `block`):** Herdr's `pane_gaps` option patches `corners` on `#viewer`, and GPUI container `corners` require a `row`, `column`, or `stack`.
- **No outer borders/radii in `bare` mode:** Keep `file-viewer` and `files-editor` outer containers square and borderless when `props().bare === true` (using `1px` `bg(t.border)` child `div`s for interior dividers) so `#sheet`'s 11px rounded corners stay active.
- **`EditorState.new` lifecycle:** Never construct `EditorState.new` inside `render()`; build `sourceEditor` lazily in `cx.spawn` or click handlers and `blockEditor` inside block click handlers with explicit pixel height `.h(...)` inside scroll containers.
- **Preserve CRLF vs LF:** Normalize to `\n` in memory while editing, then restore the file's original `\r\n` or `\n` on `writeTextFile` so Windows repositories don't get whole-file line-ending diffs.

## Done when

- `npm test` passes the Markdown and Space Favorites tests.
- `herdr-app check` exits `0` with zero warnings on both `mods/file-viewer` and `mods/files-editor`.
- Clicking `.md` and code files in `Files` opens `#viewer` beside the intact `Files` tree with `"errors": []` in `herdr-app status`.
