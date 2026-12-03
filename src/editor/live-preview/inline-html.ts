import { syntaxTree } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common'
import type { Token } from 'markdown-it'

import { HTML_POLICY } from '../../shared/html-policy.ts'
import {
  inlineTexts,
  type NoteDefinitions,
  normalizeReference,
  readDefinitions,
  readInline,
  readsInlineLink,
} from '../render/fragment.ts'
import { perState, perTree } from './memo.ts'
import { selectionTouches } from './selection.ts'

/**
 * The inline HTML spans of the note's top-level paragraphs and headings, in document order (`blockInlineSpans`). A
 * block whose source holds no `<` holds no tag, so it is skipped without a walk of its inline tree. A paragraph whose
 * first line is one start tag ending in `/>` (`SELF_CLOSING_LINE`) is an HTML block to markdown-it, which runs from
 * that line to the first blank line below it (`selfClosingRunEnd`) through every block that lezer starts there (a
 * fence, a heading), so that paragraph and those blocks hold no span whether its construct renders or stays source,
 * and a source-kept one shows its tags as source. A block that starts after that blank line is Markdown to markdown-it
 * again, even when a lezer block ran on through the blank line. A block whose source the pass before also held takes
 * its spans from there (`lastSpans`) when it holds no tag pair, or when the
 * note's link reference and footnote definitions are unchanged, so an edit outside a definition walks only the blocks
 * it changed. Spans and readings come only from the pass just before: a keystroke that changes which blocks the note
 * holds (closing a code fence above paragraphs) walks and reads each block it brings back. The spans depend only on the
 * document and its syntax tree, so they are kept per tree (`perTree`): a selection-only transaction, or the marker
 * plugin after the state field, gets them without a new scan.
 */
export const inlineHtmlSpans: (state: EditorState) => readonly InlineSpan[] = perTree((state) => {
  const spans: InlineSpan[] = []
  freshReadings = 0
  walks = 0
  const readings = new Map<string, BlockReading>()
  const blocks = new Map<string, BlockSpans>()
  const cursor = syntaxTree(state).cursor()
  /** The end of the HTML block markdown-it reads from a self-closing line (`selfClosingRunEnd`), or -1 for none. */
  let runEnd = -1
  if (cursor.firstChild()) {
    do {
      if (cursor.from <= runEnd) continue
      if (!INLINE_HTML_PARENTS[cursor.name]) continue
      const text = state.doc.sliceString(cursor.from, cursor.to)
      if (!text.includes('<')) continue
      // markdown-it reads such a paragraph, and the blocks below it up to a blank line, as an HTML block.
      if (cursor.name === 'Paragraph' && SELF_CLOSING_LINE.test(text.slice(0, text.indexOf('\n') >>> 0))) {
        runEnd = selfClosingRunEnd(state.doc, cursor.from)
        continue
      }
      let held = blocks.get(text) ?? lastSpans.get(text)
      if (held?.key !== undefined && held.key !== noteDefinitions(state).key) held = undefined
      if (!held) {
        walks++
        held = blockInlineSpans(state, cursor.node, readings)
      }
      blocks.set(text, held)
      for (const span of held.spans) spans.push({ ...span, from: cursor.from + span.from, to: cursor.from + span.to })
    } while (cursor.nextSibling())
  }
  lastReadings = { key: definitionsByDoc.get(state.doc)?.key, readings }
  lastSpans = blocks
  return spans
})

/**
 * The inline HTML spans that the selection touches, in document order: each shows its exact source, with no widget
 * and no hidden marker in it. Kept per state (`perState`), so the state field and the marker plugin share one result.
 */
export const revealedInlineSpans: (state: EditorState) => readonly InlineSpan[] = perState((state) =>
  inlineHtmlSpans(state).filter((span) => selectionTouches(state, span.from, span.to)),
)

/**
 * A line that is one complete start tag ending in `/>`, then only whitespace: an HTML block in markdown-it (CommonMark
 * type 7, whose start tag may end in `/>`), but a paragraph in lezer, whose type-7 rule has no `/` before the `>`.
 */
