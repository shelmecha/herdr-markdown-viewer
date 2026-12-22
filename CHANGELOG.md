# Changelog

## 0.6.0 — 2026-12-22

### Added
- **Back button (`mods/file-viewer`):** After you follow a link from one file to another in the viewer, an arrow left of the file name returns to the previous file. For a link in the body of a Markdown file, it also scrolls back to that part of the file. Links in footnotes and in very large files return to the file without the position. The mouse back button does the same over the viewer, and `file-viewer.back` works from a key binding. Each Space keeps its own trail (up to 50 files) across restarts. Opening a different file from Files or a terminal starts a new trail. Unsaved edits still ask before the file changes.

## 0.5.0 — 2026-12-11

### Added
- **Images (`mods/file-viewer`, `formats.js`):** `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.bmp`, `.tif`, `.tiff`, and `.ico` open as a picture that fits the viewer, under a `PNG · 1,920 × 1,080 · 2.3 MB` line. `.ico` files show their largest icon (converted to PNG). `.avif` files show their format and size only, because Herdr cannot draw them. `.svg` files open as a picture with an editable Source mode.
- **PDF:** Pages are drawn by Poppler (`pdfinfo` and `pdftoppm` on `PATH`) with a `Page 3 of 12` line, previous / next buttons, and `←` / `→`. Without Poppler, the viewer says what to install. Password-protected PDFs show a message.
- **Excel, Word, PowerPoint:** `.xlsx` and `.xlsm` open as a table per sheet with sheet tabs (first 5,000 rows and 200 columns). Dates show as dates, and a formula without a saved result shows as its formula. `.docx` opens as formatted text with headings, lists, and tables. `.pptx` opens as the text of each slide with its speaker notes. All three are read-only previews.
- **Parquet (`parquet.js`):** `.parquet` files open as a table of 500 rows per page with previous / next buttons. A built-in reader handles plain, Snappy, gzip, and Zstandard data, dictionary and delta encodings, nested lists and structs (shown as JSON), and dates and timestamps.
- **Archives and gzip:** `.zip`, `.jar`, `.whl`, `.tar`, `.tgz`, and `.tar.gz` open as a list of entries with sizes and dates. A gzip text file (`.jsonl.gz`, `.csv.gz`, `.log.gz`, and similar) opens as the file inside it, read-only, with the record list or table when the inner type has one.
- **More text types:** `.tab` and `.psv` open as tables; `.har`, `.jsonld`, `.topojson`, `.webmanifest`, and `.map` as JSON; `.qmd` and `.rmd` as Markdown.
- **`file-viewer.next-page` / `file-viewer.prev-page` commands:** Turn a PDF page or a Parquet page from a key binding.
- **Terminal `Ctrl+Click`:** The new file types open in the viewer from terminal paths and OSC 8 links.

### Notes
- Binary previews work for files on this computer only; a file in a remote SSH Space shows a message. Size limits: 64 MB for images, Office files, and gzip text; 256 MB for Parquet and archives. Drawn pictures and PDF pages are kept under `data/file-viewer/preview` (the newest 48).

## 0.4.0 — 2026-12-11

### Added
- **JSON Lines record view (`mods/file-viewer`, `data.js`):** `.jsonl` and `.ndjson` files open in Preview as a virtualized record list (line number, `type` / `role` / `level` chip, time, one-line summary) above the formatted JSON of the selected record. A filter box narrows the list as you type, invalid lines show in red with a count in the header, `Copy record` copies the raw line, and `↑` / `↓` / `PageUp` / `PageDown` / `Home` / `End` move the selection. The selected line stays selected when the file grows on disk.
- **Tables, notebooks, and JSON (`mods/file-viewer`):** `.csv` and `.tsv` open as a table with a pinned header, row and column grid lines, row numbers, right-aligned numeric columns, quoted-field support (a quoted row can cross a page boundary), and comma / semicolon / tab / pipe detection (first 5,000 rows of a page). `.ipynb` notebooks render their Markdown, code, and text outputs through the Markdown preview. Minified `.json` gets a formatted Preview; JSON that is already formatted opens in Source as before. `.mdc` rule files are treated as Markdown.
- **Paged reading above 1 MiB (`mods/file-viewer`):** A text file larger than `readTextFile()`'s 1 MiB limit now opens read-only in pages of 1,000 lines (`hc file read`) with a `Lines 1–1,000 of N` strip and previous / next / reload buttons, instead of `Cannot preview this file`. Paged content is never cached or saved. A file with a single line over 8 MB shows `File is too large to preview`.
- **Terminal `Ctrl+Click` for data files (`link.js`, `markdown.js`, `mod.json`):** `.mdc`, `.jsonl`, `.ndjson`, `.ipynb`, `.csv`, and `.tsv` paths and OSC 8 links now open in the viewer. `.json`, `.yaml`, and code files stay on the default editor.
- **Byte order mark (`data.js`):** A leading byte order mark no longer makes line 1 of a `.jsonl` file invalid or blocks the `.json`, `.csv`, and `.ipynb` previews.
- **Source mode for every data file:** The mode capsule switches a data preview to the raw text editor; files under 1 MiB stay editable there.

