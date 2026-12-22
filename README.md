<p align="center">
  <img src="assets/banner.svg" alt="Markdown Viewer for Herdr: read, edit, and diagram your docs beside your terminals" width="100%">
</p>

<p align="center">
  <b>Read, edit, and diagram your docs right beside your terminals.</b><br>
  made by <a href="https://github.com/shelmecha">shelmecha</a> for <a href="https://herdr.dev">Herdr Desktop</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-b49cf2?style=for-the-badge&labelColor=252233"></a>
  <a href="https://herdr.dev"><img alt="Herdr Desktop 0.1.18+" src="https://img.shields.io/badge/Herdr-0.1.18%2B-e594bf?style=for-the-badge&labelColor=252233"></a>
  <a href="#highlights"><img alt="Mermaid diagrams built in" src="https://img.shields.io/badge/Mermaid-built%20in-6fdcaa?style=for-the-badge&labelColor=252233"></a>
  <img alt="Windows · macOS · Linux" src="https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-c3b9de?style=for-the-badge&labelColor=252233">
</p>

<p align="center">
  <sub><b>WORKS WITH</b></sub><br>
  <a href="https://herdr.dev"><img alt="Herdr Desktop" src="https://img.shields.io/badge/Herdr%20Desktop-3a3454?style=flat-square"></a>
  <a href="#three-modes"><img alt="Markdown" src="https://img.shields.io/badge/Markdown-3a3454?style=flat-square"></a>
  <a href="#highlights"><img alt="MDX" src="https://img.shields.io/badge/MDX-3a3454?style=flat-square"></a>
  <a href="#highlights"><img alt="Mermaid" src="https://img.shields.io/badge/Mermaid-3a3454?style=flat-square"></a>
  <a href="#highlights"><img alt="Code files" src="https://img.shields.io/badge/Code%20files-3a3454?style=flat-square"></a>
  <a href="#highlights"><img alt="SSH spaces" src="https://img.shields.io/badge/SSH%20spaces-3a3454?style=flat-square"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#three-modes">Three modes</a> ·
  <a href="#highlights">Highlights</a> ·
  <a href="RECIPE.md">Layout recipe</a>
</p>