export const SELF_CLOSING_LINE =
  /^<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9:._-]*(?:\s*=\s*(?:[^"'=<>`\s]+|'[^']*'|"[^"]*"))?)*\s*\/>\s*$/

/**
 * The end of the HTML block that markdown-it reads from the self-closing tag line (`SELF_CLOSING_LINE`) at `from`: the
 * end of the line before the first blank line below it (a line of only spaces or tabs, as markdown-it's `isEmpty`
 * reads it), or the end of the document. Every block that lezer starts up to there is part of that HTML block to
 * markdown-it, whatever lezer reads it as; what follows the blank line is Markdown to markdown-it again, even inside a
 * lezer block that runs on through it.
 */
export function selfClosingRunEnd(doc: Text, from: number): number {
  let line = doc.lineAt(from)
  while (line.number < doc.lines) {
    const next = doc.line(line.number + 1)
    if (/^[ \t]*$/.test(next.text)) break
    line = next
  }
  return line.to
}

/** Top-level blocks whose inline HTML renders: paragraphs and headings. */
const INLINE_HTML_PARENTS: Record<string, true> = {
  Paragraph: true,
  ATXHeading1: true,
  ATXHeading2: true,
  ATXHeading3: true,
  ATXHeading4: true,
  ATXHeading5: true,
  ATXHeading6: true,
  SetextHeading1: true,
  SetextHeading2: true,
}
/**
 * Nodes whose `HTMLTag` children pair among themselves: the paragraph or heading block itself (`blockInlineSpans`
 * needs its scope for tags directly in the block) and emphasis, strong emphasis, strikethrough and link text in it.
 */
const INLINE_HTML_SCOPES: Record<string, true> = {
  ...INLINE_HTML_PARENTS,
  Emphasis: true,
  StrongEmphasis: true,
  Strikethrough: true,
  Link: true,
}
/**
 * HTML's phrasing-content tags (its inline elements). Of `HTML_POLICY.allowedTags`, only these pair inline, so a
 * block-level tag written in a paragraph or heading (`<div>`, `<table>`, `<details>`) stays source.
 */
const PHRASING_TAGS = [
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'br',
  'cite',
  'code',
  'data',
  'del',
  'dfn',
  'em',
  'i',
  'img',
  'input',
  'ins',
  'kbd',
  'mark',
  'q',
  'rb',
  'rp',
  'rt',
  'rtc',
  'ruby',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
  'wbr',
]
/** HTML's void elements, which have no end tag. A Set, as the key is a tag name from note text. */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])
/** Tags that an inline span may open: allow-listed phrasing tags. A Set, as the key is a tag name from note text. */
const INLINE_TAGS = new Set(PHRASING_TAGS.filter((tag) => HTML_POLICY.allowedTags.includes(tag)))
/** HTML's void elements (`VOID_ELEMENTS`) among `INLINE_TAGS`, each a span on its own. */
const VOID_TAGS = new Set([...VOID_ELEMENTS].filter((tag) => INLINE_TAGS.has(tag)))
/**
 * Inline nodes whose `<` markdown-it reads as text, so they never hide HTML from a span: code spans and escapes,
 * which it escapes, and inline math, whose rules (`src/shared/markdown-math.ts`) mirror lezer's (`syntax/math.ts`).
 */
const TEXT_SPANS: Record<string, true> = { InlineCode: true, Escape: true, InlineMath: true }

/**
 * Whether a node of an inline tree is text where markdown-it reads no HTML although its source holds a `<`: a
 * `TEXT_SPANS` node, an autolink whose only `<` is its first character (markdown-it's autolink holds no further `<`),
 * and the destination or title of a link or image that markdown-it reads as that inline link or image
 * (`readsInlineLink`: not one whose destination it refuses, such as `javascript:`, where it reads the title as text
 * and HTML, nor one right after an unescaped `^`, where markdown-it-footnote's `footnote_inline` rule, which runs
 * before the link rule, reads `^[…]` as an inline footnote and the `(…)` as text and HTML). The inline rule calls it
 * only outside images; `standInHtml` calls it for images too. `read` gives the document's text between two offsets.
 */