### Fixed
- **Themes whose colors carry alpha (`mermaid.js`, `main.js`):** The built-in themes define `border`, `hover`, `input`, and `selected` as `#rrggbbaa`. The Visual-mode block hover added two more hex digits to `hover`, which is not a valid color and stopped the view from rendering. A `fade()` helper now scales the alpha of any `#rgb`, `#rrggbb`, or `#rrggbbaa` color; the table grid uses `border` as it is.

## 0.3.1 — 2026-12-10

### Fixed
- **QuickJS `interrupted` render timeout (`mods/file-viewer`):** Added fast paths for comment, footnote, link-definition, and extended-markdown scans, O(N) pre-indexed `$$` matching in `parseMarkdownBlocks`, memoized per-block `markdownPresentation` and `extractOutlineTree` caches, lazy Source-mode block parsing, async loading for >16 KB cached files, and off-render async Mermaid compilation.
- **External disk-modification & cache reliability (`mods/file-viewer`, `mods/files-editor`):** Accumulated watch events in a `Set` instead of overwriting, kept `watchOpenFileDir` alive across transient errors/reclaims, added window-refocus disk checks, evicted child cache keys on directory watch events in `Files`, stripped Windows `\\?\` / `\\?\UNC\` prefixes and trailing slashes in `normSlash`/`normKey`, auto-reloaded clean Visual blocks on commit, and added a non-clipping conflict banner with **Overwrite / Recreate**, **Reload**, and **Dismiss**.
- **Saving & `Ctrl+S` fixes (`mods/file-viewer`):** Attached a `focusHandle` (`track_focus`) to `#file-viewer` so `Ctrl+S`/`Cmd+S` works in Preview and Visual modes outside active editors, normalized pasted `\r\n` in `restoreEol` to prevent `\r\r\n`, separated disk conflicts from real I/O errors, queued `afterSave` during in-flight saves, and preserved Edit mode when re-clicking a cleanly saved file.

## 0.3.0 — 2026-12-09

### Added
- **Right-click path copy in `Files` (`mods/files-editor`):** Right-click any file, folder, Space-pinned Favorite (including expanded sub-rows), or folder breadcrumb under `Files` to copy its normalized path to the clipboard with a 1.4-second inline/header `Copied path` confirmation and zero vertical layout shift.
- **Platform-aware path style & UNC favorite identity (`mods/files-editor/favorites.js`):** Added `resolvePathWindows`, `formatCopyPath`, and `itemTargetOpts` so Windows drive and UNC paths normalize to forward slashes while POSIX, WSL, and remote SSH paths preserve literal backslashes and root slashes, and tagged UNC favorites (`unc: true`) pin, unpin, prefetch, and deduplicate consistently across reloads.

### Fixed
- **Mermaid, link-definition, and `file-viewer.open:` fixes (`mods/file-viewer`):** Avoided double-flipping bidirectional `*-start` arrow markers (`normalizeMarkersForUsvg`), protected literal `<text>` diagram labels, de-indented 1–3 space CommonMark Mermaid fences, enforced strict CommonMark §4.7 link-reference definitions (`withLinkDefs`), versioned and self-healed on-disk Mermaid SVG cache entries + added a QuickJS `atob` shim, content-keyed Mermaid card zoom/source toggles with bounded sets, and parsed `#heading` / `:line:col` / `~` / `$HOME` / UNC arguments in `file-viewer.open:<arg>` while preserving literal `#` and `?` filenames.
- **Optical geometry & unified `24x24` icon grid (`mods/file-viewer`):** Replaced `16x16` `close.svg` with canonical `24x24` Lucide `x` (enforced across all 56 SVGs), aligned the `Outline` header (`32px`, `1px` hairline, `12px` top scroll breathing room), and used concentric `rounded(5)` chips in `Properties` cards.

## 0.2.4 — 2026-12-05

### Fixed
- Fixed gap separating the file name from the dim `Copied path` note in the viewer header.

## 0.2.3 — 2026-12-05

### Fixed
- Added spacing between the dim `Copied path` note, file name, and folder path.

## 0.2.2 — 2026-12-05

### Changed
- Keep the file name visible while showing a dim `Copied path` note beside it for ~1.5 seconds.

## 0.2.1 — 2026-12-05

### Changed
- Left-click the file name in the viewer header to copy the full file path instead of revealing it in the `Files` pane.

## 0.2.0 — 2026-12-05

### Added
- Click the folder path beside the file name in the viewer header to copy the file's full path to the clipboard.

## 0.1.0 — 2026-12-05

### Added
- Initial release of `file-viewer` and `files-editor` for Herdr Desktop (`Preview`, `Visual`, and `Source` modes, persistent `Files` tree with Space-pinned Favorites, Mermaid diagram rendering, heading outline, breadcrumbs, and terminal Markdown link handler).