A side-by-side Markdown, data, and code viewer for [Herdr Desktop](https://herdr.dev) (`0.1.18+`). Your **Files** tree stays open on the right, and Markdown, data, images, PDF, Office, Parquet, archive, and code files open in a resizable column beside it.

```text
[ Terminals | Viewer | Files ]
```

## Install

**Windows (PowerShell)**

```powershell
git clone https://github.com/shelmecha/herdr-markdown-viewer.git
cd herdr-markdown-viewer
./install.ps1 -WithLayout
```

If Windows says that running scripts is disabled, use `powershell -ExecutionPolicy Bypass -File .\install.ps1 -WithLayout`.

**macOS / Linux**

```sh
git clone https://github.com/shelmecha/herdr-markdown-viewer.git
cd herdr-markdown-viewer
sh ./install.sh --with-layout
```

Then switch to `"Herdr (Markdown Viewer)"` in **Settings → Look** (or press `Ctrl+Shift+L`). To use your own layout, add `#viewer` (`mod: "file-viewer"`) and `files-editor` to it.

To update, pull the repo and run the installer again. It replaces the installed `file-viewer` and `files-editor` folders, so keep your own changes in a copy of the repo and not in the installed folders.

The installer uses the same home folder as Herdr: `HERDR_APP_HOME` when it is set, then `XDG_CONFIG_HOME/herdr-app`, then `~/.config/herdr-app`.

## Three modes

One capsule of three icons in the viewer header switches the mode. The icons never move when you switch (`Δx = 0px`).

| Mode | Icon | What you get |
|---|---|---|
| **Preview** | `eye` | Read-only rendered Markdown with clickable external and relative repository links. It reloads live when an agent edits the file on disk. |
| **Visual** | `square-pen` | Obsidian-style live preview. Toggle `- [ ]` / `- [x]` task checkboxes in one click, or click any heading, paragraph, list, quote, table, or code block to edit only that block (`+`, `trash`, `check` / `Esc`) while the rest of the page stays rendered. The edit is lossless, block by block. |
| **Source** | `code-xml` | The full raw Markdown with syntax highlighting, line numbers, folding, soft wrap, and the 14-icon Lucide formatting bar. |

## Highlights

| Feature | What it does |
|---|---|
| **Persistent file tree** | Click a file and it opens beside the tree instead of replacing your folder list. Hovered files prefetch into an in-memory cache, so the click responds at once. Right-click any file, folder, or breadcrumb to copy its path. |
| **Back** | Follow a link from one file to another, then use the arrow left of the file name (or the mouse back button) to return to the file you left. For links in the body of a Markdown file, it also scrolls back to where you were (very large files reopen at the start). Each Space keeps its own trail. Bind a key to `file-viewer.back` to use it from the keyboard. |
| **`Ctrl+Click` from the terminal** | `Ctrl+Click` (`Cmd+Click` on macOS) a Markdown, `.jsonl`, `.ipynb`, table, image, PDF, Office, Parquet, archive, or gzip text path or OSC 8 `file://` link in a terminal to open it in the viewer. `.json`, `.yaml`, and code files stay on your default editor. |
| **JSON Lines logs** | `.jsonl` and `.ndjson` files (agent transcripts, event logs) open as a filterable record list with a type chip, time, and summary per line, and the formatted JSON of the selected record below. Invalid lines are marked, and `Copy record` copies the raw line. |
| **Tables, notebooks, JSON** | `.csv` and `.tsv` open as a table with a pinned header and grid lines. `.ipynb` notebooks render their Markdown, code, and outputs. Minified `.json` gets a formatted Preview. `.mdc` rule files render as Markdown. Every data file keeps a Source mode. |
| **Images and PDF** | PNG, JPEG, GIF, WebP, BMP, TIFF, ICO, and SVG open as a picture that fits the viewer, with its format, pixel size, and file size. PDF pages are drawn by Poppler, one page at a time. |
| **Office, Parquet, archives** | Excel sheets open as tables with sheet tabs, Word files as formatted text, PowerPoint decks as slide text with notes. Parquet files open as a paged table. Zip and tar files list their entries, and gzip text files (`.jsonl.gz`, `.csv.gz`) open as the file inside. |
| **Large files** | A text file above 1 MiB opens read-only in pages of 1,000 lines, with previous / next / reload buttons. |
| **Space-pinned favorites** | Hover a file or folder and click its star to pin it above the tree. Favorites stay with the Space and come back when you recreate the Space in the same folder (not for a Space whose folder is your home folder). |
| **Mermaid diagrams** | Fenced `mermaid` blocks render as theme-matched vector cards in Preview and Visual, with `1:1` / `Fit` zoom and a `</>` source toggle. |
| **Outline sidebar** | A collapsible, searchable heading outline. Click a heading to jump to it, and drag the divider to resize the pane. |
| **Extended Markdown** | Callouts, footnotes, wikilinks, and frontmatter render in the viewer. |
| **Breadcrumbs and reveal** | The Files header shows the full path as clickable breadcrumbs. Click the file name in the viewer header to reveal that file in the tree. |
| **Line-ending safe saves** | `Ctrl+S` / `Cmd+S` keeps the original `CRLF` or `LF` endings. The viewer warns you before you close or switch away from unsaved edits. |

<details>
<summary><b>More detail</b></summary>

<br>

- **Terminal links (`mods/file-viewer/link.js`):** Paths can carry `:line` and `#L10-L20` suffixes, start with `~/`, or come from remote SSH spaces.
- **Favorites (`mods/files-editor/favorites.js`):** Use `+` to pin the current folder or to pick external files and folders on your local machine. Click a pinned folder to expand it inline, or use **Open as Files root** to keep the main tree on that folder until you reset it. Favorites stay with the Space across tab and terminal folder changes.
- **Mermaid (`mods/file-viewer/mermaid.js`):** Both ` ```mermaid ` and ` ~~~mermaid ` fences work. Supported diagrams are `flowchart`, `sequenceDiagram`, `stateDiagram-v2`, `classDiagram`, `erDiagram`, and `xychart-beta`. In Visual mode you can edit a diagram inline, and the card falls back to its source while you type.
- **Large files:** A file above 1 MiB is read in pages of 1,000 lines through `hc file read`, so `hc` must be on Herdr's `PATH`; a file with one line over 8 MB cannot be previewed. A table page shows its first 5,000 rows. A file longer than 400,000 characters opens truncated and read-only. A Windows line ending (CRLF) counts as one character, and an emoji or other character outside the basic Unicode plane counts as two.
- **Binary previews (`formats.js`, `parquet.js`):** Images, PDF, Office, Parquet, archive, and gzip previews are read-only and work for files on this computer only. PDF needs Poppler's `pdfinfo` and `pdftoppm` on `PATH` (for example `winget install oschwartz10612.Poppler`, `brew install poppler`, or `apt install poppler-utils`). AVIF files show their size but are not drawn. Size limits are 64 MB for images, Office files, and gzip text and 256 MB for Parquet and archives; a sheet shows its first 5,000 rows and 200 columns. Drawn pictures are kept in `data/file-viewer/preview` (the newest 48). `file-viewer.next-page` and `file-viewer.prev-page` turn PDF and Parquet pages.
- **File tree (`mods/files-editor`):** A hover of `40ms` starts the prefetch. Files reach the viewer over a direct in-memory bus, so a click causes no full-window re-render.

The layout, the two mods, and the things to watch out for are in [RECIPE.md](RECIPE.md).

</details>

## Development

Use Node.js 24 or later.

```sh
npm test
herdr-app check ./mods/file-viewer
herdr-app check ./mods/files-editor
```

## License

MIT. See [LICENSE](./LICENSE) and [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