export function readsNoHtml(node: SyntaxNodeRef, read: (from: number, to: number) => string): boolean {
  if (TEXT_SPANS[node.name]) return true
  if (node.name === 'Autolink') return !read(node.from + 1, node.to).includes('<')
  if (node.name !== 'URL' && node.name !== 'LinkTitle') return false
  const link = node.node.parent
  if (!link || (link.name !== 'Link' && link.name !== 'Image') || footnoteBefore(link.from, read)) return false
  for (let mark = link.firstChild; mark; mark = mark.nextSibling) {
    if (mark.name === 'LinkMark' && read(mark.from, mark.to) === '(') {
      return readsInlineLink(read(link.from, link.to), mark.from - link.from, link.to - link.from)
    }
  }
  return false
}

/** Whether an unescaped `^` comes right before `from`, so markdown-it reads a `[` there as an inline footnote. */
function footnoteBefore(from: number, read: (from: number, to: number) => string): boolean {
  let at = from - 1
  if (at < 0 || read(at, from) !== '^') return false
  while (at > 0 && read(at - 1, at) === '\\') at--
  return (from - 1 - at) % 2 === 0
}

/** An inline HTML span in the document: a void tag, or from the `<` of an opening tag to the `>` of its closing tag. */
interface InlineSpan extends SpanRendering {
  from: number
  to: number
}

/** How a span renders (`spanRendering`). */
interface SpanRendering {
  /**
   * Whether the span renders with linkify on. It is off where markdown-it reads the span inside a link (the text
   * of a Markdown link, or between an `<a …>` and its `</a>`), where it turns no URL into a link of its own.
   */
  linkify: boolean
  /** How many line breaks the rendered span shows: its `<br>` tags and hard breaks, less a `trailingBreak`. */
  lineBreaks: number
  /**
   * Whether the span's last line break is the last thing its source line shows, by markdown-it's tokens of the block:
   * after it come, in the span, only closing tags and marks, soft breaks, spaces and tabs, and after the span only
   * closing emphasis, strikethrough or link marks (hidden in live preview), spaces and tabs, up to a soft break or
   * the block's end (a hard break there shows in the export as a line break too). The source line break already ends
   * the line, so the widget leaves that break out: shown too, it would add a blank line that the export does not show.
   */
  trailingBreak: boolean
}

/** A tag pair or void tag of lezer's tree: from its `<` to its last `>`; `close` is where its last tag starts. */
interface TagPair {
  from: number
  close: number
  to: number
}

/** The unmatched opening tags of one inline parent: a stack of positions per name, and their names in order. */
interface OpenTags {
  byName: Map<string, number[]>
  names: string[]
}

