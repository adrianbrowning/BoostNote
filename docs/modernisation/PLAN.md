# Boostnote modernisation

Boostnote (Electron 4, React/Redux, a bundler + task-runner + Babel build, Stylus, CSON storage) is being rebuilt on a
current, much smaller stack. The work lands as a stack of PRs on `adrianbrowning/BoostNote`, one per
phase. The legacy code is deleted in phase 1; read it with `git show origin/master:<path>` (for
example `browser/main/lib/dataApi/`, `browser/lib/markdown.js`, `tests/fixtures/`).

This file is for people who work on the code. The user guide, for people who use the app, is in
`site/` and is published at <https://adrianbrowning.github.io/BoostNote/> (see
[`DOCS-SITE-PLAN.md`](DOCS-SITE-PLAN.md)). A change to a user-visible feature also updates its guide
page and, when the UI changes, its screenshots (`pnpm docs:shots`).

## Decisions

- **No bundler, task runner, Babel, Stylus, React or Redux.** The UI is [Remix 3](https://remix.run)
  (`remix@3.2.0`): components are `function C(handle) { return () => <jsx/> }`, state lives in setup
  scope, `handle.update()` re-renders, events use `mix={on('click', …)}`. Remix 3 is not React and
  shares no APIs with Remix 2 / React Router; the installed docs are in `node_modules/remix/INDEX.md`.
- **The router runs in the Electron main process.** Main registers the privileged `boost://` scheme
  and answers every request with `router.fetch(request)`. Pages are server-rendered with
  `remix/component/server`; interactive pieces are `clientEntry(...)` components hydrated by `run()`.
  Browser JS/CSS is compiled on demand by the `remix/assets` server mounted on the same router.
- **Secure renderer.** `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, one
  minimal preload for drop import only (see "Drop import (phase 12)"). Every page carries a nonce-based Content-Security-Policy. All disk access happens in main.
- **Browser ↔ main is plain HTTP** on `boost://app/...` (fetch, forms, Remix frames). Main pushes
  (menu commands, later file changes) through one Server-Sent Events route, `GET /events`.
- **One live editor/viewer:** CodeMirror 6 live preview (Obsidian/Typora style). Markdown text is the
  source of truth with exact round-trip; widgets for images, task checkboxes, hr, tables, KaTeX math
  and mermaid reveal their source when the cursor enters them.
- **Storage is plain `.md` files with YAML frontmatter** in a user-chosen folder (a vault). Legacy CSON
  storages are converted by a non-destructive importer.
- **Adopted from Boost Note (Hubble):** live reload on external edits, `/` slash commands and markdown
  shortcuts, a file properties panel for frontmatter, tabs with per-tab back/forward.
- **Dropped:** AWS analytics, auto-update, WordPress publishing, Wakatime, flowchart.js,
  js-sequence-diagrams, chart.js, PlantUML, snippet notes (the importer converts them to markdown),
  touchbar, vim/emacs keymaps, i18n (English only).

## Toolchain

- pnpm 10, Node ≥ 24, ESM everywhere, TypeScript strict (`tsc` type-checks only, `noEmit`).
- Electron 45; packaging with electron-builder (`electron-builder.yml`), no auto-update.
- Biome (`biome.json`) for lint + format; Vitest for unit tests (`happy-dom` where a DOM is needed);
  Playwright `_electron` for end-to-end smoke tests (`pnpm test:e2e`, `tests/e2e`).
- CI (`.github/workflows/ci.yml`): `pnpm check`, `pnpm typecheck`, `pnpm test`, `pnpm build` and the
  e2e suite (under `xvfb-run` on Linux) on macOS and Ubuntu; `v*` tags also package installers (see
  "Export and release (phase 6)").

### Loading TypeScript/JSX in the main process: `remix/node-tsx`, no transpile step

Electron 45 ships Node 24.22, which supports synchronous module customisation hooks
(`module.registerHooks`). `remix/node-tsx` uses exactly that, so it works in Electron's main process
unchanged. `src/main/index.js` (the only hand-written JavaScript file) imports `remix/node-tsx` and
then dynamically imports `src/main/main.ts`; everything after that, including the Remix app in
`src/app`, is TS/TSX loaded through the hook. The browser side is compiled on demand by the Remix
asset server, which needs the sources at runtime anyway, so a separate esbuild/tsc emit step would
only add a second compiler and a `build/` directory without removing the runtime one.

Consequences:

- `pnpm build` does not emit files. It type-checks and then renders `/` and `/export/mermaid` with
  production settings and fetches every asset they reference (`scripts/verify-assets.ts`), so broken
  browser code fails before packaging.
- The packaged app ships `src/`, `tsconfig.json` (node-tsx and the asset server read its JSX settings)
  and `remix.json`, and is packaged **without asar** (`asar: false`). Re-checked in phase 6 with
  `asar: true` + `asarUnpack: ["**/*.node"]`: node-tsx loads the main process from the archive (Node's
  `fs` is asar-aware), but the asset server resolves and compiles browser modules with native code
  (oxc-resolver, oxc, lightningcss) that sees only the real filesystem, so nothing inside `app.asar`
  exists for it, `getScriptEntry` in `assets.ts` fails and no window ever opens. Unpacking everything
  the asset server reads (`src/` plus the browser packages) would amount to no asar.
- In production (`app.isPackaged`) the asset server minifies and fingerprints URLs (immutable caching);
  in development (`pnpm dev`) it watches `src/` and serves source maps.

## Architecture

```
┌──────────────────────────── Electron main process (Node 24) ────────────────────────────┐
│                                                                                          │
│  src/main/index.js ──▶ remix/node-tsx hook ──▶ src/main/main.ts                          │
│                                                 │  single-instance lock, lifecycle       │
│                                                 ├─ window.ts   BrowserWindow, bounds     │
│                                                 ├─ menu.ts     app menu ─┐               │
│                                                 ├─ events.ts   SSE hub ◀─┘ broadcast()   │
│                                                 └─ protocol.ts boost:// ─┐               │
│                                                                          ▼               │
│   src/app/router.ts  (Remix router: asyncContext → no-store → csp() → render)            │
│     ├─ GET /          server-rendered document (src/app/ui/document.tsx)                 │
│     ├─ GET /assets/*  remix/assets: compiles src/**/public/**, src/editor/**,            │
│     │                 src/shared/**, packages                                            │
│     ├─ GET /vendor/*  allow-listed package files served verbatim (mermaid's ESM build)  │
│     ├─ GET /events    text/event-stream from the SSE hub                                 │
│     ├─ GET /vault-assets/*  files a note links to (images), via vault.assetPath()        │
│     └─ /api/*         the workspace's JSON API (see "Workspace (phase 4)")              │
│   src/vault (phase 2)  plain Node storage core, used by router controllers               │
│   src/shared           browser-safe vault-id/name rules, used by vault and renderer      │
└──────────────────────────────────────────────────────────────────────────────────────────┘
                 ▲  boost://app/... (HTML, JS, CSS, fetch, forms)   │  SSE: event: menu …
                 │                                                  ▼
┌──────────────── Renderer (sandboxed Chromium, no Node, 1-function preload) ──────────────┐
│  HTML from the router → entry.ts runs remix/component run() → hydrates clientEntry()s    │
│  (one Workspace entry: sidebar, note list, CodeMirror 6 editor, status bar)             │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

Layout:

```
src/main/      Electron main: main.ts, window.ts, protocol.ts, menu.ts, events.ts, settings.ts,
               vault-session.ts
src/app/       Remix app: routes.ts, router.ts, assets.ts, actions/ (controllers), ui/ (server
               components), middleware/, **/public/ (browser-reachable client entries + CSS)
src/vault/     storage core (phase 2)          src/migrate/  CSON importer + CLI (phase 2)
src/editor/    CM6 live preview (phase 3)      src/markdown/ export renderer (phase 6)
tests/         Vitest tests mirroring src/; tests/e2e for Playwright (phase 6)
```

App-level settings live in `<userData>/settings.json` (owned by main: window bounds, `vaults`,
`openVaults`, `lastVault`, and the `ui` section of preferences and pane layout, see phase 5). `userData` is `<appData>/Boostnote Modern`, deliberately not legacy Boostnote's
`<appData>/Boostnote`: sharing it would make both apps contend for the single-instance lock and let
Chromium 140+ migrate the Electron 4 profile in place. A `--user-data-dir=<dir>` switch overrides it
(tests, side-by-side profiles).

## Editor (phase 3)

`src/editor` is the live-preview editor: one CodeMirror 6 view whose document is the markdown source,
browser-only and framework-agnostic. Public API (`src/editor/index.ts`):
`createLivePreviewEditor({ parent, doc, theme, onChange, resolveAssetUrl, saveAsset, assetPlace, onOpenLink })`
returns `{ view, setDoc(doc, { preserveSelection }), setReadOnly, setTheme, focus, destroy }`.

- **Live preview.** `live-preview/markers.ts` (view plugin, visible ranges only) styles headings,
  quotes, lists, code and links and hides `#`, `*`/`_`, `` ` ``, `~~`, link brackets/URLs, `>`, escapes
  and code fences unless the selection touches the construct (line-level markers: its line).
  `live-preview/blocks.ts` (state field, because block widgets span lines) replaces images, task
  markers, `---`, GFM tables, `$…$`/`$$…$$`/```` ```math ```` and ```` ```mermaid ```` with widgets while
  the selection is outside them. Blocks inside a quote or list item stay as source. While the view is
  unfocused (`live-preview/selection.ts` tracks focus in state via `EditorView.focusChangeEffect`) the
  selection counts as absent, so the whole note renders, including the construct under the cursor.
- **HTML widget.** A top-level `<details>` construct becomes one block widget. `detailsConstructs` finds the
  constructs with these rules and no others; a note outside them may show as source where the browser would
  render a widget, which is safe. Every pass is linear in the note length: one walk of the syntax tree with no
  recursion, one scan of the tags, and each open element pushed and popped once.
  - *Stand-in HTML.* The scan reads one text standing in for markdown-it's HTML: HTML blocks and inline HTML as
    written, `<p>`…`</p>` around other blocks, `"">` for markup with a quoted attribute (links, images,
    headings, code fences, tasks, math), nothing for link reference definitions, and other text, code
    included, with `<`, `>` and `"` blanked. So a comment, raw-text element, attribute value or tag left open
    in one block runs on until that text ends it, except that an HTML block met while no top-level `details`
    is open starts the scan afresh.
  - *Details tags.* A start or end tag named `details` (any case), read as the browser's tokenizer reads tags:
    never in comments (`<!-->` included), bogus comments (`<?…>`, `<!…>`, `<![CDATA[…>`, `</` before a
    non-letter), attribute values (quoted only right after `=`), or the raw text of script (with its escaped
    states), style, textarea, title, xmp, iframe, noembed and noframes up to an end tag of the same
    name, and plaintext to the end. Each skip stops at the next HTML block where the scan may start afresh.
  - *Scopes.* A heading, blockquote or list item ends every `details` opened in it at its end; details tags in
    a table are ignored.
  - *Closers.* A `</details>` closes the innermost open `details`, in its scope or outside it, and ends the
    scopes opened inside that `details`, as in the browser; with none open it is ignored.
  - *Constructs.* A construct opens at a top-level `details` (outside every scope) whose `<` starts an HTML
    block, and ends at the last line of the first block that ends with every top-level `details` opened since
    then closed, so sections written back to back in one HTML block form one construct. When no block end
    closes them all, a construct whose own `</details>` came ends at the last block that ended with all its
    sections closed. Unclosed and nested constructs are left out, and an HTML comment stays as source.

  The widget (`DetailsWidget`) covers the construct's full lines. While the selection touches a construct, all its
  lines show as exact source: no inner widget is built and no marker is hidden there. Its content is
  `renderMarkdownFragment` of the
  construct's source
  (the export's markdown-it configuration, `src/shared/markdown-it.ts`; `remix.json` `allowPackages` lists
  markdown-it, markdown-it-footnote and the runtime packages the browser loads for them, `entities`,
  `linkify-it`, `mdurl`, `punycode.js` and `uc.micro`, which are direct dependencies so the asset server
  resolves them), with
  relative images through `resolveAssetUrl` and `idPrefix: 'user-content-'`, so a note id cannot clobber a
  `window` global. The HTML goes through
  `sanitizeHtmlFragment` (`render/sanitize.ts`), an allow-list DOM walker over an inert `<template>` that
  reads the same allow-list as the export's sanitize-html, plain data in `src/shared/html-policy.ts`
  (`HTML_POLICY`); note content is never assigned to `innerHTML` of a connected element. A click on a
  summary (the first `<summary>` of its `<details>`; a later one is body content, and a `<details>` with none
  gets a `Details` summary, the browser's label), or Enter or Space on a
  focused one (summaries take `tabIndex` 0), opens or closes the disclosure
  in the widget DOM only: the document and the cursor do not change, and `open` in the source sets only the
  initial state. A click elsewhere in the widget, or an arrow key on any focused element in it, puts the cursor
  at the construct's start, which shows the source. Other keys on a focused summary or body link never reach
  the editor. Mod-click on a link (in the summary too) goes through `onOpenLink`; a plain click on a link does
  not navigate.
  `tests/e2e/live-preview-html.spec.ts` runs the sanitizer parity corpus in Chromium against sanitize-html.
- **Inline HTML widget.** In a top-level paragraph or heading (ATX or setext), `inlineHtmlSpans`
  (`live-preview/inline-html.ts`) finds the spans an `InlineHtmlWidget` replaces (`blockInlineSpans` per block), with
  these rules and no others; other inline HTML stays source, which is safe. Only HTML's phrasing (inline) tags of
  `HTML_POLICY.allowedTags` pair (`a`, `abbr`, `b`, `br`, `code`, `del`, `em`, `i`, `img`, `input`, `ins`, `kbd`,
  `mark`, `q`, `s`, `small`, `span`, `strong`, `sub`, `sup`, `u`, `var`, `wbr` and the like); a block-level tag in
  a paragraph (`See <div>a</div> here`, a mid-line `<table>`, `<details>` or `<hr>`) counts as a tag off the
  allow-list, so it stays source, as top-level block HTML is the block widgets' work. Tags pair only with
  `HTMLTag` siblings of the same inline parent: the block itself, or an `Emphasis`, `StrongEmphasis`,
  `Strikethrough` or `Link` in it (`**Press <kbd>Ctrl</kbd>**` and `[<img src="badge.svg">](…)` render;
  `*a <kbd>K* </kbd>` is source). Each of HTML's void elements among those tags (`br`, `img`, `input`, `wbr`) is a
  span on its own. A tag's name is read as lezer reads it (`[a-z][\w-]*`), so `<b_x>` is no `b`. An allowed
  closing tag pairs with the innermost unmatched opening tag of its name in its parent, as HTML nests them (each
  parent keeps a stack of open positions per name), so `<span>a <span>b</span> c</span>` is one span and in
  `<b>x <b>y</b>` only `<b>y</b>` is. A pair stays source when anything between its tags, in its parent or a
  parent inside it, is a tag off the allow-list (`<script>`, `<blink>`), a closing tag with no opening tag, an
  opening tag left unmatched (when the closing tag pairs, open tags after its opener are dropped, so tags never
  pair across it and mis-nested tags such as `<b>a <i>b</b> c</i>` stay source; an opening tag still open when
  its parent ends counts the same), a pair that stays source, or any other node whose source holds a `<`: every
  node that is not an inline parent, an `Image`, an `HTMLTag` (the tag rules apply to it), a code span
  (`InlineCode`) or a backslash escape (`Escape`), which markdown-it escapes. That one rule covers a comment, a
  processing instruction and HTML that lezer keeps opaque but markdown-it reads, as in a superscript
  (`^a<!--c-->b^`) or subscript (`~<script>x</script>~`) run. In an image, any node whose source holds a `<` (code
  spans and escapes excepted) keeps the pair as source (alt text drops HTML; tags there never pair). An unmatched
  tag, a tag off the allow-list, a comment and inline HTML in a blockquote or list item stay source.
  A pair then renders only when markdown-it agrees with lezer's tree on it (`spanRendering`, checked only for
  pairs that no pushed pair holds, so a pair inside one that markdown-it disagrees with stays source too; a pair
  inside one that stays source for other reasons is checked on its own and can render, as `<i>b</i>` in
  `<b>a <i>b</i> <!--c--></b>`). markdown-it (with the export's configuration) reads the block's inline source
  once, with the note's link reference and footnote definitions in `env` (`readDefinitions`: markdown-it's block
  rules over the whole note, once per document); each of its top-level `html_inline` tokens records where it
  starts (`meta.from`). Both tags of the pair must be `html_inline` tokens at their places, every `html_inline`
  token between them must start at an `HTMLTag` of lezer's tree, no image between them may hold an `html_inline`
  token in its label, no `footnote_ref` token may lie between them, also in an image label, and the tokens from
  the first tag to the last must equal those markdown-it reads from the pair's source alone, as the widget renders
  it, with linkify on or else off. So a pair inside a footnote reference label (`[^<b>n</b>]` with a
  `[^<b>n</b>]: …` definition, where markdown-it reads no HTML) stays source, and so do a pair that holds a
  reference link (`<b>[x][r]</b>` with an `[r]: …` definition), which needs the note's definitions, a pair that
  holds any footnote reference (`<b>[^n]</b>` with a `[^n]: …` definition, or an inline footnote as in
  `Text ^[first] <b>^[second]</b>`), which markdown-it numbers across the note, and a pair that holds HTML
  markdown-it reads where lezer's tree has no tag, such as a lowercase declaration (`<!doctype x>`; lezer reads a
  declaration only as `<![A-Z]…>`), in its text or in an image label. A span that agrees only with linkify off
  renders with `linkify: false` (a second markdown-it instance, built once with linkify off by the same setup
  function, so no render changes the options of the other): markdown-it reads it inside a link, the text of a
  Markdown link or text between an `<a …>` and its `</a>`, where it turns no URL into a link of its own. That
  follows markdown-it's links, not lezer's `Link` nodes: `[<b>https://a.dev</b>](https://b.dev)` shows one link,
  to `b.dev`, as do `[<b>https://a.dev</b> [beta]](https://b.dev)` with no `[beta]` definition and a link whose
  destination markdown-it refuses (`javascript:`) but whose text a definition holds, which markdown-it reads as a
  shortcut reference; `[<b>https://a.dev</b>]` with no definition keeps its autolink, as in the export.
  Only the outermost span renders. One non-recursive pass over each block's inline tree (`TreeCursor.iterate`,
  each tag pushed and popped once, each other node's source read once, no rescans), linear in its length; for a
  block with a pair, markdown-it then reads its inline source once and the source of each outermost span at most
  twice. Each pass keeps those readings by the block's inline source and the definitions they were read with, and
  the next pass takes a block an edit left unchanged from them instead of reading it again; it keeps only the
  readings of its own blocks, so a paragraph's source from before a keystroke drops after one pass. The spans
  depend only on the document and its syntax tree, so they are kept per tree, and the revealed
  ones per state (`revealedInlineSpans`, the one place the reveal rule lives): a selection-only transaction
  scans no block again, and the state field and the marker plugin share one result, which the plugin takes once
  per rebuild rather than once per visible range. The widget is `renderMarkdownFragment` with `inline: true` of
  the span's source (only markdown-it's inline token renders, so an inline footnote shows its reference and no
  footnotes section), with relative images through `resolveAssetUrl` and `idPrefix: 'user-content-'`, in a
  `cm-lp-rendered` span (`renderNoteHtml`, which the details widget shares), so a plain click on a link in it
  does not navigate. The span has normal white-space, so a soft line break in it reads as a space, as in the
  export, and its images keep to the text column; it reports its `<br>` tags and hard breaks as `lineBreaks`, so
  CodeMirror's height map estimates a line it has not drawn yet. Keys (`kbd`), code and highlights (`mark`) get
  the same style in every widget that renders note HTML.
  While the selection touches the span itself its exact source shows (a cursor elsewhere in its paragraph keeps
  it rendered): no marker inside it is hidden and no inner widget is built, though a link or heading around it
  still styles it; a click on it puts the cursor there. An unfocused editor renders it under the cursor too.