/**
 * The inline HTML spans of `block` (a top-level paragraph or heading), outermost only, in document order, with
 * offsets from the block's start and the key of the definitions they were found with (`BlockSpans`). The rules, all
 * that it follows; other inline HTML stays source, which is safe:
 *
 * - Tags pair only with tags of the same inline parent: the block itself, or emphasis, strong emphasis,
 *   strikethrough or link text in it. A pair split across parents stays source.
 * - Only allow-listed phrasing tags (`INLINE_TAGS`) pair; a block-level tag such as `<div>` counts as a tag off the
 *   allow-list. An allow-listed void tag (`br`, `img`, `input`, `wbr`) is a span on its own.
 * - An allow-listed closing tag pairs with the innermost unmatched opening tag of its name, as HTML nests them.
 *   An opening tag with no closing tag, and a closing tag with no opening tag, stay source.
 * - A pair stays source when it holds HTML that lezer's tree and markdown-it may read differently: any node
 *   in it, other than an inline parent, an image, an `HTMLTag` (the tag rules below apply to tags) or a node
 *   markdown-it reads as text (`readsNoHtml`: a code span, a backslash escape, inline math, an autolink with no `<`
 *   after its first character, the destination or title of a link markdown-it reads as that link), whose source holds
 *   a `<`. That covers a comment, a
 *   processing instruction and HTML that lezer keeps opaque, such as inside a superscript (`^…^`) or subscript
 *   (`~…~`) run, which markdown-it reads as HTML, and an autolink such as `<ab:x<!--c-->` that lezer reads over a
 *   comment.
 * - A pair stays source when it holds a tag not in `INLINE_TAGS` (off `HTML_POLICY.allowedTags`, as `<script>` or
 *   `<blink>`, or block-level, as `<div>`), an unmatched tag or a pair that stays source. Opening tags left
 *   unmatched inside a pair are dropped, so they never pair across its closing tag.
 * - A pair stays source when an image in it holds a `<` outside a code span, escape or inline math, as in its label: an
 *   image's alt text drops HTML, so it would not show. Tags in an image never pair.
 * - A span inside a later one is dropped for it.
 * - A pair renders only when markdown-it agrees with it (`spanRendering`), checked only for pairs that no pushed
 *   pair holds, so a pair inside one that markdown-it disagrees with stays source too; a pair inside one that stays
 *   source for other reasons is checked on its own and can render. markdown-it reads the block's inline source
 *   once with the note's link reference and footnote definitions (`readBlock`); there it must read both tags of
 *   the pair as HTML, read every piece of HTML in the pair at a tag of lezer's tree and none in an image label,
 *   read no footnote reference in the pair (also in an image label), and read the pair's tokens as it reads the
 *   pair's source alone, with linkify on or else off. So a pair stays source inside a footnote reference label
 *   (markdown-it reads no HTML there), when it holds a reference link (it needs the note's definitions) or any
 *   footnote reference (a `[^label]` reference or an inline `^[…]` footnote, which markdown-it numbers across the
 *   note), and when markdown-it reads HTML in it where lezer's tree has no tag, such as a lowercase declaration
 *   (`<!doctype …>`), also in an image label.
 * - A span that agrees only with linkify off renders with linkify off: markdown-it reads it inside a link (the
 *   text of a Markdown link, or between an `<a …>` and its `</a>`), where it turns no URL into a link of its own.
 *
 * One pass over the block's inline tree (`TreeCursor.iterate`): each tag is pushed and popped once, and the
 * walk reads the source of each other node it does not enter once (and of the link around a destination or title
 * holding a `<` once more); those nodes never overlap. For a block with
 * a pair, markdown-it then reads its inline source once and the source of each span (outermost, so they never
 * overlap) at most twice; `readBlock` keeps those readings from one pass to the next while the block's inline source
 * and the note's definitions stay the same.
 */
function blockInlineSpans(state: EditorState, block: SyntaxNode, readings: Map<string, BlockReading>): BlockSpans {
  const doc = state.doc
  const readDoc = (from: number, to: number) => doc.sliceString(from, to)
  const pairs: TagPair[] = []
  /** Where each `HTMLTag` outside an image starts. */
  const tags = new Set<number>()
  /** The open tags of each inline parent entered and not yet left; the last is the current one. */
  const scopes: OpenTags[] = []
  /**
   * Position of the last HTML a span may not hold (seen so far, in document order): a pair whose opening tag is
   * before it stays source.
   */
  let poison = -1
  /** How many `Image` nodes the walk is inside (lezer nests an image in an image label). */
  let imageDepth = 0
  const push = (pair: TagPair) => {
    while ((pairs.at(-1)?.from ?? -1) >= pair.from) pairs.pop()
    pairs.push(pair)
  }
  /** Drops the top opening tag of `open`, returning its position. */
  const drop = (open: OpenTags) => open.byName.get(open.names.pop() as string)?.pop() ?? -1
  block.cursor().iterate(
    (node) => {
      if (node.name === 'Image') {
        imageDepth++
        return undefined
      }
      if (INLINE_HTML_SCOPES[node.name]) {
        if (imageDepth === 0) scopes.push({ byName: new Map(), names: [] })
        return undefined
      }
      if (imageDepth > 0 || node.name !== 'HTMLTag') {
        const text = doc.sliceString(node.from, node.to)
        if (text.includes('<') && (imageDepth > 0 ? !TEXT_SPANS[node.name] : !readsNoHtml(node, readDoc))) {
          poison = node.from
        }
        return false
      }
      tags.add(node.from)
      const open = scopes.at(-1) as OpenTags
      const tag = /^<(\/?)([a-z][\w-]*)/i.exec(doc.sliceString(node.from, Math.min(node.to, node.from + 40)))
      const name = tag?.[2]?.toLowerCase()
      if (!tag || !name || !INLINE_TAGS.has(name)) {
        poison = node.from
      } else if (!tag[1]) {
        if (VOID_TAGS.has(name)) {
          push({ from: node.from, close: node.from, to: node.to })
        } else {
          const stack = open.byName.get(name)
          if (stack) stack.push(node.from)
          else open.byName.set(name, [node.from])
          open.names.push(name)
        }
      } else {
        const from = open.byName.get(name)?.at(-1)
        if (from === undefined) {
          poison = node.from
          return false
        }
        // Opening tags after `from` are left unmatched inside the pair.
        while (open.names.at(-1) !== name) poison = Math.max(poison, drop(open))
        drop(open)
        if (poison < from) push({ from, close: node.from, to: node.to })
      }
      return false
    },
    (node) => {
      if (node.name === 'Image') imageDepth--
      else if (imageDepth > 0) return
      if (!INLINE_HTML_SCOPES[node.name]) return
      const open = scopes.pop() as OpenTags
      // An opening tag still open when its parent ends is unmatched, inside any pair around the parent.
      if (open.names.length > 0) poison = Math.max(poison, drop(open))
    },
  )
  if (pairs.length === 0) return { key: undefined, spans: [] }
  const source = inlineSource(state, block)
  const reading = readBlock(state, source.text, readings)
  const spans: InlineSpan[] = []
  for (const pair of pairs) {
    const rendering = spanRendering(reading, source, pair, tags)
    if (rendering) spans.push({ from: pair.from - block.from, to: pair.to - block.from, ...rendering })
  }
  return { key: noteDefinitions(state).key, spans }
}

/** `blockInlineSpans`' result for a block. */
interface BlockSpans {
  /** The key of the definitions the spans were found with; `undefined` for a block with no tag pair, read with none. */
  key: string | undefined
  /** The block's spans, with offsets from its start. */
  spans: InlineSpan[]
}

/** The inline text of a paragraph or heading as markdown-it reads it, and where it starts in the document. */
interface InlineSource {
  from: number
  text: string
}

/** The inline source of `block`: its text without the marks of a heading, trimmed, as markdown-it takes it. */
function inlineSource(state: EditorState, block: SyntaxNode): InlineSource {
  let from = block.from
  let to = block.to
  const marks = block.getChildren('HeaderMark')
  if (block.name.startsWith('ATXHeading')) {
    from = marks[0]?.to ?? from
    if (marks.length > 1) to = marks.at(-1)?.from ?? to
  } else if (block.name.startsWith('SetextHeading')) {
    to = marks.at(-1)?.from ?? to
  }
  const raw = state.sliceDoc(from, to)
  return { from: from + raw.length - raw.trimStart().length, text: raw.trim() }
}

/** markdown-it's reading of the inline source of a block (`readBlock`). */
interface BlockReading {
  /** Its inline tokens, read with the note's definitions. */
  tokens: Token[]
  /** The index in `tokens` of each `html_inline` token, by where it starts in the source. */
  html: Map<number, number>
  /** `spanRendering`'s result for each pair, by the pair's offsets in the source. */
  spans: Map<string, SpanRendering | undefined>
}

/** A note's definitions (`readDefinitions`), or the part of them a source can use, with a key equal for equal ones. */
export interface KeyedDefinitions {
  definitions: NoteDefinitions
  key: string
}

/**
 * The definitions an HTML block widget gets when its source can look up none of the note's link reference
 * definitions (`usedDefinitions`), such as a source with no `[`. Shared, so no whole-note read runs for a source with
 * no `[`, and such a widget stays equal (`HtmlBlockWidget.eq`) across every edit of the definitions.
 */