- **Syntax.** GFM via `@lezer/markdown` plus a small math extension (`syntax/math.ts`); `$5 and $6`
  stays text. Fenced code highlights with `@codemirror/language-data`, loaded on first use.
- **Mermaid** is imported on first diagram (`render/mermaid.ts`), `securityLevel: 'strict'`, theme
  `default`/`dark` from `setTheme`, renders serialised, SVG cached by source + theme, errors shown in
  the widget. Its self-contained ESM build (`mermaid/dist/mermaid.esm.min.mjs`) bundles lodash/UMD
  shims (`typeof exports == "object" && exports`) that the asset server's CommonJS check rejects, and
  `mermaid`'s main entry pulls in real CommonJS (dayjs). So the editor imports the bare specifier,
  the asset server leaves it alone (`scripts.external`), `/vendor/mermaid/*` serves the allow-listed
  dist files verbatim, and `Document` adds the specifier to its import map (`src/app/vendor.ts`).
- **KaTeX** renders synchronously; pages that show the editor must link `katexStylesHref`
  (`src/app/assets.ts`), whose fonts the asset server serves (`files.extensions` in `remix.json`).
- **Editing.** `/` at line start or after whitespace opens the slash menu (autocomplete, filterable,
  arrows/Enter/Esc). On an otherwise empty line the command converts the line in place; otherwise
  it removes the `/query` and inserts the block after the current top-level block (Hubble semantics).
  The inline commands `/date` (`YYYY-MM-DD`), `/time` (`HH:mm`) and `/datetime` (`YYYY-MM-DD HH:mm`) insert the
  current local time (24-hour, zero-padded) in place of the `/query` only, cursor after it, as one undoable edit.
  `/table` removes the `/query` and opens a size grid at the cursor (dialog 'Table size', 1–10 columns × 1–10 body
  rows, default 2 × 1, the size shown as a status such as '3 × 4'): hover or arrows (clamped, no wrap) move the
  highlight, click or Enter inserts the table (`tableTemplate`: header `Column 1…N`, `---` separator, empty body
  cells) by the rules above with the cursor in the first header cell, Esc or a click outside inserts nothing.
  Picking and Esc return focus to the editor; like `/image`, the insert goes where the `/query` maps to after edits
  made meanwhile (`trackInsertion`).
  Mod-B/I/E/Shift-X toggle `**`/`*`/`` ` ``/`~~`, Mod-K links, Enter continues lists/tasks/quotes and
  ends the list on an empty item, Tab/Shift-Tab nest list items by the sibling's marker width,
  `( [ { "` auto-close, `` ` * _ ~ `` wrap a selection, Mod-F search. Pasted/dropped images go
  through `saveAsset`; `assetPlace` names where images are stored now, and a pending image whose place
  changed before its insert is saved again; a pasted lone `http(s)` URL becomes `![](url)` with the cursor in the alt
  text (a selection becomes the alt text; code, links and images keep the URL as typed); pasted HTML
  becomes GFM markdown (turndown + turndown-plugin-gfm).
- **Themes.** Colours are CSS variables scoped to `.cm-editor` (values match `base.css`); hosts tune
  `--editor-font`, `--editor-font-size`, `--editor-line-height`, `--editor-max-width`, `--table-max-width`,
  `--editor-padding`. A top-level table widget (`.cm-lp-table`) keeps its natural width from the text column
  up to the text column plus what `--table-max-width` adds to the line width, within the pane (the
  `.cm-scroller` is a size container, `100cqw`), centred on the text column; a table in a list item keeps the
  text column's width, and a table wider than its box scrolls inside the widget.
- **`setDoc`** without options resets the state (selection, history); with `preserveSelection` it
  changes only the characters that differ (the lines are matched first, so unchanged lines map
  through even when lines were added or removed, then each run of changed lines is diffed character
  by character; `src/editor/doc-changes.ts`), so the selection and undo history map through all
  unchanged text; it isn't undoable and doesn't call `onChange`. One call runs at most `DIFF_ROUNDS`
  diff rounds (line and character passes together): a very different or many-line outside edit then
  replaces each run still left to diff as one span (the lines not yet matched form one run). The bound
  covers the rounds, and so the diagonals they visit; the matching text each diagonal walks comes on top
  (each diagonal walks any stretch of the text at most once).
- The workspace (phase 4) hosts the editor; the phase-3 `/dev/editor` harness is gone. `pnpm build`
  compiles the workspace entry's whole graph, including every lazily loaded language.

## Workspace (phase 4)

The app's only page (`GET /`) server-renders one client entry, `Workspace`
(`src/app/actions/public/workspace/workspace.tsx`), with the vault's current lists as props, so the
first paint is complete; `run()` then hydrates it. It is one entry rather than frames plus several
small entries because the three panes share live state (selection, the dirty editor, conflicts):

- `model.ts` — `WorkspaceModel`: lists from `GET /api/workspace`, sidebar selection, sort, debounced
  search, menus/dialogs/notices and every mutation. Components render it and call its methods.
- `note-session.ts` — `NoteSession`: the open note's body, frontmatter and hash; autosave; live reload
  and conflict handling.
- `sidebar.tsx`, `note-list.tsx`, `editor-pane.tsx`, `overlays.tsx`, `import-dialog.tsx` — plain
  components inside the entry; `api.ts` is the typed client of `/api`, `types.ts` the shared JSON shapes.
- **Vault menu** (the vault name at the top of the sidebar, `sidebar.tsx`): *Open* lists every open
  vault (✓ the one on screen, its tab count from `boostnote.tabs:<root>`, × closes it), then
  *Recent* the remembered vaults that are not open, Open Folder…, Import Boostnote Storage… and
  Close <vault>. Choosing an open vault switches to it at once: it is already indexed and watched,
  and its tabs come back as they were. Closing a vault that is not on screen only updates the lists.

Main side: `VaultSession` (`src/main/vault-session.ts`, plain Node) holds the open vaults (each opened
with `{ watch: true }`, by real root, in opening order) and the active one, the vault the window
shows. Opening an open vault only makes it active; closing the active vault makes the most recently
used other open vault active. It keeps `vaults[]` (Recent: most recent first, max 10), `openVaults`
and `lastVault` (the active vault; also the CLI's default) in `settings.json`, reopens every
`openVaults` folder with `lastVault` active before the first window loads (folders that are gone are
dropped; settings from before several vaults could be open have only `lastVault`), and forwards
every vault's watcher events to the SSE hub as `event: vault` (`{ type: 'vault', root, change, id }`;
note ids repeat across vaults, so the page ignores other roots). On window focus every open vault
is refreshed. The router is built by `createAppRouter(services)`;
`AppServices` (`src/app/services.ts`) is everything Electron-specific (folder picker =
`dialog.showOpenDialog`, `shell.openExternal`, `shell.showItemInFolder`, legacy storage discovery),
so controllers never import Electron and tests pass fakes. The File menu (New Note ⌘N, New Folder
⇧⌘N, New Scratch Note ⌥⌘N, Open Folder… ⌘O, Import Boostnote Storage…, Reveal in Finder ⌥⌘R) sends SSE `menu` events;
the workspace performs them because it knows the selected folder and open note.

### Routes

All URLs are path-only. Ids travel in query strings or JSON bodies (note ids are paths). Every
vault-scoped route (all of `/api/*` except vaults, import, preferences, open-external and
open-request, and `/vault-assets`) names its vault with `?vault=<root>`, which the client adds to
every request (`setPageVault` in `api.ts`): a request still in flight after the page switched fails
with `409 NO_VAULT` once its vault is closed, rather than reaching another vault. Errors are JSON
`{ error, message }`: `VaultError` `INVALID_PATH`/`NOT_A_VAULT` → 400, `NOT_FOUND` → 404,
`EXISTS` → 409; `MigrationError` → 400 (`TARGET_NOT_EMPTY` → 409); no `vault` → 400, a vault that is
not open → 409 `NO_VAULT`.

| Route | Purpose |
| --- | --- |
| `GET /` | Workspace document (SSR with the active vault's lists) |
| `GET /vault-assets/<note id>?vault=&src=<link>` | File a note links to, resolved by `vault.assetPath` (no `..`, dot-dirs or symlink escapes); `Content-Type` from the extension, `nosniff`, `CSP: sandbox`. HTML assets (`text/html`) also carry the app policy appended by `csp()` and `Cache-Control: no-store`; SVG assets keep the sandbox policy only |
| `GET /api/workspace[?vault=]` | `{ vault, open, recent, tree, notes, trash }` of that open vault (default: the active one); `open` lists every open vault |
| `GET /api/search?q=` | `{ ids }`, best first (vault index) |
| `POST /api/vaults/pick` · `open {path}` · `close {path}` · `forget {path}` | Folder dialog + open; open or switch to a vault (others stay open); close that vault; drop from Recent. Each answers with the workspace of the vault active afterwards |
| `GET /api/notes/read?id=` | `NoteDocument`: summary + `frontmatter` + `body` + `hash` |
| `POST /api/notes/save {id, body, baseHash, frontmatter?}` | Writes if the file's hash is still `baseHash` (`null`: must not exist); 409 `CONFLICT` with the disk version otherwise |
| `POST /api/notes/create {folder}` · `rename {id, name}` · `move {id, folder}` · `delete {id}` · `reveal {id}` | Note CRUD (delete → trash), Reveal in Finder |
| `POST /api/links/plan {moves}` · `POST /api/links/apply {moves}` | After a rename/move: links in other notes to the old place, dry run / rewrite → `{ notes: [{ id, title, links }], total }` (phase 10) |
| `POST /api/folders/create {parent, name}` · `rename` · `move` · `delete` · `color {id, color\|null}` | Folder CRUD and colour |
| `POST /api/trash/restore {id}` · `empty` | Trash |
| `POST /api/assets?note=&ext=` (raw body, ≤ 50 MB) | Editor `saveAsset` → `{ href: "./<stem>.assets/<hash>.<ext>" }`; `404 NOT_FOUND`, writing nothing, when the note does not exist |
| `GET /api/import/candidates` · `POST /api/import/pick {purpose}` · `POST /api/import/run {source, target, dryRun, force}` | Importer: storages found on this machine, folder dialog, dry run / run → summary |
| `POST /api/open-external {url}` | http(s) links only |
| `GET /api/preferences` · `POST /api/preferences {…UiPatch}` | `{ ui, hotkeyRegistered, captureHotkeyRegistered, update }`; save validates every field, `409 HOTKEY_UNAVAILABLE` when the OS refuses the global or Quick capture hotkey, or, before anything is registered, when a hotkey in the patch equals the other hotkey, current or as patched (phase 5) |
| `POST /api/export/note {id, format: html\|pdf\|markdown\|print}` · `POST /api/export/folder {folder}` | Export (phase 6) → `{ path }` (`null`: cancelled / printed) |
| `POST /api/open-request` | Takes the oldest queued "open this `.md`" request → `{ kind: 'note', vault, id }`, `{ kind: 'external', ticket, name }` (outside file, reader tab) or `null` when the queue is empty (phase 6) |
| `GET /api/reader/:ticket` · `POST /api/reader/:ticket/close` | A reader tab's outside file → `{ name, body, frontmatter, html }`, read fresh; close revokes the ticket. Unknown/revoked tickets: `404` |
| `POST /api/reader/:ticket/open-folder` | Opens the ticket's file's folder as the vault and revokes the ticket → `{ id, workspace }`; `404` revoked/gone, `400` for a name that can be no note (dot-name) |
| `POST /api/reader/:ticket/import {folder}` | "Add to vault…": imports the ticket's file and its images into `folder` of the open vault and revokes the ticket once a note came in → `201 { report, workspace }` (report sources are base names; with no note imported, `notes: []`, the ticket stays); `404` revoked/gone, `409 NO_VAULT`, `400`/`404` for a bad/missing folder (the ticket stays) |
| `GET /export/mermaid` | Hidden page that lays out mermaid diagrams for export (phase 6) |

### Editor integration and conflict rules

- The editor only sees the body. Frontmatter stays in the session and is sent only when edited (star
  toggle; phase 5's properties panel); without it the server keeps the file's frontmatter. Values
  sent back unchanged keep their original YAML bytes.
- Autosave 500 ms after the last edit; also on editor blur, before switching/renaming/moving notes,
  switching vaults, when the window is hidden, and on quit (main calls
  `window.boostFlushPendingSave()` via `executeJavaScript`, 3 s timeout; if work could not be saved it
  asks "Quit Anyway?"). On Windows/Linux closing the window does the same.
- Every save carries the hash it is based on. External change (SSE `note-changed`) of the open note:
  not dirty → `setDoc(body, { preserveSelection: true })`; dirty (or a save answered 409) → a
  conflict bar, autosave suspended: **Keep mine** saves on top of their hash, **Load theirs** drops the
  edits. External delete/move → "Save my copy" (writes with `baseHash: null`) or Close. While a
  conflict is unresolved the app refuses to leave the note, so neither side is lost silently.
- Components never flush the session themselves: blur, a hidden window and quit call `model.saveNow()`
  (no notice; its boolean decides "Quit Anyway?"), which also tries a failed save again. A save started
  from the error state is its own state (`retrying`), so the error bar and a focused Retry stay up
  meanwhile. The bar's Retry, Keep mine, Save my copy and Load theirs are model actions that call
  `NoteSaving` (`note-saving.ts`, the save actions and their notice policy); a save they start that still
  fails shows an error notice, following how that button's own save ended. `NoteSession` takes its API
  client (`createClient(transport)`; the page's transport adds `?vault=`), so
  `tests/app/note-session.test.ts` drives it over the in-process router.
- The note's name above the editor is its file name (or frontmatter `title`) and is renamed in place
  (see Note names (phase 7)). Relative `.md` links open inside the app, http(s) links open in the
  browser, everything else is ignored.
- Folders show the notes directly inside them; "All notes" shows everything. Drag a note (or folder)
  onto a folder to move it. Pane widths and visibility persist in `settings.json` (`ui.panes`).

## Tabs, properties, preferences (phase 5)

### Tabs

`tabs.ts` (`Tabs`, pure state, unit-tested) follows Hubble: a tab is a note path plus its own
back/forward trail. There is one editor and one `NoteSession`; the session always shows the active
tab's note. `Navigation` (`navigation.ts`) is the one transition point: opening notes, selecting,
closing and reopening tabs, back/forward, new notes, deleting the open note or a folder holding it, and
vault switches. Each runs the leave-note gate (`Navigation.leave`) once: save the open note (refused
with the unsaved-changes notice when the save fails or the note is in conflict or removed on disk;
a refused delete trashes nothing), change the tabs, save them to the tab store, load the active tab's
note from disk. From the gate until it is done the transition holds the open note (`Navigation.hold`):
the session takes no edits and the editor is read-only while its requests are out, so nothing typed
meanwhile is dropped when the note is replaced or closed. Operations that change the open note after
a request (rename, move, folder rename/move, title renames) run through the relocation module
(`relocation.ts`, see "Link updates"), which gates and holds them the same way. Three operations only
need the open note saved first and still call the gate themselves (`Navigation.leave`): export note,
export folder and a reader tab's "Add to vault…". Background tabs therefore never hold unsaved text.
`WorkspaceModel` keeps its tab actions and calls through; `tests/app/navigation.test.ts` drives
`Navigation` over the in-process router with a memory tab store. Vault switches await the tab
restore, so a restore that fails reaches the model's error notice; when only saving the tabs of the
vault left fails, the other vault still shows (the switch counts) and the store error is the notice.

- Click in the note list (or a relative `.md` link, or ↑/↓ in the list) navigates the active tab,
  pushing onto its back trail; ⌘/Ctrl+click, middle-click or "Open in New Tab" open a new tab after
  the active one. Back/forward: ⌘[ / ⌘] (View menu), mouse buttons 4/5, the arrows in the tab strip;
  entries of notes that no longer exist are skipped.
- ⌘W closes the tab (the right neighbour becomes active; without tabs the editor shows its empty
  state, the window stays); ⇧⌘W closes the window (macOS). ⇧⌘T reopens the most recently closed
  tab at its former position (40 remembered per vault). Ctrl+Tab / Ctrl+⇧Tab cycle, ⌘1…⌘8 pick by
  position, ⌘9 the last tab. Drag a tab to reorder; middle-click or × closes it.
- Persisted per vault by the tab store (`localTabStore`: `localStorage` under `boostnote.tabs:<vault root>`):
  ordered tab paths, the active index and the closed-tab stack (`TabsSnapshot`); trails stay in memory. Restoring skips
  notes that no longer exist. App renames/moves (notes and folders) rebase tabs, trails and closed
  tabs; app deletes close their tabs; after a list refresh, background tabs whose note vanished on
  disk are dropped (the active one keeps the "removed" bar until the user decides).
- Scratch tabs (`ScratchTab`, `{ kind: 'scratch', id }`) show a scratch note by its id. `openScratch` opens one
  after the active tab (or activates the open tab of that id); `replaceScratch` turns one into a note tab in
  place, as `replaceReader` does. Like reader tabs they have no back/forward trail, are not in `TabsSnapshot`,
  are skipped by rebase and forget, and stay open when the vault switches or closes (an active scratch tab
  stays active); navigating from one opens a new note tab. Closing one does not put it on the closed-tab
  stack, so ⇧⌘T does not bring it back. Closing one (⌘W, ×, middle-click, Close Tab; `Navigation.close`) sends one
  `POST /api/scratch/discard` with `{ id, ifBlank: true }`: main deletes the scratch note only when its text is empty
  or whitespace only, keeps it when it has text, and answers `{ discarded }`. An active one's text is saved by the
  leave-note gate first, so a note typed just before the close is kept (a refused save keeps the tab), and the editor
  lets it go even when the next tab's read fails. A reopen from the scratch list while a background tab's discard is
  out reads the note only once that discard answered. When the discard fails, the tab still closes, the scratch note
  stays and the notice shows the failure; one already gone (`404`) closes without a notice.
- The open scratch tabs are kept across restarts by the tab store in one entry of their own (`localTabStore`:
  `localStorage` under `boostnote.scratch-tabs`, apart from the `boostnote.tabs:<vault root>` entries), saved
  whenever they change: `ScratchTabsSnapshot`, their ids in strip order and the index of the active one (`-1`: none
  is active). At start-up `Navigation.restore` reopens them after the vault's note tabs (also with no vault open),
  the one that was active active again unless a transition changed the active tab while the scratch list was out;
  ids whose scratch note is gone (not in `GET /api/scratch`) are dropped, without a notice, and the entry is not
  saved until the restore merged it. Vault switches leave them as they are. The e2e tests restart the app on the
  same temp root and profile with `relaunchApp` (`tests/e2e/fixtures.ts`).
- File › New Scratch Note (⌥⌘N, also with no vault open) creates a scratch note (`Navigation.newScratch`, after
  the leave-note gate) and opens it in a new scratch tab, the cursor in the editor. The one `NoteSession` holds it
  (`openScratch`; `note` is then `null`, so the note header and the properties panel do not show): it
  is read through `GET /api/scratch/read` when its tab shows, and its text autosaves as typed through
  `POST /api/scratch/write` like a note's body, so the leave-note gate saves it before another tab shows (a
  failed save keeps the tab, as for notes). A tab whose scratch note is gone (`404`) closes with the notice. A
  vault switch or close leaves an open scratch note in the session as it is. The tab shows a "Scratch" badge and
  the `scratchTitle` of the text as typed: its first heading outside fenced code, else its first non-blank line,
  else "Scratch YYYY-MM-DD HH:mm", with a leading frontmatter block (`---` … `---`/`...`, the fences of
  `parseNoteText`) skipped, so a `# comment` in it is no title.
- A scratch tab offers none of the vault-only features, and a banner above its editor says links to notes,
  images and properties need a vault note: relative `.md` links do nothing (http(s) links still open in the
  browser), a pasted or dropped image is not uploaded (`NoteSession.saveAsset` refuses it with the
  images-need-a-vault-note notice), the note header (rename, properties, pin, star, the note menu with reveal,
  export, move and delete) does not show, and Toggle Properties (⇧⌘P) leaves the properties pane as it is.
  Edit › Find and the live preview work as in notes. No request with a scratch id reaches a vault route other than
  the save below.
- The banner's "Save to vault…" (`WorkspaceModel.saveScratchToVault`; disabled with no vault open, the reason next
  to it) saves the typed text first (the leave-note gate, run again under the hold right before the request, so text
  typed while the dialog is open is saved too; a refused save sends nothing), asks for a folder of the open vault in
  the choose dialog of a reader's "Add to vault…" (`folderOptions`, `dropFolder` first), then posts `{ id, folder }` to
  `POST /api/scratch/save`, naming the vault on screen (`?vault=`). Main runs it in `VaultSession`'s vault queue
  (`inVault`) on that vault (`409 NO_VAULT` without one, or once it is closed): the scratch text becomes
  `vault.createNote(folder, scratchTitle, { text })`, read as a note file: a valid frontmatter block is kept byte for
  byte (comments, quoting, order, values, a typed `created`/`updated`); a missing `created`/`updated` line is appended
  after the YAML only when it then parses to the typed mapping plus those keys, so flow mappings and complex, alias or
  null keys stay exactly as typed, without them (no splice, no re-emit); without a block the whole text is the body
  and both are added. A taken name gets ` 2`.
  Then the scratch note is removed (its sidecar first, then its file; one already discarded meanwhile counts as
  removed), and it answers `{ id, workspace? }` (`ScratchSaveResult`): the note id and that vault's lists, the lists
  left out when they cannot be read after the save (the save still stands and the page reads the lists again). When
  the gate's save finds the scratch note gone, its tab closes with the notice and no folder dialog shows. The scratch
  tab becomes the note's tab at its position
  (`Navigation.saveScratch`), active unless the active tab changed while the request was out. A vault switch while
  the folder dialog is open saves nothing (the error notice says so; the folders offered were the vault left's). When
  the vault switched while the request
  was out, the note is in the vault left: its lists are not shown, the scratch tab closes and the notice says where
  the note went.
  When the note cannot be created (a folder gone meanwhile) the scratch note and its tab stay and the notice says
  why; when removing the scratch note fails after the note was written, the note stays and so does the scratch note.
- The scratch list (`ScratchList`, from `WorkspaceModel.scratchNotes`: `GET /api/scratch`, newest updated first)
  shows the kept scratch notes in a "Scratch" section of the sidebar while a vault is open, on the welcome
  screen while none is, and in a narrow panel beside the editor pane while none is and tabs are open. Each row shows
  the scratch note's `scratchTitle` (the open one's follows its text as typed) and reopens it (`openScratch`: its
  tab is activated, or opened after the active tab), with "Save to vault…" (the banner's action; disabled with no
  vault, the reason above the list; the new note opens: in a new tab when the scratch note had none, else in its tab,
  active, unless the active tab changed while the save was out) and Discard (`discardScratch`: asks first when the
  confirmDelete preference is on, lets a save of the open scratch note's text still out end, deletes the scratch note
  through `POST /api/scratch/discard`, then closes its tab when open; a failed delete keeps both, with the notice;
  disabled, and `discardScratch` does nothing, while that scratch note's Save to vault is in flight). The
  list is read again (`refreshScratch`) after the tab restore, New Scratch Note, a scratch tab closed (a blank one
  is deleted), a reopen of one gone, Save to vault and Discard; the open scratch note's row takes the title and time
  of its last save (also over a listing read before it), keeping the list newest updated first.

### Properties panel

Toggle with ⇧⌘P (View > Toggle Properties) or the ⓘ button. It edits the open note's frontmatter:
tags as chips (Enter/comma adds, Backspace removes the last, autocomplete from the vault's tags via a
`<datalist>`), starred, created/updated read-only, and every other key by type (text, number,
checkbox, `YYYY-MM-DD` date, list of scalars as comma-separated text); keys can be renamed, removed
and added. Mappings and nested lists are shown read-only with a note; frontmatter that is not valid
YAML stays in the body (the panel says so). Each committed change is one `POST /api/notes/save`
with the whole `frontmatter`; the server keeps the original YAML of keys sent back unchanged and
the vault splices changed keys in place. A renamed key is rewritten after the others (the vault
treats it as remove + add). The saved summary updates the sidebar's tag and starred counts.

### Pinned notes

Frontmatter `pinned: true` (the legacy importer already writes it for `isPinned`). Pinned notes come
first in every note list (folder, tag, Starred, All notes, search results); inside each group the
chosen sort, or the search rank, still applies. Pin or unpin with the 📌 button in the editor header,
the Pinned checkbox in the properties panel, or Pin/Unpin in a note's context menu. The open note
changes through its session (unsaved typing is kept); another note is read and saved by hash
(`toggleFlag` in `model.ts`, shared with starring). The list row shows ★ and 📌 at the right end, so
titles stay aligned. CLI `list --pinned`, MCP `list_notes { pinned }`, `set-props pinned=true`.

### Preferences and settings

⌘, (app menu "Settings…" on macOS, File > Preferences… elsewhere) opens a modal; every change is
saved and applied immediately through `POST /api/preferences` (any subset of `UiPreferences`,
validated field by field: unknown keys or bad values are `400`). `GET /api/preferences` and the page's
SSR props carry `{ ui, hotkeyRegistered, captureHotkeyRegistered, update }`.

| Preference | Effect |
| --- | --- |
| `theme` `system`/`light`/`dark` | main sets `nativeTheme.themeSource`, which drives the renderer's `prefers-color-scheme`: `base.css` and the editor (`setTheme`, mermaid `dark`) switch without a reload |
| `editorFont`, `fontSize`, `lineWidth` (`0` = full width) | `--editor-font`, `--editor-font-size`, `--editor-max-width` on the workspace root |
| `tableWidth` (`line` default, `full`, or 400–2000 px) | `--table-max-width` on the workspace root: the line width for `line`, `none` for `full`, the larger of the px value and the line width for px, `none` whenever `lineWidth` is `0`. Top-level tables in the reader pane and the live preview use it instead of the line width (shrink-to-fit, centred, within the pane); tables in lists or blockquotes keep their container's width; export and print are unchanged |
| `spellcheck` | `session.defaultSession.setSpellCheckerEnabled`; while on, right-clicking a misspelled word in an editable field lists spelling suggestions and "Add to Dictionary" in the native context menu (see "Menus and shortcuts") |
| `confirmDelete` | ask before moving notes/folders to the Trash |
| `outsideFile` (`reader` default, `vault`) | "Opening a .md or .mdx outside a vault": Read only (reader tab) or Open its folder as vault (see "Opening `.md` files") |
| `globalHotkey` (default `CommandOrControl+Shift+Space`; `''` = off) | recorded by key capture; main registers it with `globalShortcut.register` before storing it. If the OS refuses (another app has it) the route answers `409 HOTKEY_UNAVAILABLE`, the previous hotkey stays registered and nothing is stored. The hotkey hides the app when it is focused, else shows and focuses the window |
| `captureHotkey` (default `''` = off) | Quick capture: recorded by key capture and validated like `globalHotkey` (an accelerator or `''`). The rule against equal hotkeys covers only set accelerators: a nonempty `captureHotkey` that presses the same keys as the current or patched `globalHotkey`, or a nonempty `globalHotkey` that presses the same keys as the current or patched `captureHotkey` (aliases such as `CommandOrControl`/`Command`, `Esc`/`Escape` or `!`/`Shift+1` count as the same), answers `409 HOTKEY_UNAVAILABLE` before anything is registered, while `''` (off) never clashes, so both hotkeys can be off; if the OS refuses it, nothing is stored and main registers the previous capture hotkey again, when the OS still grants it (`captureHotkeyRegistered` tells). The hotkey shows and focuses the main window (it never hides the app) and then sends the `new-scratch-note` menu event, so a new scratch note opens in the connected page. The event is not queued: when no page is connected (for example the window was closed on macOS and the hotkey has to create a new one) the window shows but no scratch note opens |
| `panes` | sidebar/list widths, sidebar/list collapsed, properties open |

`AppServices.preferences` (`src/main/preferences.ts` in the app, a fake in tests) is the Electron
side; `SettingsStore.ui` normalises the stored section (invalid fields fall back to defaults).

### Menus and shortcuts

Right-clicking an editable field in the main window (the note editor, inputs: Electron's
`params.isEditable`) opens a native context menu that `installEditContextMenu`
(`src/main/context-menu.ts`) pops up from the main window's webContents `context-menu` event. On a
misspelled word with the spellchecker on (`session.isSpellCheckerEnabled()`) it lists up to 5 of
Chromium's `dictionarySuggestions` (each calls `webContents.replaceMisspelling`), or a disabled "No
suggestions" item, then "Add to Dictionary" (`session.addWordToSpellCheckerDictionary`) and a
separator; Cut, Copy, Paste and Select All (roles) always follow. A non-editable target gets no
native menu, so the renderer's note-list and sidebar menus are unchanged; other windows (export)
get none. The spellcheck language is Electron's default (the system checker on macOS).

Every app command is one row of the command table `COMMANDS` in `src/shared/commands.ts` (id, label,
accelerator, whether it needs a vault); `MenuCommand` is derived from it, `src/main/menu.ts` builds
each command item from it, and the renderer reserves its accelerators. Every app shortcut is a native
menu accelerator: File (New Note ⌘N,
New Folder ⇧⌘N, New Scratch Note ⌥⌘N, Open Folder ⌘O, Import, Export ▸ Note as HTML/PDF/Markdown, Folder/Vault as HTML,
Print ⌘P, Reveal ⌥⌘R, Close Tab ⌘W, Reopen Closed Tab ⇧⌘T), Edit (roles,
Find… ⌘F → the editor's search panel), View (Toggle Sidebar ⇧⌘E, Toggle Note List ⇧⌘J, Toggle
Properties ⇧⌘P, Back ⌘[, Forward ⌘], reload/devtools, zoom roles, full screen), Window (Next/Previous
Tab Ctrl+Tab / Ctrl+⇧Tab, Select Tab ⌘1…⌘9), Help (GitHub, these notes, Report an Issue). Items reach
the renderer as SSE `menu` events: `MenuEvent` (also in `src/shared/commands.ts`) is
`{ type: 'menu', command }`, and only `select-tab` carries `index` (0–7, `-1` for the last tab), so
main cannot send one without it. The workspace runs them through `runMenuCommand`
(`src/app/actions/public/workspace/menu-commands.ts`): one handler per command (a row without one
fails `tsc`), and a command whose row says `needsVault` does nothing until a vault is open. Each
item's `id` is its command (Select Tab items are `select-tab-1` … `select-tab-9`), so
`Menu.getApplicationMenu().getMenuItemById(id)` finds it (the e2e tests click items that way). The
renderer binds none of these keys
itself; a capture-phase `keydown` listener only stops their propagation (without `preventDefault`)
so CodeMirror's own bindings (Mod-[ / Mod-] indent, Mod-F) don't act as well. Each shortcut thus fires
exactly once, through the menu. Mouse back/forward buttons and Cmd/Ctrl/middle-click are handled in
the renderer (no menu equivalent).

### Note-list excerpts

`excerptOf` (`src/vault/note.ts`) produces plain text: no leftover frontmatter, fenced code, math
blocks, HTML tags/comments, images, link URLs, footnotes, table pipes or markdown markers; the first
H1 is skipped, whitespace collapsed, at most 160 characters.

## Export and release (phase 6)

### Renderer (`src/markdown`)

Plain Node, no Electron. `renderMarkdown(markdown, { resolveImage, rewriteLink, renderMermaid })`
strips frontmatter and renders with markdown-it: GFM tables, strikethrough, linkify autolinks, task
lists (disabled checkboxes, GitHub's classes), footnotes (`markdown-it-footnote`), GitHub-style
heading ids (deduplicated `-1`, `-2`), math with the editor's rules (`src/shared/markdown-math.ts` mirrors
`src/editor/syntax/math.ts`: `$…$` not before a digit, `$$…$$`, ```` ```math ````) rendered by the
editor's own KaTeX call, and fenced code highlighted server-side with the editor's parsers
(`@codemirror/language-data` + `highlightCode`) and the same tag groups/colours as its highlight style.

Sanitising: markdown-it runs with `html: true`, then `sanitize-html` applies an allow-list (no
scripts, styles, frames, forms, event handlers or `javascript:`; `input` only as a disabled checkbox;
classes limited to the ones the renderer emits; `text-align` the only style). The allow-list is plain
data in `src/shared/html-policy.ts` (`HTML_POLICY`); the browser reads it too, through
`sanitizeHtmlFragment` (`src/editor/render/sanitize.ts`), a DOM walker over an inert `<template>` that
builds a new `DocumentFragment` from the allowed nodes (a parity test holds both sanitizers to the same
output; in the app document a caller passes `idPrefix`, because an element id there becomes a `window`
property). Generated KaTeX, highlighted code and mermaid SVG are inserted *after* sanitising through slot
tokens carrying a per-render random nonce, so a note cannot forge one. Relative image `src`s are resolved
after sanitising too (`resolveImage`, async); relative link `href`s go through `rewriteLink`.

The markdown-it configuration (html, linkify, footnotes, math, task lists, heading ids) lives in
`src/shared/markdown-it.ts` (`createMarkdownIt`, no `node:` imports), so the live preview renders with
the same parser: `renderMarkdownFragment(source, { resolveAssetUrl, idPrefix })`
(`src/editor/render/fragment.ts`, markdown-it served through `remix.json` `allowPackages`) renders a
Markdown string to a `DocumentFragment` through `sanitizeHtmlFragment`, with KaTeX inserted after
sanitising through nonce slot tokens, fenced code other than ```` ```math ```` (mermaid included) as escaped
text in `<pre class="code-block">` without syntax colours, a ```` ```math ```` fence as KaTeX block math as in
the export, relative image `src`s through `resolveAssetUrl` and
relative link `href`s as written. A footnote reference renders against the definitions in that string
alone. A parity test holds it to `renderMarkdown`'s output.

`htmlDocument` wraps the body in a standalone page: inline CSS (the editor's light palette), KaTeX's
stylesheet with its WOFF2 fonts inlined as `data:` URIs (only when the note has math), and a CSP meta
tag that forbids scripts and any fetch except images. `noteToHtml` inlines a note's images
(`vault.assetPath` → `data:` URI); `exportFolderHtml` writes one page per note at the note's
relative path with its `.md` in any case swapped for `.html` (`Plan.MD` → `Plan.html`). A note link
is rewritten only when it resolves (`resolveNoteLink` from the exported note, to the exact id) to a
note in the export, and then points at that note's page, relative to the exported page (`ch3.md/#x`
→ `ch3.html#x`, `sub//../ch3.md` → `ch3.html`); a link to a note outside the exported folder, a link
to a missing id (including an extension-case variant such as `a.md` beside `a.MD`) and a link that
leaves the vault stay as written. It also writes an `index.html` listing (`_contents.html` when the
folder has its own root-level `index.md` in any case or `index.mdx`, which then becomes `index.html` with its stem's case kept, so `INDEX.MD` → `INDEX.html`). A page name clashing,
by `nameKey`, with one already given out, with a folder a note sits in (`a.html/`) or with the
listing's gets ` 2`, ` 3`... in `vault.notes()` order, so case, NFC/NFD and stem twins get
distinct pages (`a.md`, `a.MD` or `a.mdx` → `a.html`, `a 2.html`), each linked from its own note's links; `exportNoteMarkdown` copies the file and its
`<stem>.assets/` (renamed after the new file name, links rewritten); the save dialog offers `<stem>.mdx`
with an `mdx` filter for an `.mdx` note and `<stem>.md` for an `.md` note. MDX-only syntax has no MDX
support: `import`/`export` lines and `{expressions}` render as paragraph text, and the sanitizer drops
component tags such as `<Callout>` but keeps their inner text, in preview and HTML export alike.

### Mermaid, PDF and printing (`src/main/export.ts`)

Mermaid needs a DOM to measure text. Main lazily opens a hidden, sandboxed window on
`boost://app/export/mermaid`, whose only script (`public/mermaid-renderer.ts`) exposes
`window.boostRenderMermaid(source)` built on the editor's `renderMermaid` (`securityLevel: 'strict'`,
light theme), and calls it with `executeJavaScript`; errors come back as values and render as an error
box. The window closes after a minute idle. PDF: the finished document is written to a temp file,
loaded into a hidden window, `document.fonts.ready` is awaited, then `webContents.printToPDF` (A4,
backgrounds). Print (⌘P) does the same with `webContents.print`, i.e. the system print dialog. Save
dialogs (`dialog.showSaveDialog`, default folder Documents) and folder pickers run in main; all of
this is `AppServices.exports`, faked in tests. The workspace saves the open note before exporting
and shows "Exported to …"; folder exports create `<name> (HTML)` (or `… 2`) inside the chosen folder
and reveal it. Sidebar folder menus have "Export as HTML…".

### Opening `.md` files

`electron-builder.yml` declares `.md` and `.mdx` file associations (`mimeType: text/markdown`, role
Editor, rank Alternate). macOS
delivers files through `open-file` (also before `ready`), Windows/Linux through argv (first launch)
or `second-instance` argv. Main queues the file (`VaultSession.requestOpen`) and pushes SSE
`open-request`; the workspace takes requests (`POST /api/open-request`) until the queue is empty,
after hydrating and on that event. `takeOpenRequest` resolves the file's real path and drops files
that are gone or are no note file (`.md` in any case, or lowercase `.mdx`). A file inside the open vault, else inside a recent vault
(roots compared as real paths), is that vault's note (`work/plan.md` for a subfolder): the workspace
saves the open note, switches vaults when needed, and opens the note in a new tab (or its existing
tab). Any other file (outside every known vault, in a hidden or `*.assets` folder of one, or named
so it can be no note: a dot-name) opens read-only in a **reader
tab** and no vault is opened, so Recent and `lastVault` stay as they were. The preference "Opening a
.md or .mdx outside a vault" (`ui.outsideFile`: `reader`, the default, or `vault` = "Open its folder as
vault") changes only that case: with `vault` the file is a note of its own folder opened as the
vault, as before reader tabs existed, unless its name can be no note (a dot-name), which still
opens read-only. A request made before the window exists is therefore not lost,
and a second quick request does not replace the first.

Reader tabs: main keeps a `ReaderGrants` ticket per outside file (`src/app/reader-grants.ts`; the same
real path gets the same live ticket, so opening it again activates its tab). The page only gets
`{ kind: 'external', ticket, name }` with the base name, never a path; a ticket is 48 random hex
characters and says nothing about the file. `GET /api/reader/:ticket` reads the file again each time
and answers `{ name, body, frontmatter, html }`; main renders `html` with `src/markdown/render.ts` (it
needs Node, so the page cannot). Mermaid fences stay code blocks there; the reader pane replaces them
with diagrams rendered in the page by the editor's `renderMermaid`, in the page's colour scheme (a
diagram that fails keeps its code block). A ticket is bound to the granted real path: each read opens it
without following a symlink (`O_NOFOLLOW | O_NONBLOCK`), requires a regular file, reads from that
handle, and then requires that `realpath` is still the granted path and that `lstat` of the path is a
regular file with the handle's device and inode; otherwise it answers `404` (base name only). So a
symlink at the file or a parent folder (even one swapped back before the check), a FIFO or a device
is refused, while another regular file renamed over it (an editor's atomic save) reads under the
same ticket. Not detected: a process running as the same user that flips a parent folder to a
symlink again between the after-read `realpath` and `lstat` checks; this race is accepted (no native
`openat` helper).
Relative images in `html` point at `GET /reader-assets/:ticket?src=`, which follows the import's
`resolveLink` rules against the file's folder (real path a regular file inside that folder, so `../`
and symlink escapes are refused) and reads with the same checks. Reader assets are images only, with
no dot-files: the link as written and its real path (symlinks resolved) must both end in an image
extension (png, jpg, jpeg, gif, webp, svg, avif, bmp, ico; any case) and have no dot-file or
dot-folder below the file's folder (`assetRefusal` in `src/app/reader-grants.ts`, the one rule for
this route and for "Add to vault…"). Refused sources answer `404` with no path. In the
reader, http(s) links open in the browser; relative `.md` and wiki links are inert.
`POST /api/reader/:ticket/close` revokes the ticket when the tab closes; afterwards, and for unknown
tickets, all these routes answer `404`. The banner's "Open folder as vault" posts
`POST /api/reader/:ticket/open-folder` (the ticket only): main opens the granted file's folder as the
vault (into Recent and `lastVault`), revokes the ticket and answers `{ id, workspace }`; the reader
tab becomes that note's tab at its position. It runs in the vault queue
(`VaultSession.openReaderFolder`), as is closing a reader (`VaultSession.closeReader`): a close that
came first opens nothing (`404`), one that comes after finds the ticket revoked (`404`), and the page
ignores Close on a reader whose open-folder is in flight. A name that can be no note (a dot-name)
answers `400` naming only the base name, and the reader stays. The file is checked
as a read checks it, and the loaded vault's real root must be the granted file's folder, so a parent
swapped for a symlink (also while the folder loads) answers `404` and opens nothing. The page runs
the reader's switch through the same queue as the open-request drain (`WorkspaceModel.#inOpenOrder`),
so a click while a drain switches vaults waits for it and the page never asks one vault for another
vault's note.

"Add to vault…" (disabled without an open vault, with the reason next to it) asks in the page for a
folder of the open vault (`dropFolder` first) and posts `POST /api/reader/:ticket/import { folder }`.
`VaultSession.importReader` runs in the vault queue: it checks the ticket and the open vault, then
`ReaderGrants.importOnce` claims the ticket (a second import while one runs, or after one imported,
is refused), runs `vault.importFiles([file], folder, { read, refuseAsset })` and revokes the ticket
when the import brought in the note. When it imported none (the file is already in that folder, or
skipped) or throws (a bad or missing folder) the ticket stays, so the user can choose another folder;
the page shows "Nothing imported: …" and keeps the reader tab. `refuseAsset`
(`ImportOptions.refuseAsset`) is the reader assets rule above: a link to anything else (`.ssh/id_rsa`,
`notes.txt`, a symlink to a dot-folder) stays as it is and is listed in the report's `unresolved`
(vault id, link and reason); the rest of the import goes on. Drop import keeps its own rules.
`read` (`ImportOptions.read`) is the
reader's identity-checked read: the note must be the granted file and each linked image a file the
rule allows by its real path, read without following symlinks, and the bytes it read are the ones written,
so a file or parent folder swapped for a symlink after the checks fails the import instead of
copying another file. The workspace in the answer is read in the same queue turn. The page saves the
open note before the request (a refused save sends nothing), shows the drop import's notice
(`#reportImport`, shared with drops) and, when a note came in, turns the reader tab into the new
note's tab at its position: switching to it when the reader is still the active tab, else keeping
the tab the user moved to meanwhile (its note is not saved for this), so the revoked reader tab
never stays. The whole page action, the folder choice included, runs through
`#inOpenOrder`: clicked while a drain switches vaults, it asks for a folder of the vault the drain
left open, and a drain that starts meanwhile waits for it. In
`Tabs` a tab is a note tab, a reader tab or a scratch tab (see "Tabs"): reader tabs are never saved to
`localStorage`, have no back/forward trail, are skipped by rebase/forget, stay open when the vault switches or
closes, and are, with scratch tabs, the only tabs while no vault is open. Grants live in memory, so reader tabs
are gone after a restart.

### Scratch notes

A scratch note is a note outside any vault, for quick capture (File › New Scratch Note ⌥⌘N or the
`captureHotkey`). Main's `ScratchStore` (`AppServices.scratch`) keeps each one as
`<userData>/scratch/<id>.md`, the text as typed (no frontmatter split, last write wins), with its creation time
in a sidecar `<id>.json` (`{ created }`). The id is opaque: 32 random lowercase hex characters. The
`/api/scratch…` routes (`GET /api/scratch` the list, `POST /api/scratch/create`, `GET /api/scratch/read?id=`,
`POST /api/scratch/write`, `POST /api/scratch/discard`, `POST /api/scratch/save`) name a scratch note only by
that id and never take or return the path of its file under `<userData>/scratch`; they answer `404 NOT_FOUND` for
an id of another form or a missing note (`400 BAD_REQUEST` when the id is missing or not a string), write
atomically and need no open vault (except Save to vault). Save to vault also takes a `folder` of the vault named
by `?vault=` and answers `{ id, workspace }` with that vault's lists, or `{ id }` alone when the lists cannot be read
after the save (the save still stands and the page reads the lists again); a scratch note discarded meanwhile counts
as removed. It runs in `VaultSession`'s vault queue,
creates the note in the chosen folder of the vault the request names with `?vault=` (the vault the page shows;
`409 NO_VAULT` when `?vault=` is missing or that vault is no longer open, even if another vault is open) and then
removes the scratch note; a failed create keeps the scratch note. Closing a scratch tab
whose text is empty or whitespace only deletes the scratch note; one with text is kept and shows in the scratch
list (sidebar "Scratch" section with a vault open, the welcome screen, or a panel beside the editor while tabs
are open with no vault), where each row reopens, saves to the vault or discards it (see "Tabs"). Scratch notes
live outside every vault: `openVault` refuses (`ScratchOverlapError`, `NOT_A_VAULT`) a folder that is
`<userData>/scratch` or lies inside it. A vault that holds it (a home folder on macOS or Windows) opens and leaves it
out: its scan and watcher skip it, no note or asset path resolves into it, no folder or note assets folder holding it
can be moved, renamed, trashed or restored, and emptying the trash keeps it. The app (`VaultSession`'s
`exclude`) and the CLI and the MCP server (see "CLI and MCP"; `runCli` passes the app's `<userData>/scratch`) all
apply it, so none of them can reach scratch notes.

### End-to-end tests (`tests/e2e`, `pnpm test:e2e`)

Playwright `_electron` launches the app from source with a temp vault and `--user-data-dir` profile
(settings preset with `lastVault` and the global hotkey off) and waits for the SSE connection before
sending menu commands. Native dialogs are answered by replacing `dialog.showSaveDialog` /
`showOpenDialog` in main via `electronApp.evaluate`; native context menus are captured the same way
(`captureContextMenus` in `tests/e2e/fixtures.ts` replaces `Menu.prototype.popup`, records each menu
and clicks its items). On macOS the window opens inactive and can never
become the key window (`tests/e2e/background-windows.cjs`, preloaded with `-r`), and the page gets
CDP focus emulation (Playwright skips it for Electron): key presses made in other apps while the
suite runs used to land in a test (`eWeekly plan`, arrow keys moving the note list). `globalShortcut`
registers with a fake OS (`tests/e2e/global-shortcuts.cjs`, also `-r`): `pressGlobalShortcut` runs the
callback registered for an accelerator and `takeGlobalShortcut` makes one refused. Covered: a note
renders mermaid SVG and KaTeX (fully rendered while unfocused); typing is saved to disk; an external
write live-reloads; tabs survive a reload; importing the legacy fixture storage through the dialog;
HTML export contains mermaid `<svg>` and KaTeX markup (and is screenshotted in a window); PDF export;
a `.md` passed on argv and via `open-file`; no CSP violation in the main window (startup, a Mermaid
and KaTeX note, editing, the reader) or the hidden Mermaid renderer, recorded from the start of each
window's load by a session preload (`tests/e2e/csp-violations-preload.cjs`, registered by `tests/e2e/csp-violations.cjs`);
spelling replacement (`tests/e2e/spelling.spec.ts`): a misspelled word typed in the editor and
right-clicked (Chromium's real `context-menu` event) gets the native spelling menu, its first
suggestion replaces the word in the editor and on disk (`webContents.replaceMisspelling` reaches
CodeMirror as an input change), and ⌘Z / Ctrl+Z restores the word; a right-click on a note-list row
opens the renderer's note menu and pops up no native menu (`tests/e2e/layout.spec.ts`).
Chromium marks words only with a spellcheck dictionary: where it marks none (Windows or Linux
without one) the spelling test skips with a reason naming the platform, and the replacement is
checked by hand there: `pnpm build`, then `pnpm dev --user-data-dir="$(mktemp -d)"` (pnpm forwards
the flag to `electron .`; the fresh profile keeps your own settings and vaults out of it, and the
app stays open until you quit), open a
scratch copy of `tests/fixtures/sample-vault` as the vault, type a misspelled word
followed by a space in a note, right-click it, choose a suggestion, check the note file on disk
holds it, press Ctrl+Z and check the word is back. On macOS the test always runs. `pnpm test` stays unit-only
(Vitest excludes `tests/e2e`). A Biome Grit plugin (`tests/e2e/rules.grit`, loaded by a `biome.json`
override on `tests/e2e/**`) makes `pnpm check` reject `getComputedStyle` (use
`expect(locator).toHaveCSS`) and parent traversal with `locator('..')` in any quoting, `xpath=..` or
with extra arguments (use a role, accessible name or `data-*` hook); `tests/lint/e2e-rules.test.ts`
tests the rule.
Tests run in parallel, also within a file (`fullyParallel`; 4 workers locally, 2 in CI): each test
owns its app, temp vault, profile and HOME. Two tests must never write the same path (each
`/tmp/boost-phase6` artifact belongs to one test).
The app runs with `BOOSTNOTE_ASSET_WATCH=0`, which turns off the development asset watcher
(`src/app/assets.ts`): it holds a file watcher for every browser source and dependency file (about
2,500), and with them a quit took about 3.5 s (median, Playwright close to process exit); without
them it takes about 0.2 s.

### Packaging and release

`pnpm dist` on macOS (arm64) builds `Boostnote-<version>-arm64.dmg` and `-mac.zip`; the app from the
dmg launches (`app.isPackaged`), renders mermaid/KaTeX and exports PDF/HTML (phase 6 smoke run).
No asar (see Toolchain). App id `io.boostnote.app`, product name Boostnote, existing icons from
`resources/`. Local builds may pick up unrelated signing identities from the keychain; set
`CSC_IDENTITY_AUTO_DISCOVERY=false` for an unsigned build. On `v*` tags CI builds macOS, Windows and
Linux installers on their own runners (`release` job) and attaches them to a draft GitHub release
(`publish` job). Signing is optional: `CSC_LINK`/`CSC_KEY_PASSWORD` secrets enable it, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` notarisation; without them artifacts are unsigned.

## Note names (phase 7)

The file name **is** the note's name (as in Obsidian/Hubble); the first `# H1` is just content.

- **Displayed name** (`noteDisplayName`, `src/shared/vault-ids.ts`): frontmatter `title` when it is a non-empty
  string, else the file name stem. Used by the index (and its search title field), the note list,
  editor header, tabs, trash list and exports (document `<title>`, folder index pages).
- **One sanitiser** (`noteFileName` / `sanitizeFileName`, `src/vault/paths.ts`) for new notes,
  renames, folders and the importer: `/ \ : * ? " < > |` and control characters → `-`, whitespace
  collapsed, leading dots and trailing dots/spaces stripped, a trailing `.assets` dropped, capped at
  120 characters / 200 UTF-8 bytes on a grapheme boundary, Windows device names suffixed with `-`
  (`CON` → `CON-`, `con.txt` → `con-.txt`); empty → `Untitled` (`sanitizeFileName` returns `''`
  so renames can refuse it). Names are unique per folder ignoring case, with ` 2`, ` 3`, …
  (also for moves, trash slots and restores). A note stem counts as taken when a `.md` (any case) or
  `.mdx` note of that stem or its `.assets` folder is in the folder, or any entry with the placed
  note's file name (by `nameKey`; one check, `stemTaken` in `src/vault/names.ts`, for create, move,
  trash, restore, title renames, rename and drop import; only directories named like notes, `a.mdx/`,
  take no stem), so `a.md` and `a.mdx` never overwrite each other (renaming `b.md` to `a` beside
  `a.mdx` is refused with `EXISTS`; a case-only rename stays free, also beside a stem twin: `a.md` →
  `A` beside `a.mdx` gives `A.md`):
  a new note `a` beside `a.mdx` is `a 2.md`, `a.mdx` moved or restored beside `a.md` is `a 2.mdx`, a
  dropped `a.md` is `a 2.md`, and HTML export gives them `a.html` and `a 2.html`. A non-note `a.MDX`
  takes no stem from an `.md` note (a new note `a` beside it is `a.md`), but an `.mdx` note placed
  beside it is `a 2.mdx`, since `a.mdx` and `a.MDX` are one file on a case-insensitive disk.
  `createNote` makes `Untitled.md`, `Untitled 2.md`, … with an
  empty body. Link paths encode space, `#`, `%`, `(`, `)`, `<`, `>`.
- **Extension case:** a note file ends in `.md` of any case or in lowercase `.mdx` (`isNoteFileName`,
  `splitNoteExtension` / `noteStem`, `src/shared/vault-ids.ts`); `.MDX` and `.Mdx` files are no notes. New notes get `.md`; rename, title renames, moves, trash, restore and
  HTML export (`Plan.MD` → `Plan.html`) follow the note's own extension (`Plan.MD` renamed to Roadmap is `Roadmap.MD`, its `Plan.assets`
  follows), and a typed `.md` of any case or `.mdx` is dropped from a new name (after trimming, so
  `Other.mdx ` too), so a rename never switches a note
  between `.md` and `.mdx` (`doc.mdx` renamed to `Other.mdx` is `Other.mdx`; `doc.md` renamed to `x.mdx` is `x.md`). `x.md` and `x.MD` count as the
  same name. Two note files in one folder are stem twins when their stems are equal by `nameKey` (NFC, lower
  case), whatever their note extensions (`a.md` beside `a.MD` or `A.md` beside `a.md` on case-sensitive
  file systems, or `a.md` beside `a.mdx` anywhere); they share an assets folder only
  when their `<stem>.assets` paths are one directory: always for identical stems (`a.md` beside `a.mdx` or
  `a.MD`), and for stems that differ only in letter case or Unicode normalization (`a.md` beside `A.mdx`) only
  on a case-insensitive or normalizing file system; on a case-sensitive disk each normally keeps its own
  `a.assets` / `A.assets`, which moves with it, unless one resolves to the same directory as the other,
  for example through a symlink. When shared,
  trashing, renaming or moving one leaves the folder for the other and the result says so
  (`assetsLeftBehind: 'work/a.assets'`, kept in the trash entry so `restore` says it too, while the
  folder still exists); rename, move and restore keep the note's links on the folder's real place.
  The title-rename planner treats such a note's own stem as taken (`plan.md` with `# Plan` beside
  `plan.mdx` → `Plan 2.md`, not `Plan.md`). The check only sees twins present now: once one twin was renamed, moved or
  trashed away from the folder, a later rename, move or trash of the other carries the folder and
  the first note's links into it break (an accepted limit).
- **Inline rename:** click the name in the editor header (or focus it and press F2/Enter); Enter or
  blur commits through `POST /api/notes/rename`, Esc cancels, `EXISTS`/`INVALID_PATH` show inline. A
  note whose name comes from a frontmatter `title` edits that key instead (tooltip says so; clearing
  it shows the file name again).
- **Importer:** `<folder>/<noteFileName(title)>.md`; frontmatter `title` only when the file name
  can't spell the legacy title (see MIGRATION.md).
- **Rename Files From Titles…** (File menu; `vault.planTitleRenames()` → `GET /api/notes/title-renames`,
  `vault.applyTitleRenames(plan)` → `POST /api/notes/title-renames/apply`) for vaults imported with
  slug names. A note is eligible only when its stem is `slugify(oldTitle)` (optionally `-N`), where
  `oldTitle` = frontmatter `title` ?? first H1 ?? stem, and `noteFileName(oldTitle)` differs from the
  stem; user-named files (`Craig.md` starting `# 2026-09-18`) are listed as skipped. Originals sort
  before their `-2` duplicates so they keep the plain name. Apply renames each file (assets folder
  and own links follow, as `renameNote`), removes a frontmatter `title` equal to the new stem
  (in-place YAML edit), then rewrites incoming links with the shared pass of Link updates (phase 10),
  without asking (the plan dialog is the confirmation). Renames that no longer apply are reported as
  skipped. The workspace runs the apply through the relocation sequence (`Relocation`, see phase 10
  'Link updates'): the open note is saved first, then tabs rebase old id → new id, and the open note
  takes its text at the new place while the editor keeps cursor, selection and undo. `slugify` survives
  only for this recognition.

## Update notice (phase 8)

Notice only: no electron-updater, no downloads, no installs.

- **Checker** (`src/main/updates.ts`, plain Node): `GET https://api.github.com/repos/adrianbrowning/BoostNote/releases/latest`
  (`Accept: application/vnd.github+json`, `User-Agent: Boostnote/<version>`, 10 s timeout). That endpoint
  returns only the newest published, non-draft, non-prerelease release; `404` (none yet) = `current`.
  `tag_name` (leading `v` stripped) is compared with `app.getVersion()` by semver precedence
  (prerelease < release, build metadata ignored); an invalid version never yields an update. Result:
  `{ status: 'update', version, url } | { status: 'current' } | { status: 'error', message }`.
- **Schedule** (`createUpdater`): only when `app.isPackaged` and `ui.checkUpdates` (default on) — 10 s
  after start, then every 24 h; the last update found is kept in memory and broadcast as SSE
  `update` `{ version, url }`. `POST /api/preferences { checkUpdates }` starts/stops the timer.
  `BOOSTNOTE_UPDATE_URL` (honoured only when not packaged) points the checker at another server and
  enables the schedule — used by smoke tests.
- **Notice:** `GET/POST /api/preferences` return `update` (or `null` when `ui.dismissedUpdate` equals
  its version); the status bar shows it with Download (`/api/open-external`, http(s) only) and ×
  (stores `ui.dismissedUpdate`).
- **Menu:** "Check for Updates…" (id `check-updates`) under About in the macOS app menu, in Help on
  Windows/Linux; works in development too and answers with a native message box (Download/Later,
  up to date with the current version, or the error).
- **Releasing:** bump `version` in `package.json`, commit, tag `vX.Y.Z` and push the tag; CI builds a
  **draft** release — publish it. The notice only sees published releases.

## Link updates (phase 10)

Renaming or moving a note or folder asks each time whether to update links pointing at it (Obsidian
style).

- **Moves** (`LinkMove`, `src/vault/links.ts`): `{ from, to, kind: 'note' | 'folder', assets? }`, ids
  before → after. A note move also covers its `<stem>.assets/` (unless `assets: false`: a
  stem twin such as `a.MD` or `a.mdx` kept it); a folder move is a path-prefix map over every note, asset and subfolder
  under it (`movedId`, `src/shared/vault-ids.ts`, the one prefix rule). The most specific (longest)
  prefix wins. The vault builds them: `renameNote`/`moveNote` return `{ note, moves, assetsLeftBehind? }`
  and `renameFolder`/`moveFolder` `{ folder, moves }` (empty `moves` when nothing moved); the
  `/api/notes/rename|move` and `/api/folders/rename|move` routes send them on, and callers pass them to
  `planLinkUpdates`/`applyLinkUpdates` as they are.
- **Vault:** `planLinkUpdates(moves)` (dry run, writes nothing) and `applyLinkUpdates(moves)` →
  `{ notes: [{ id, title, links }], total }`, run under the vault's mutation queue. One private pass
  (`#rewriteIncomingLinks`, also used by `applyTitleRenames`) resolves every relative link of every
  indexed note (so never `.trash`) against its folder and maps targets through the moves; `#anchor` /
  `?query` kept, `./` kept where the result stays below the note's folder, paths `%20`-encoded, fenced
  code and code spans untouched. Writes are atomic and tracked by hash (no self-events). A moved note
  (or a note inside a moved folder) is skipped for its own move: the move already re-based its links.
- **Moves re-base the moved notes themselves** (no question asked): `renameNote`/`moveNote` re-base the
  note's relative links on its new folder, and links to itself or its assets follow; a folder
  rename/move does the same for every note inside it, so links out of the folder gain/lose `../` and
  links between notes inside it stay valid.
- **Workspace** (`Relocation`, `src/app/actions/public/workspace/relocation.ts`; unit tests in
  `tests/app/relocation.test.ts`, e2e in `tests/e2e/relocation.spec.ts`): every inline rename, Rename…,
  Move to…, drag onto a folder, folder rename/move and title-rename apply runs one sequence:
  1. **Gate:** when the operation moves the open note, or moves the note of an active tab that does not
     show it, which then loads over it (`Navigation.relocationReplaces`; title renames: always), the open note is saved
     first (`Navigation.leave`); when that fails nothing runs and the unsaved-changes notice shows.
  2. **Vault operation**, the open note held (`Navigation.hold`: no edits while it is out).
  3. **The open note follows**, decided when the response arrives (a note opened meanwhile counts): it
     takes the vault's document at its new place (the rename/move route returns it), its rebased links
     included, and the editor keeps cursor, selection and undo (`NoteSession.relocated`, `setDoc` with
     `preserveSelection`). Folder moves and title renames have no document to return: the note follows
     to its new place at once (`NoteSession.retarget`) and is read again there after the tabs followed,
     so a relocation that lands meanwhile maps it on from there (each in the order the vault answered).
     Tabs, trails and the view (selected and expanded folders) follow; an active tab that does not show
     its note (its read was out as the move landed, or failed) loads at its new place.
  4. **Refresh** of the lists, then the notice as before (twin-assets warning, "Moved to X"). When the
     vault succeeded but the refresh, the read of step 3 or saving the tabs failed, it still counts: the title-rename
     dialog keeps its report, and the notice adds "Could not refresh: …".
  5. **Ask:** `POST /api/links/plan` with the `moves` the route returned (the app asks first, so plan and
     apply stay two steps); with `total > 0` "Update links? N links in M notes point to “old name”." with
     the notes listed (scrolls past eight). Questions queue: one at a time, in the order the relocations
     landed, none dropped (another dialog opened over one parks it until that dialog closes).
  6. **Apply** on **Update links** (focused, Enter): the gate again (nothing is rewritten when the open
     note cannot be saved), `POST /api/links/apply` with the open note held, the open note takes its
     rewritten text like step 3, the lists refresh and "Updated N links" shows (plus "Could not refresh"
     as in step 4). **Don’t update** (Esc) writes nothing. With nothing to update no dialog appears.
  A relocation that returns after a vault switch does nothing more: no rebase, refresh, notice or question
  (they would reach the other vault); a vault switch answers an "Update links?" question of the vault left
  (showing or parked) with Don’t update, and that question's result or failure shows nowhere. List
  refreshes show in the order they started (`WorkspaceModel.refresh`): lists that return once those of a
  later request showed (a later refresh, a reader import, a vault closed or forgotten) are dropped, and a
  later refresh that fails drops nothing. Of the reads of the open note only the latest one taken out is
  taken, and none when it fails (`NoteSession.readTicket`), a relocation's re-read and a live reload's read
  alike; a read is also dropped once the note took a document, state or place after it was taken out (a
  relocation's document or new place, opening or Load theirs, a save that worked, a save's conflict or
  removal). An image pasted, dropped or picked while the open note moves is saved again for its new
  place, so its link fits: when the
  save returns (`NoteSession.saveAsset`; an upload that reaches the vault once the note left is refused with
  `404`, so no assets folder, nor the old folder, is made there) and right before the insert
  (`EditorHost.assetPlace`, `insertSavedImages`). While the open note is removed (deleted or moved outside
  the app) an image is refused with a notice to save the user's copy first; any image that cannot be saved
  shows its error as a notice (`WorkspaceModel.saveAsset`).

## CLI and MCP (phase 11)

`boostnote` gives scripts and AI agents read + write access to a vault without the app. Nothing is
deleted for good: `trash` moves a note to `.trash/` (restorable), there is no empty-trash command.

- **One command layer** (`src/cli/commands.ts`, plain Node): each operation takes an open `Vault`
  (`openVault`, no watcher) and returns plain JSON data; errors are `CommandError`s (`USAGE`,
  `NOT_FOUND`, `CONFLICT`, `AMBIGUOUS`, `INVALID`, `EXISTS`) mapped from `VaultError`. Both the CLI
  (`src/cli/main.ts`, `runCli(argv, io)`) and the MCP server (`src/cli/mcp.ts`, `createMcpServer(vault)`)
  call it, so they behave alike and `boostnote --json` prints exactly what the MCP tools return.
- **Operations:** `list` (folder, `--recursive`, tag, starred, pinned, sort, limit), `search` (the index's
  `search`; id, title, excerpt, score), `read` (document with frontmatter, body and `hash`; `--raw`
  the file), `create`, `write` (body only, frontmatter kept), `append`, `set-props` / MCP
  `update_properties { set, remove }` (`writeNote` with the edited frontmatter, so YAML of keys not
  named keeps its bytes; `created` is always kept by the vault), `rename` / `move` (one locked vault
  step: `Vault.renameNote`/`moveNote` with `links: 'apply'` moves the note and rewrites the other
  notes' links to it in the same `#exclusive` section, so no write lands in between;
  `--no-update-links` passes `links: 'plan'` and reports that count instead), `trash`, `restore`,
  `tags`, `folders`, `tasks` (the app's `taskProgress`). All writes go through the vault (atomic,
  traversal-safe, serialised).
- **Conflicts:** `write --base-hash` passes `baseHash` to `writeNote` (checked on entry and just
  before the rename); `append`/`set-props` (and MCP `append_to_note`/`update_properties`) go through
  `Vault.editNote(id, baseHash, edit)`, which reads once, checks `--base-hash` against that read,
  edits it and saves against its hash; adapters never compare hashes themselves. A mismatch is
  `CONFLICT` (exit 3) with the current hash in the details.
- **Ids:** vault-relative POSIX paths, `.md` optional; else a bare name matching one note's file stem
  or title (exact, then case-insensitive). Several matches → `AMBIGUOUS` listing them (exit 1).
- **Vault selection** (`src/cli/vault-dir.ts`): `--vault`, else `$BOOSTNOTE_VAULT`, else `lastVault`
  from `<appData>/Boostnote Modern/settings.json` (read with the app's `SettingsStore`, never written;
  appData resolved per platform like Electron does). None → usage error.
- **Arguments:** a small parser instead of `util.parseArgs`, so markdown such as `- [ ] task` is an
  argument and `--body "- item"` works. Bodies come from `--body` or piped stdin; stdin is read only
  when it is a pipe or a file (never blocks on a terminal). Exit codes: 0 ok, 1 error, 2 usage,
  3 conflict, 4 not found.
- **MCP** (`@modelcontextprotocol/sdk` 1.x, `McpServer` + stdio): 14 tools mirroring the commands
  with zod input schemas and read-only/destructive annotations; results are the JSON text, errors
  `isError` with `CODE: message` (+ details). Server instructions and the write tools' descriptions
  say to read first and pass `baseHash`. Notes are resources `boostnote://note/{+id}` (id segments
  URI-encoded, `text/markdown`, the raw file). Each call starts with `vault.refresh()` so changes by
  the app, git or an editor are seen. The protocol owns stdout; logs go to stderr.
- **Running it:** `src/cli/index.js` registers `remix/node-tsx` and imports `main.ts`, like
  `src/main/index.js`. Checkout: `pnpm cli …` or `node src/cli/index.js …` (`bin.boostnote` in
  package.json). Packaged: `ELECTRON_RUN_AS_NODE=1 <app binary> <app>/src/cli/index.js …` (asar is
  off, so the sources and `node_modules` are on disk; the RunAsNode fuse is left at its default).
- **Install Command Line Tool…** (id `install-cli`; macOS app menu, Help on Linux;
  `src/cli/install.ts`): writes a `#!/bin/sh` shim that `exec`s the current app binary that way into
  `/usr/local/bin` when writable, else `~/.local/bin` (created). It never replaces a `boostnote` it
  did not write (marker comment) and reports whether the folder is on the login shell's PATH (Dock
  apps get a minimal `PATH`, so it asks `$SHELL -ilc`). Rerun it after moving the app. Windows
  ("Command Line Tool…") shows the PowerShell/cmd command instead.
- **With the app running:** CLI/MCP writes are external writes to the app: its watcher reloads the
  open note (clean) or shows the conflict bar (dirty). Nothing new was needed.

## Drop import (phase 12)

Drag `.md`/`.markdown`/`.mdx` files and folders from Finder/Explorer onto the window to **copy** them into
the vault. The originals are only read: never moved, renamed or changed.

- **Targets** (`src/app/actions/public/workspace/drop-import.ts`, `sidebar.tsx`): a sidebar folder
  row takes the drop for that folder (highlighted on dragover, like note/folder drags); anywhere else
  (note list, editor, empty state) uses the folder selected in the sidebar, else the vault root. Only
  drags carrying OS files (`dataTransfer.types` has `Files`) are handled; note → folder, folder →
  folder and tab drags are untouched. A window-level capture-phase `drop` listener runs before
  CodeMirror, so a `.md` dropped on the editor is imported rather than pasted as text; a drop of
  nothing but images onto the editor is left to the editor (stored as assets of the open note, as
  before). No vault open → "Open a vault first".
- **Paths: the one preload** (`src/main/preload.cjs`). Folder drops and the images next to a dropped
  note need real file-system paths. A sandboxed, context-isolated renderer cannot read them from a
  `File` (`File.path` is gone since Electron 32), and `webUtils.getPathForFile` exists only on the
  preload side, so there is no way to do this through the router. The preload (CommonJS, as
  sandboxed preloads must be) exposes exactly `window.boostnote.grantDroppedFiles(files)` and
  nothing else; `sandbox`, `contextIsolation` and `nodeIntegration: false` stay as they were.
- **Drop tickets, not paths.** The preload sends the paths over IPC (`drop:grant`) straight to
  main, which accepts them only from the app window's main frame on `boost://app/`, stores them as
  a one-time ticket (60 s, `src/app/drop-grants.ts`) and returns `{ ticket, count }`. The page then
  posts `POST /api/import-files { ticket, folder }`. Page script therefore never names a path:
  it can only get tickets for `File`s that carry a path, which come from the user (a drop, a file
  picker or a paste of copied files); `new File(...)` has none. Unknown, used or expired tickets
  get `403`.
- **Route checks** (`readImportPaths` in the API controller), on the ticket's paths: 1–200 paths,
  each an absolute string without NUL that exists and is a regular file or a directory; then
  `vault.importFiles(paths, folder)` (the folder id is validated by the vault). Reply `201` with
  the report.
- **`Vault.importFiles(sources, folder, limits?)`** (`src/vault/import-files.ts` plans, `vault.ts`
  writes; under `#exclusive`, atomic writes, `#track`ed so no self-events). Planning reads everything
  first and writes nothing, so a refused import (over 2000 files or 512 MB: `TOO_LARGE`, `413`)
  leaves no partial copy.
  - Names: `noteFileName(stem)`, made unique (` 2`, ` 3`…) by `stemTaken` (`src/vault/names.ts`): no
    `.md` (any case) or `.mdx` note of that stem and no `<stem>.assets` folder in the target folder,
    compared by `nameKey`, so a dropped `a.md` beside `a.mdx` becomes `a 2.md`; `.md`/`.markdown` in any case become
    `.md`, a lowercase `.mdx` stays `.mdx` (a link to it from another imported note is rewritten to its
    new id) and a `.MDX` file is skipped as not Markdown. A folder becomes a new folder of the same
    (sanitised, unique) name with its Markdown files in their sub-folders; dot-entries and `*.assets`
    folders are not walked, symlinks are skipped, folders without notes are not created.
  - Content: the source's bytes, frontmatter included; no frontmatter is added. The file's mtime
    (and atime) are copied from the source. Only rewritten links change the text (frontmatter
    untouched, the body via `rewriteRelativeLinks`, so code spans/blocks are skipped and `%20`,
    `<dest>`, `./`, `../`, `#fragment` work as for link updates).
  - Links: a relative link (markdown or `src`/`href`) to another note of the same drop → its new
    path; to an existing file under what was dropped (the file's folder for a dropped file, the
    dropped folder for a folder) that is not a note file (`.md`/`.markdown` in any case, or
    lowercase `.mdx`) → copied to `<stem>.assets/<sha256-12>.<ext>`
    (same naming as `saveAsset`) and linked as `./<stem>.assets/…`. Web links, absolute paths,
    missing files, files outside the drop and `.md`/`.markdown`/`.mdx` files not in the drop stay as written and are
    listed in `report.unresolved`.
  - Skips (`report.skipped`): non-Markdown files (unless a note linked to them), missing paths, a
    source directly in the target folder ("already in …", nothing written: dropping a vault note on
    its own folder is a no-op; onto another folder it is copied like any file), a folder containing
    the target.
- **After the import** (`WorkspaceModel.importDropped`): lists refresh; a single dropped file that
  became one note opens in a new tab; the notice says "Imported N notes into <folder> (M images
  copied, K skipped)" and lists skips and links left alone (a notice with details stays until
  dismissed).