export const NO_DEFINITIONS: KeyedDefinitions = { definitions: { references: {}, footnotes: {} }, key: '' }

/** The definitions of each document as markdown-it reads them. */
const definitionsByDoc = new WeakMap<Text, KeyedDefinitions>()

/** The definitions `noteDefinitions` read last. */
let lastDefinitions: KeyedDefinitions | undefined

/**
 * The link reference and footnote definitions of the document (`readDefinitions`), read once per document and shared
 * by the inline HTML spans and the HTML block widgets. A key equal to the one read last is that same string, so the
 * inline spans of a block compare it in constant time across an edit that leaves the definitions as they were.
 */
export function noteDefinitions(state: EditorState): KeyedDefinitions {
  let note = definitionsByDoc.get(state.doc)
  if (!note) {
    const definitions = readDefinitions(state.doc.toString())
    let key = `[${JSON.stringify(definitions.references)},${JSON.stringify(Object.keys(definitions.footnotes))}]`
    if (key === lastDefinitions?.key) key = lastDefinitions.key
    note = { definitions, key }
    lastDefinitions = note
    definitionsByDoc.set(state.doc, note)
  }
  return note
}

/** `usedDefinitions`' results for each note's definitions, by source. */
const usedByNote = new WeakMap<KeyedDefinitions, Map<string, KeyedDefinitions>>()

/**
 * The link reference definitions of the note (`noteDefinitions`) that `source`, an HTML construct, can look up, keyed
 * by their labels and destinations, so an HTML block widget and its check (`htmlConstructs`) render again only when a
 * definition the source can use changes. markdown-it looks a reference up by a label written between brackets,
 * normalized (`normalizeReference`), in the inline text of a paragraph, heading or table cell, and a definition's label
 * holds no unescaped bracket; so the candidates (`sourceLabels`) come from the texts between each unescaped `[` and the
 * next unescaped `]` with no unescaped `[` between them, in each inline text markdown-it's block rules read in the
 * source alone (`inlineTexts`, as its widget renders it), as markdown-it's link rule reads them (`lookedUpLabels`). That
 * is a superset of the labels markdown-it looks up (one in a code span, a footnote label `^1`, a task box ` `). A
 * source with no `[`, or whose candidates match no definition, gets `NO_DEFINITIONS` with no whole-note read for the
 * first. Kept per note and source, so the widgets and the check of one pass share it; a source's candidates are kept
 * from the note read before too, so an edit elsewhere in the note reads no unchanged source again.
 */
export function usedDefinitions(state: EditorState, source: string): KeyedDefinitions {
  if (!source.includes('[')) return NO_DEFINITIONS
  const note = noteDefinitions(state)
  let used = usedByNote.get(note)
  if (!used) {
    used = new Map()
    usedByNote.set(note, used)
  }
  let result = used.get(source)
  if (!result) {
    if (labelsNote !== note) {
      labelsBefore = labelsBySource
      labelsBySource = new Map()
      labelsNote = note
    }
    const labels = labelsBySource.get(source) ?? labelsBefore.get(source) ?? sourceLabels(source)
    labelsBySource.set(source, labels)
    const all = note.definitions.references
    const references: NoteDefinitions['references'] = {}
    let found = false
    for (const label of labels) {
      const definition = Object.hasOwn(all, label) ? all[label] : undefined
      if (definition) {
        references[label] = definition
        found = true
      }
    }
    result = found ? { definitions: { references, footnotes: {} }, key: JSON.stringify(references) } : NO_DEFINITIONS
    used.set(source, result)
  }
  return result
}

/** The note whose definitions `usedDefinitions` read last. */
let labelsNote: KeyedDefinitions | undefined
/** The candidate labels (`sourceLabels`) of each source `usedDefinitions` read for `labelsNote`, and for the note before. */
let labelsBySource = new Map<string, string[]>()
let labelsBefore = new Map<string, string[]>()

/**
 * The labels, normalized (`normalizeReference`), that markdown-it's link rule may look up in `source` read alone: for
 * each inline text of it (`inlineTexts`), those of each unescaped `[` and the next unescaped `]` with no unescaped `[`
 * between them (`lookedUpLabels`). One markdown-it block read of `source`, then one pass over each inline text.
 */
function sourceLabels(source: string): string[] {
  const labels: string[] = []
  for (const text of inlineTexts(source)) {
    let open = -1
    for (let at = 0; at < text.length; at++) {
      const char = text.charAt(at)
      if (char === '\\') at++
      else if (char === '[') open = at
      else if (char === ']' && open !== -1) {
        for (const label of lookedUpLabels(text, open, at)) labels.push(normalizeReference(label))
        open = -1
      }
    }
  }
  return labels
}

/**
 * The labels, as written, that markdown-it's link rule may look up for the link text from `open` to `close` (its `[`
 * and `]`) of `text`, an inline text as markdown-it's inline rules read it (`inlineTexts`). None when the `(` after it
 * starts an inline link (`readsInlineLink`, also over lines of a paragraph); the second label when `[label]` (not
 * empty, with no unescaped `[`) follows it, as in `[text][label]`; otherwise the text, as for `[label]`, `[label][]`
 * or an inline link whose `(…)` it does not read.
 */
function lookedUpLabels(text: string, open: number, close: number): string[] {
  const next = text.charAt(close + 1)
  if (next === '(' && readsInlineLink(text, close + 1, text.length)) return []
  if (next === '[') {
    for (let at = close + 2; at < text.length; at++) {
      const char = text.charAt(at)
      if (char === '\\') at++
      else if (char === '[') break
      else if (char === ']') {
        if (at === close + 2) break
        return [text.slice(close + 2, at)]
      }
    }
  }
  return [text.slice(open + 1, close)]
}

/**
 * markdown-it's block readings of the last `inlineHtmlSpans` pass by inline source, with the key of the definitions
 * they were read with. A reading depends on those two alone, so a pass that walks a block takes its reading from
 * here, when the pass before read the same inline source with equal definitions, instead of reading it again. A
 * pass keeps only the readings of the blocks it walked, so a source the note no longer holds, such as a paragraph as
 * it was before a keystroke, is dropped after one pass.
 */
let lastReadings: { key: string | undefined; readings: Map<string, BlockReading> } = {
  key: undefined,
  readings: new Map(),
}

/**
 * `blockInlineSpans`' results of the last `inlineHtmlSpans` pass by the block's source (heading marks included). A
 * pass keeps only the results of its own blocks, so a source the note no longer holds is dropped after one pass.
 */
let lastSpans = new Map<string, BlockSpans>()

/**
 * How many block readings and block span results the live preview holds: at most one of each per block with a `<`
 * in the last note read.
 */
export function heldBlockReadings(): number {
  return lastReadings.readings.size + lastSpans.size
}

/**
 * How many block readings the last `inlineHtmlSpans` pass made afresh: neither the pass itself nor the pass before,
 * with equal definitions, held one for the block's source.
 */
let freshReadings = 0

/** How many blocks the last pass read with markdown-it: those whose reading it could not take from the pass before. */
export function freshBlockReadings(): number {
  return freshReadings
}

/** How many blocks the last `inlineHtmlSpans` pass walked (`blockInlineSpans`). */
let walks = 0

/** How many blocks the last pass walked: those whose spans it could not take from the pass before. */
export function walkedBlocks(): number {
  return walks
}

/**
 * markdown-it's reading of `source`, the inline source of a block of the document, with the document's link
 * reference and footnote definitions (`readDefinitions`, read once per document). It joins `readings`, the
 * readings of the current pass, and comes from the last pass when that read `source` with equal definitions.
 */
function readBlock(state: EditorState, source: string, readings: Map<string, BlockReading>): BlockReading {
  const note = noteDefinitions(state)
  let reading = readings.get(source) ?? (lastReadings.key === note.key ? lastReadings.readings.get(source) : undefined)
  if (!reading) {
    freshReadings++
    const tokens = readInline(source, { definitions: note.definitions })
    const html = new Map<number, number>()
    tokens.forEach((token, index) => {
      if (token.type === 'html_inline' && typeof token.meta?.from === 'number') html.set(token.meta.from, index)
    })
    reading = { tokens, html, spans: new Map() }
  }
  readings.set(source, reading)
  return reading
}