- **Tests:** `tests/vault/import-files.test.ts` (names, bytes, mtime, assets, links, folders, skips,
  no-op, limits, nothing written outside the vault), route checks in `tests/app/api.test.ts`,
  `tests/e2e/drop.spec.ts`. Playwright cannot perform an OS drag, so the e2e tests put real `File`s
  from a file input (`setInputFiles`) into a `DataTransfer` and dispatch `dragover`/`drop`: the real
  handler, the real preload (`webUtils.getPathForFile` returns the files' paths) and the real route
  run. A folder cannot be put in a file input, so folder drops are covered by the vault/route tests
  and the manual smoke run, not by e2e.

## omp vault memory

`integrations/omp/` is an omp extension package (`package.json` `omp.extensions`; omp also finds its
`skills/` and `.mcp.json`) that makes a dedicated vault the agent's long-term memory. Installed from a
checkout with `omp plugin link`; not in the packaged app (`electron-builder.yml` ships `src/` only).

- **Layout:** `global/MEMORY.md` (every project) and `projects/<slug>/MEMORY.md`; longer topics are
  notes beside them, linked from `MEMORY.md`. `<slug>` is the lowercased name of the folder holding
  the git directory from `git rev-parse --git-common-dir` (`repo/.git` → `repo`, bare `repo.git` →
  `repo`), so all worktrees of one repository share it; outside git, the working folder's name.
- **Reading:** `before_agent_start` returns one hidden `custom_message` (`boostnote-vault-memory`,
  attribution `agent`) with both notes, frontmatter stripped, 12,000 characters each at most. The
  message is persisted in the session; the handler skips when the branch already has one, so resume
  and `--continue` do not load it again. Memory edits made during a session show from the next one.
- **Writing:** the agent uses the existing MCP tools (`read_note`, then `append_to_note` /
  `write_note` with `baseHash`, `create_note` for a new `MEMORY.md`); the `vault-memory` skill says
  what is worth keeping. No new CLI/MCP operation was needed.
- **Wiring:** omp expands `${VAR}` in `.mcp.json` after extension modules load, but not nested
  defaults (`${A:-${B}}` comes out broken). So `.mcp.json` names plain `${BOOSTNOTE_CLI}` and
  `${BOOSTNOTE_MEMORY_VAULT}`, and the extension sets them at module load when the shell has not
  (this checkout's `src/cli/index.js`, `~/AgentMemory`), and creates `global/` because the MCP server
  refuses a missing vault folder. Never `$BOOSTNOTE_VAULT` or `lastVault`: those are the user's notes.

## Phases (stack bottom → top)

1. `modernise/01-foundation` — toolchain, Electron 45 shell, `boost://` → Remix router,
   server-rendered document + one hydrated client entry, SSE `/events` hub, menu skeleton,
   electron-builder, CI, Biome, Vitest; legacy code deleted.
2. `modernise/02-vault` — `src/vault` + `src/migrate` (+ `pnpm migrate <legacyStorageDir> <targetVaultDir>`),
   `docs/modernisation/MIGRATION.md`, unit tests with legacy fixtures.
3. `modernise/03-editor` — CM6 live preview: hidden markers, widgets (images, checkbox, hr, tables,
   KaTeX, lazy mermaid), fenced-code highlighting, slash commands, markdown shortcuts, image paste/drop,
   HTML paste → markdown.
4. `modernise/04-workspace` — open/switch vault, sidebar, note list (sort/filter/search), editor
   integration with autosave and live reload, note/folder CRUD with trash, in-app importer.
5. `modernise/05-tabs-properties` — tabs with per-tab history, properties panel, preferences, native
   menus + shortcuts, global show/hide hotkey.
6. `modernise/06-export-release` — export renderer, HTML/PDF/Markdown export (notes, folders, vault),
   print, `.md` file associations, unfocused fully rendered editor, Playwright smoke tests, packaging
   verification and tag releases, README/contributing rewrite.
7. `modernise/07-note-names` — the file name is the note's name: shared file-name sanitiser, inline
   rename in the editor header, readable importer names, File › Rename Files From Titles….
8. `modernise/08-update-notice` — release check and status-bar update notice.
9. `modernise/09-rename-tasks` — inline-rename typing fix, import dialog fix, task progress bar.
10. `modernise/10-link-updates` — ask-each-time link updates after renaming/moving notes and folders.
11. `modernise/11-cli-mcp` — `boostnote` command line and MCP server over the vault, Install Command
    Line Tool… menu item.
12. `modernise/12-drop-import` — drag and drop `.md` files and folders into the vault (copies, with
    linked images and links between dropped notes), the one-function preload.

## Remix notes

Remix 3 gotchas in this setup (routing over `boost://`, startup deadlocks, SSR of client entries,
styles and CSP, the asset server, controlled inputs, testing) are in
[`REMIX-NOTES.md`](REMIX-NOTES.md).

## Vault notes

`src/vault` (public entry `src/vault/index.ts`) is plain Node, no Electron. Things consumers need to know:

- **Shared rules:** vault-id, note-name and link rules that the renderer needs too (`parentOf`,
  `lastSegment`, `isNoteFileName`, `noteStem`, `joinId`, `noteDisplayName`, `safeDecode`, `linkPath`,
  `isRelativeLink`, `normalizeLinkPath`, `resolveLinkPath`, `relativeId`, `resolveNoteLink`) live in `src/shared/vault-ids.ts`, beside `src/vault`. It has
  no `node:` imports (a Biome `noNodejsModules` override on `src/shared/**` enforces it) and
  `remix.json` `allowFiles` serves it to the page. A note file ends in `.md` in any letter case or in
  lowercase `.mdx` and has a stem: `noteStem('B.MD')` is `B`, `noteStem('doc.mdx')` is `doc` (`.MDX`
  files are not notes), and a link to `B.MD` opens the note `B.MD` (exact id, no case
  folding). New notes are written with a lowercase `.md`. The `NoteMeta` list shape and
  its `toMeta` projection live there too: the vault index, the `/api` note lists and the client's
  `NoteSummary` (an alias of `NoteMeta`) all use them.
- **Relative links, one rule** (`isRelativeLink`, used by link rewriting on rename/move/restore, `assetPath`,
  reader assets, export, editor link following and editor images): the path without the raw `?query`/`#fragment` is
  decoded first, then must be non-empty, contain no NUL and not start with a scheme, `/` (absolute, `//`
  protocol-relative) or `\`, so `%2Fetc%2Fx.md` is absolute too. Only a raw `#anchor`/`?query` is
  non-relative; a decoded leading `#` or `?` (`%23ideas.md`) is part of the file name. Link rewriting
  (`normalizeLinkPath`) treats an inner `\` as a separator and resolves `.`/`..`; it re-bases links into
  dot-folders (`.attachments/d.png`) and leaves only a link that climbs above the vault as written.
  Rewritten destinations are percent-encoded again (`#`, `?`, `%`, `<`, `>` also inside `<…>`).
  `resolveLinkPath` (`assetPath`, `resolveNoteLink`) also rejects a hidden segment, checked before `..`
  is resolved (`.trash/../x.png`). `resolveNoteLink` adds the note-file rule; `note.md/#anchor` (as
  copied from GitHub) opens `note.md`.
- **Entry point:** `openVault(root, { watch: true })` returns a `Vault`: `tree()`, `index` (titles, tags,
  starred, `search()`), `readNote`/`writeNote`/`editNote` (read-edit-save for adapters)/`createNote`/`renameNote`/`moveNote`/`deleteNote`,
  `listTrash`/`restore`/`emptyTrash`, folder CRUD + colours/order, `saveAsset`/`assetPath`,
  `planTitleRenames`/`applyTitleRenames` (phase 7). Errors are
  `VaultError` with a `code` (`INVALID_PATH`, `NOT_FOUND`, `EXISTS`, `NOT_A_VAULT`) to map onto HTTP
  statuses. Mutations are serialised per vault.
- **Ids are vault-relative POSIX paths** (`work/todo.md`, folders `work`, root `''`). Ids with `..`, `\`,
  dot-segments or `*.assets` segments are rejected, and every resolved path is checked against symlink
  escapes. Serve note assets only through `vault.assetPath(noteId, href)`.
- **Events (`subscribe`) only report external changes.** The vault remembers the content hash of every
  file it wrote, so its own writes, moves and deletes never come back as `note-changed`; a controller
  that mutates must update the UI itself. `Note.hash` (sha256 of the file) lets the editor detect that a
  file changed under it.
- **Watching:** `fs.watch(recursive)`; a burst of events triggers one full reconcile (stat-first, hash
  on change). macOS FSEvents can drop changes made in the first moments after a watcher starts, so one
  extra reconcile runs a second after `startWatching` (on its own timer, so early events can't cancel
  it); `vault.refresh()` forces one (e.g. on window focus).
- **Frontmatter writes edit the YAML text in place** where the layout allows (a plain block mapping, keys in their
  order): unchanged keys keep their exact bytes (quotes, comments, flow lists); other layouts are re-emitted through
  the YAML document model (comments kept, array-index keys not moved unless the user reordered keys), and as a last
  resort written anew; invalid YAML is treated as body, so nothing is ever lost.