/**
 * How `pair` renders: with linkify on or off, and with how many line breaks; `undefined` when it stays source. In
 * the block's `reading`, both its tags must be `html_inline` tokens at their places, every `html_inline` token
 * between them must start at one of lezer's `tags`, no image between them may hold an `html_inline` token (tags in
 * an image never pair), no `footnote_ref` token may lie between them, also in an image label (a reference or an
 * inline `^[…]` footnote, which markdown-it numbers across the note), and the tokens from its first tag to its
 * last must be those markdown-it reads from the pair's source alone, as the widget renders it: with linkify on,
 * or else with linkify off. A last line break that nothing visible follows on its source line is a `trailingBreak`.
 */
function spanRendering(
  reading: BlockReading,
  source: InlineSource,
  pair: TagPair,
  tags: Set<number>,
): SpanRendering | undefined {
  const from = pair.from - source.from
  const close = pair.close - source.from
  const to = pair.to - source.from
  const key = `${from}:${close}:${to}`
  if (reading.spans.has(key)) return reading.spans.get(key)
  let result: SpanRendering | undefined
  const first = reading.html.get(from)
  const last = reading.html.get(close) ?? -1
  const end = reading.tokens[last]
  if (first !== undefined && end && first <= last && close + end.content.length === to) {
    const inside = reading.tokens.slice(first, last + 1)
    const kept = inside.some(
      (token) =>
        token.type === 'footnote_ref' ||
        (token.type === 'html_inline' && !tags.has(source.from + (token.meta?.from as number))) ||
        holdsHtmlOrFootnote(token.children ?? []),
    )
    if (!kept) {
      const text = source.text.slice(from, to)
      const linkify = [true, false].find((on) => sameTokens(inside, readInline(text, { linkify: on })))
      if (linkify !== undefined) {
        let lineBreaks = 0
        let lastBreak = -1
        inside.forEach((token, index) => {
          if (token.type === 'hardbreak' || (token.type === 'html_inline' && /^<br[\s/>]/i.test(token.content))) {
            lineBreaks++
            lastBreak = index
          }
        })
        let trailingBreak = lastBreak >= 0
        for (let index = first + lastBreak + 1; trailingBreak && index < reading.tokens.length; index++) {
          const token = reading.tokens[index] as Token
          if (index > last && token.type === 'softbreak') break
          trailingBreak =
            token.nesting === -1 ||
            (token.type === 'text' && /^[ \t]*$/.test(token.content)) ||
            (index <= last &&
              (token.type === 'softbreak' || (token.type === 'html_inline' && token.content.startsWith('</'))))
        }
        result = { linkify, lineBreaks: trailingBreak ? lineBreaks - 1 : lineBreaks, trailingBreak }
      }
    }
  }
  reading.spans.set(key, result)
  return result
}

/** Whether `tokens` or the tokens inside them (an image's label) hold an `html_inline` or `footnote_ref` token. */
function holdsHtmlOrFootnote(tokens: Token[]): boolean {
  return tokens.some(
    (token) =>
      token.type === 'html_inline' || token.type === 'footnote_ref' || holdsHtmlOrFootnote(token.children ?? []),
  )
}

/**
 * Whether `a` and `b` hold the same tokens, as markdown-it renders them; `level` aside, as a pair's tokens sit deeper
 * in the block (inside a link or emphasis) than in its source read alone.
 */
function sameTokens(a: Token[], b: Token[]): boolean {
  return (
    a.length === b.length &&
    a.every((token, index) => {
      const other = b[index] as Token
      return (
        token.type === other.type &&
        token.tag === other.tag &&
        token.nesting === other.nesting &&
        token.content === other.content &&
        token.markup === other.markup &&
        token.info === other.info &&
        JSON.stringify(token.attrs) === JSON.stringify(other.attrs) &&
        sameTokens(token.children ?? [], other.children ?? [])
      )
    })
  )
}
