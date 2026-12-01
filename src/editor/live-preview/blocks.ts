import { syntaxTree } from '@codemirror/language'
import { type EditorState, type Range, StateField, type Text } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, type WidgetType } from '@codemirror/view'
import type { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common'
import type { Token } from 'markdown-it'

import { HTML_POLICY } from '../../shared/html-policy.ts'
import { isRelativeLink } from '../../shared/vault-ids.ts'
import { editorHost, editorTheme } from '../config.ts'
import { type NoteDefinitions, readDefinitions, readInline } from '../render/fragment.ts'
import { isInlineImage, linkDestination, renderInlineMarkdown } from '../render/inline.ts'
import { editorFocused, selectionTouches } from './selection.ts'
import {
  CheckboxWidget,
  CodeLanguageWidget,
  DetailsWidget,
  HorizontalRuleWidget,
  ImageWidget,
  InlineHtmlWidget,
  MathWidget,
  MermaidWidget,
  TableWidget,
} from './widgets.ts'

const MATH_FENCES: Record<string, true> = { math: true, latex: true, katex: true, tex: true }

/**
 * Elements whose content the browser reads as text up to an end tag of the same name: raw text and RCDATA.
 * Script and plaintext have their own rules. A Set, as the key is a tag name from note text, which must not
 * match an inherited property such as `constructor`.
 */
const RAW_TEXT = new Set(['style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

/** Block and inline nodes that markdown-it writes into its HTML as their source text. */
const HTML_NODES: Record<string, true> = {
  HTMLBlock: true,
  CommentBlock: true,
  ProcessingInstructionBlock: true,
  HTMLTag: true,
  Comment: true,
  ProcessingInstruction: true,
}
/** Nodes whose content markdown-it writes as escaped text, with no markup inside. */
const TEXT_NODES: Record<string, true> = {
  FencedCode: true,
  CodeBlock: true,
  InlineCode: true,
  InlineMath: true,
  BlockMath: true,
}
/** Nodes that markdown-it writes with a quoted attribute: targets, heading ids, code classes, checkboxes, KaTeX. */
const QUOTED_MARKUP: Record<string, true> = {
  Link: true,
  Image: true,
  Autolink: true,
  ATXHeading1: true,
  ATXHeading2: true,
  ATXHeading3: true,
  ATXHeading4: true,
  ATXHeading5: true,
  ATXHeading6: true,
  SetextHeading1: true,
  SetextHeading2: true,
  FencedCode: true,
  Task: true,
  InlineMath: true,
  BlockMath: true,
}
/**
 * Nodes whose HTML element bounds the `details` tags in it. A heading, blockquote or list item (`element`) closes
 * every `details` opened in it at its end, and a `</details>` in it closes one opened outside when none opened
 * in it is open. A table's cells are scope boundaries (`table`), so details tags in a table never reach outside.
 */
const DETAILS_SCOPES: Record<string, 'element' | 'table'> = {
  ATXHeading1: 'element',
  ATXHeading2: 'element',
  ATXHeading3: 'element',
  ATXHeading4: 'element',
  ATXHeading5: 'element',
  ATXHeading6: 'element',
  SetextHeading1: 'element',
  SetextHeading2: 'element',
  Blockquote: 'element',
  ListItem: 'element',
  Table: 'table',
}

/**
 * Widgets that replace source: images, task checkboxes, horizontal rules, tables, math, mermaid, top-level
 * `<details>` constructs and inline HTML spans (`inlineHtmlSpans`). Each one shows its source again while the
 * selection touches it. Block widgets span
 * whole lines, so they must come from a state field rather than a view plugin.
 */
export const previewWidgets = StateField.define<DecorationSet>({
  create: (state) => buildPreviewWidgets(state),
  update(decorations, tr) {
    if (
      tr.docChanged ||
      tr.selection ||
      tr.state.field(editorFocused, false) !== tr.startState.field(editorFocused, false) ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      tr.state.facet(editorTheme) !== tr.startState.facet(editorTheme)
    ) {
      return buildPreviewWidgets(tr.state)
    }
    return decorations
  },
  provide: (field) => EditorView.decorations.from(field),
})

export function buildPreviewWidgets(state: EditorState): DecorationSet {
  const decorations: Range<Decoration>[] = []
  const doc = state.doc
  const host = state.facet(editorHost)
  const theme = state.facet(editorTheme)

  /**
   * Replaces the full lines of `node`, unless something other than indentation precedes it (a quote or list
   * marker) or the selection touches them; returns whether it did.
   */
  const addBlock = (node: SyntaxNode, widget: WidgetType) => {
    const first = doc.lineAt(node.from)
    if (doc.sliceString(first.from, node.from).trim() !== '') return false
    const to = doc.lineAt(node.to).to
    if (selectionTouches(state, first.from, to)) return false
    decorations.push(Decoration.replace({ widget, block: true }).range(first.from, to))
    return true
  }
  const constructs = detailsConstructs(state)
  const constructAt = rangeHolding(constructs)
  /** End of the last details construct entered: nodes before it are under its widget or its revealed source. */
  let widgetEnd = -1
  const spans = inlineHtmlSpans(state)
  const revealedSpans = revealedInlineSpans(state)
  /** Index of the first revealed span not yet met: revealed spans are a subsequence of `spans`. */
  let nextRevealed = 0
  const spanConstruct = rangeHolding(constructs)
  for (const span of spans) {
    if (span === revealedSpans[nextRevealed]) {
      nextRevealed++
      continue
    }
    if (spanConstruct(span)) continue
    const source = doc.sliceString(span.from, span.to)
    const widget = new InlineHtmlWidget(source, host.resolveAssetUrl, span.linkify, span.lineBreaks)
    decorations.push(Decoration.replace({ widget }).range(span.from, span.to))
  }
  /** Nodes inside a span are under its widget or, while the selection touches it, its exact source. */
  const spanAt = rangeHolding(spans)

  syntaxTree(state).iterate({
    enter(ref) {
      const node = ref.node
      if (node.from < widgetEnd) return false
      const construct = node.name === 'Document' ? undefined : constructAt(node)
      if (construct) {
        widgetEnd = construct.to
        if (!selectionTouches(state, construct.from, construct.to)) {
          const source = doc.sliceString(construct.from, construct.to)
          decorations.push(
            Decoration.replace({ widget: new DetailsWidget(source, host.resolveAssetUrl), block: true }).range(
              construct.from,
              construct.to,
            ),
          )
        }
        return false
      }
      if (spanAt(node)) return false
      switch (node.name) {
        case 'HTMLBlock':
          return false
        case 'Image': {
          if (selectionTouches(state, node.from, node.to)) return false
          const image = parseImage(state, node)
          if (!image) return false
          const src = isRelativeLink(image.url) ? host.resolveAssetUrl(image.url) : image.url
          decorations.push(
            Decoration.replace({ widget: new ImageWidget(src, image.alt, image.width, image.height) }).range(
              node.from,
              node.to,
            ),
          )
          return false
        }
        case 'TaskMarker': {
          if (selectionTouches(state, node.from, node.to)) return false
          const checked = state.sliceDoc(node.from + 1, node.from + 2).toLowerCase() === 'x'
          decorations.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to))
          const task = node.parent
          if (checked && task && node.to < task.to) {
            decorations.push(Decoration.mark({ class: 'cm-lp-task-done' }).range(node.to, task.to))
          }
          return false
        }
        case 'HorizontalRule': {
          const line = doc.lineAt(node.from)
          if (selectionTouches(state, line.from, line.to)) return false
          decorations.push(Decoration.replace({ widget: new HorizontalRuleWidget() }).range(node.from, node.to))
          return false
        }
        case 'Table': {
          // Only top-level tables get the table width; a table in a list item keeps the text column's.
          const nested = node.parent?.name !== 'Document'
          addBlock(node, new TableWidget(renderTable(state, node, host.resolveAssetUrl), nested))
          return false
        }
        case 'BlockMath':
          addBlock(node, new MathWidget(mathSource(state, node), true))
          return false
        case 'InlineMath':
          if (!selectionTouches(state, node.from, node.to)) {
            decorations.push(
              Decoration.replace({ widget: new MathWidget(mathSource(state, node), false) }).range(node.from, node.to),
            )
          }
          return false
        case 'FencedCode': {
          const infoNode = node.getChild('CodeInfo')
          const info = infoNode ? state.sliceDoc(infoNode.from, infoNode.to).trim() : ''
          const language = info.split(/\s/)[0]?.toLowerCase() ?? ''
          if (language === 'mermaid') {
            addBlock(node, new MermaidWidget(fenceSource(state, node), theme))
          } else if (MATH_FENCES[language]) {
            addBlock(node, new MathWidget(fenceSource(state, node), true))
          } else if (language) {
            const firstLine = doc.lineAt(node.from)
            decorations.push(
              Decoration.widget({ widget: new CodeLanguageWidget(language), side: 1 }).range(firstLine.to),
            )
          }
          return false
        }
        default:
          return undefined
      }
    },
  })

  return Decoration.set(decorations, true)
}

/** A range of the document, from `from` up to `to`. */
export interface DocRange {
  from: number
  to: number
}

/**
 * For nodes met in document order (as a tree walk enters them): the range of `ranges` (in order, not overlapping)
 * that holds the node, or `undefined`. The first call finds its place by binary search and each call moves past the
 * ranges that end at or before the node, so one walk reads `ranges` once.
 */
export function rangeHolding<R extends DocRange>(ranges: readonly R[]): (node: DocRange) => R | undefined {
  let next = -1
  return (node) => {
    if (next < 0) {
      let high = ranges.length
      next = 0
      while (next < high) {
        const middle = (next + high) >> 1
        if ((ranges[middle] as R).to <= node.from) next = middle + 1
        else high = middle
      }
    }
    while ((ranges[next]?.to ?? Infinity) <= node.from) next++
    const range = ranges[next]
    return range && range.from <= node.from && node.to <= range.to ? range : undefined
  }
}

/** The last `inlineHtmlSpans` result per syntax tree, with the document it was computed for. */
const spansByTree = new WeakMap<Tree, { doc: Text; spans: InlineSpan[] }>()
/** The last `revealedInlineSpans` result per state. */
const revealedByState = new WeakMap<EditorState, InlineSpan[]>()

/**
 * The inline HTML spans of the note's top-level paragraphs and headings, in document order (`blockInlineSpans`).
 * They depend only on the document and its syntax tree, so they are kept per tree: a selection-only transaction,
 * or the marker plugin after the state field, gets them without a new scan.
 */
export function inlineHtmlSpans(state: EditorState): readonly InlineSpan[] {
  const tree = syntaxTree(state)
  const cached = spansByTree.get(tree)
  if (cached?.doc === state.doc) return cached.spans
  const spans: InlineSpan[] = []
  const readings = new Map<string, BlockReading>()
  const cursor = tree.cursor()
  if (cursor.firstChild()) {
    do {
      if (INLINE_HTML_PARENTS[cursor.name]) {
        for (const span of blockInlineSpans(state, cursor.node, readings)) spans.push(span)
      }
    } while (cursor.nextSibling())
  }
  lastReadings = { key: definitionsByDoc.get(state.doc)?.key, readings }
  spansByTree.set(tree, { doc: state.doc, spans })
  return spans
}

/**
 * The inline HTML spans that the selection touches, in document order (the same objects as in `inlineHtmlSpans`):
 * each shows its exact source, with no widget and no hidden marker in it. Kept per state, so the state field and
 * the marker plugin share one result.
 */
export function revealedInlineSpans(state: EditorState): readonly InlineSpan[] {
  let revealed = revealedByState.get(state)
  if (!revealed) {
    revealed = inlineHtmlSpans(state).filter((span) => selectionTouches(state, span.from, span.to))
    revealedByState.set(state, revealed)
  }
  return revealed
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
/** Tags that an inline span may open: allow-listed phrasing tags. A Set, as the key is a tag name from note text. */
const INLINE_TAGS = new Set(PHRASING_TAGS.filter((tag) => HTML_POLICY.allowedTags.includes(tag)))
/** HTML's void elements among `INLINE_TAGS`, each a span on its own. */
const VOID_TAGS = new Set(
  ['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'].filter((tag) =>
    INLINE_TAGS.has(tag),
  ),
)
/** Inline nodes whose `<` markdown-it escapes as text, so they never hide HTML from a span. */
const TEXT_SPANS: Record<string, true> = { InlineCode: true, Escape: true }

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
  /** How many line breaks the rendered span holds: its `<br>` tags and hard breaks. */
  lineBreaks: number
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
 * The inline HTML spans of `block` (a top-level paragraph or heading), outermost only, in document order. The
 * rules, all that it follows; other inline HTML stays source, which is safe:
 *
 * - Tags pair only with tags of the same inline parent: the block itself, or emphasis, strong emphasis,
 *   strikethrough or link text in it. A pair split across parents stays source.
 * - Only allow-listed phrasing tags (`INLINE_TAGS`) pair; a block-level tag such as `<div>` counts as a tag off the
 *   allow-list. An allow-listed void tag (`br`, `img`, `input`, `wbr`) is a span on its own.
 * - An allow-listed closing tag pairs with the innermost unmatched opening tag of its name, as HTML nests them.
 *   An opening tag with no closing tag, and a closing tag with no opening tag, stay source.
 * - A pair stays source when it holds HTML that lezer's tree and markdown-it may read differently: any node
 *   in it, other than an inline parent, an image, an `HTMLTag` (the tag rules below apply to tags), a code span
 *   (`InlineCode`) or a backslash escape (`Escape`), whose source holds a `<`. That covers a comment, a
 *   processing instruction and HTML that lezer keeps opaque, such as inside a superscript (`^…^`) or subscript
 *   (`~…~`) run, which markdown-it reads as HTML; code spans and escapes are excepted, as markdown-it escapes them.
 * - A pair stays source when it holds a tag not in `INLINE_TAGS` (off `HTML_POLICY.allowedTags`, as `<script>` or
 *   `<blink>`, or block-level, as `<div>`), an unmatched tag or a pair that stays source. Opening tags left
 *   unmatched inside a pair are dropped, so they never pair across its closing tag.
 * - A pair stays source when an image in it holds a `<` outside a code span or escape, as in its label: an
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
 * walk reads the source of each other node it does not enter once; those nodes never overlap. For a block with
 * a pair, markdown-it then reads its inline source once and the source of each span (outermost, so they never
 * overlap) at most twice; `readBlock` keeps those readings from one pass to the next while the block's source and
 * the note's definitions stay the same.
 */
function blockInlineSpans(state: EditorState, block: SyntaxNode, readings: Map<string, BlockReading>): InlineSpan[] {
  const doc = state.doc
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
        if (!TEXT_SPANS[node.name] && doc.sliceString(node.from, node.to).includes('<')) poison = node.from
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
  if (pairs.length === 0) return []
  const source = inlineSource(state, block)
  const reading = readBlock(state, source.text, readings)
  const spans: InlineSpan[] = []
  for (const pair of pairs) {
    const rendering = spanRendering(reading, source, pair, tags)
    if (rendering) spans.push({ from: pair.from, to: pair.to, ...rendering })
  }
  return spans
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

/** The definitions of each document as markdown-it reads them, with a key that is equal for equal definitions. */
const definitionsByDoc = new WeakMap<Text, { definitions: NoteDefinitions; key: string }>()

/**
 * markdown-it's block readings of the last `inlineHtmlSpans` pass by inline source, with the key of the definitions
 * they were read with. A reading depends on those two alone, so a pass takes a block that an edit left unchanged
 * from here instead of reading it again. A pass keeps only the readings of its own blocks, so a source the note no
 * longer holds, such as a paragraph as it was before a keystroke, is dropped after one pass.
 */
let lastReadings: { key: string | undefined; readings: Map<string, BlockReading> } = {
  key: undefined,
  readings: new Map(),
}

/** How many block readings the live preview holds: one per block with a tag pair in the last note read, at most. */
export function heldBlockReadings(): number {
  return lastReadings.readings.size
}

/**
 * markdown-it's reading of `source`, the inline source of a block of the document, with the document's link
 * reference and footnote definitions (`readDefinitions`, read once per document). It joins `readings`, the
 * readings of the current pass, and comes from the last pass when that read `source` with equal definitions.
 */
function readBlock(state: EditorState, source: string, readings: Map<string, BlockReading>): BlockReading {
  let note = definitionsByDoc.get(state.doc)
  if (!note) {
    const definitions = readDefinitions(state.doc.toString())
    note = { definitions, key: JSON.stringify([definitions.references, Object.keys(definitions.footnotes)]) }
    definitionsByDoc.set(state.doc, note)
  }
  let reading = readings.get(source) ?? (lastReadings.key === note.key ? lastReadings.readings.get(source) : undefined)
  if (!reading) {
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
 * or else with linkify off.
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
        const lineBreaks = inside.filter(
          (token) => token.type === 'hardbreak' || (token.type === 'html_inline' && /^<br[\s/>]/i.test(token.content)),
        ).length
        result = { linkify, lineBreaks }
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

/** Whether `a` and `b` hold the same tokens, as markdown-it renders them: their nesting level aside. */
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

/** A top-level details construct: its full lines, from the `<details>` line start to the `</details>` line end. */
export interface DetailsConstruct {
  from: number
  to: number
}

/** The last `detailsConstructs` result per syntax tree, with the document it was computed for. */
const constructsByTree = new WeakMap<Tree, { doc: Text; constructs: DetailsConstruct[] }>()

/** The details constructs that the selection touches, whose exact source shows. */
export function revealedConstructs(state: EditorState): DetailsConstruct[] {
  return detailsConstructs(state).filter((construct) => selectionTouches(state, construct.from, construct.to))
}

/**
 * The top-level details constructs in document order. Every pass is linear in the note length: one iterative
 * walk of the syntax tree builds the stand-in HTML (`standInHtml`), one scan reads its tags (`scanDetailsTags`),
 * and each open element is pushed and popped once. The rules, all that the scan follows; a note outside them
 * may show as source where the browser would render a widget, which is safe:
 *
 * - **Stand-in HTML.** The scan reads one text standing in for markdown-it's HTML: HTML blocks and inline HTML
 *   as written, `<p>`…`</p>` around every other block, `"">` at the start of markup that markdown-it writes
 *   with a quoted attribute (`QUOTED_MARKUP`), nothing for a link reference definition, and other text with
 *   `<`, `>` and `"` blanked, as markdown-it escapes them; code (`TEXT_NODES`) is text. So a comment, raw-text
 *   element, attribute value or tag left open in one block runs on until that text ends it, except that an
 *   HTML block met while no top-level `details` is open starts the scan afresh, as the widget renders a
 *   construct starting there alone.
 * - **Details tags.** A `<details>` or `</details>` is a start or end tag named `details` in any case, read as
 *   the browser's tokenizer reads tags, never inside comments, bogus comments, attribute values or raw text
 *   (see `scanDetailsTags`). The raw-text elements are style, textarea, title, xmp, iframe, noembed and
 *   noframes (`RAW_TEXT`, up to an end tag of the same name), script (with its escaped states, up to
 *   `</script`) and plaintext (to the end).
 * - **Scopes.** A heading, blockquote or list item (`DETAILS_SCOPES` `element`) ends every `details` opened in
 *   it at its end. A table (`table`) is a wall: details tags in it are ignored.
 * - **Closers.** A `</details>` closes the innermost open `details`, in its scope or outside it, and ends the
 *   scopes opened inside that `details`, so later tags in them count outside them. With none open it is
 *   ignored.
 * - **Constructs.** A construct opens at a top-level `details` (one opened outside every scope) whose `<` is
 *   the first character of an HTML block, so it starts at an HTML block whose text starts with a `details`
 *   start tag (any case, attributes such as `open` allowed). It ends at the last line of the first block that
 *   ends with every top-level `details` opened since then closed, so sections written back to back in one HTML
 *   block form one construct. When no block end closes them all, a construct whose own `</details>` came ends
 *   at the last block that ended with all its sections closed. An unclosed construct and one nested in another
 *   are left out.
 *
 * The result depends only on the document and its syntax tree, so it is kept per tree: a selection-only
 * transaction, or a second caller for the same state, gets it without a new scan.
 */
export function detailsConstructs(state: EditorState): DetailsConstruct[] {
  const tree = syntaxTree(state)
  const cached = constructsByTree.get(tree)
  if (cached?.doc === state.doc) return cached.constructs
  const constructs = scanConstructs(state)
  constructsByTree.set(tree, { doc: state.doc, constructs })
  return constructs
}

function scanConstructs(state: EditorState): DetailsConstruct[] {
  const { html, blocks, scopes } = standInHtml(state)
  /** Every construct opener in document order, so the constructs come out in order with no sort. */
  const openers: Pending[] = []
  /**
   * The open elements at the scan position, innermost last: scopes and `details`. `end` is where one ends in
   * `html`: a scope's end, for a `details` in a scope that scope's end, and for a top-level `details` never.
   * `closes` is the index of the `details` that a `</details>` here closes, or -1 for none.
   */
  type Open = { end: number; table: boolean; closes: number }
  const stack: Open[] = []
  /** Number of open top-level `details`. */
  let depth = 0
  /**
   * Constructs whose tags are still open: their first line start, the depth before their opener and, once a
   * block closed them and opened more, the line end of the last such block; `to` once a block closed them all.
   */
  type Pending = { from: number; base: number; fallback?: number; to?: number }
  const pending: Pending[] = []
  /** Entries the current block closed, most recently closed last. */
  const closed: Pending[] = []
  /** Index in `blocks` of the block the scan is in. */
  let current = 0
  /** Ends the current block, whose last line ends at `end`. */
  const settle = (end: number) => {
    // Only the opener at a block's start adds an entry, and it comes before any closer in the block, so the
    // closed entries go back on top in their old order.
    for (let entry = closed.pop(); entry; entry = closed.pop()) {
      if (depth <= entry.base) {
        entry.to = end
      } else {
        entry.fallback = end
        pending.push(entry)
      }
    }
  }
  /** Moves the scan to the last block that starts at or before `index` of `html`, settling each block it leaves. */
  const reach = (index: number) => {
    for (let next = blocks[current + 1]; next && next.start <= index; next = blocks[current + 1]) {
      settle(blocks[current]?.to ?? 0)
      current++
    }
  }
  /** Index in `scopes` of the first scope the scan has not entered. */
  let nextScope = 0
  const popEnded = (index: number) => {
    while ((stack.at(-1)?.end ?? Number.POSITIVE_INFINITY) <= index) stack.pop()
  }
  /** Moves `stack` to the elements open at `index` of `html`. */
  const enterScopes = (index: number) => {
    for (let scope = scopes[nextScope]; scope && scope.start <= index; scope = scopes[++nextScope]) {
      popEnded(scope.start)
      const table = scope.kind === 'table'
      stack.push({ end: scope.end, table, closes: table ? -1 : (stack.at(-1)?.closes ?? -1) })
    }
    popEnded(index)
  }
  scanDetailsTags(
    html,
    blocks.filter((block) => block.htmlBlock).map((block) => block.start),
    () => depth === 0,
    (start, end, closing) => {
      reach(start)
      enterScopes(start)
      const top = stack.at(-1)
      if (top?.table) return
      const block = blocks[current]
      const opener = !closing && block?.htmlBlock && block.start === start ? block : undefined
      // A tag that the text of another block completes counts in the block holding its `>`.
      reach(end - 1)
      if (closing) {
        const index = top?.closes ?? -1
        const target = stack[index]
        if (!target) return
        stack.length = index
        if (target.end !== Number.POSITIVE_INFINITY) return
        depth--
        const last = pending.at(-1)
        if (last && depth <= last.base) closed.push(pending.pop() as Pending)
      } else {
        const scopeEnd = top?.end ?? Number.POSITIVE_INFINITY
        stack.push({ end: scopeEnd, table: false, closes: stack.length })
        if (scopeEnd !== Number.POSITIVE_INFINITY) return
        if (opener) {
          const entry = { from: opener.from, base: depth }
          pending.push(entry)
          openers.push(entry)
        }
        depth++
      }
    },
  )
  reach(html.length)
  settle(blocks[current]?.to ?? 0)
  const outermost: DetailsConstruct[] = []
  for (const { from, to, fallback } of openers) {
    const end = to ?? fallback
    if (end !== undefined && from >= (outermost[outermost.length - 1]?.to ?? -1)) outermost.push({ from, to: end })
  }
  return outermost
}

/** A top-level block in the stand-in HTML. */
interface StandInBlock {
  /** Where its part of `html` starts. */
  start: number
  /** Whether it is an HTML block, whose text starts at `start`. */
  htmlBlock: boolean
  /** Its first line start and last line end in the document. */
  from: number
  to: number
}

/** A node of `DETAILS_SCOPES` and its part of `html`, from its start to its end. */
interface StandInScope {
  kind: 'element' | 'table'
  start: number
  end: number
}

/**
 * The text that stands in for the HTML markdown-it renders for the document (see `detailsConstructs`), with its
 * top-level blocks, one line break apart, and its scopes in document order. One walk of the syntax tree, with
 * no recursion, so a deeply nested quote or list cannot overflow the call stack.
 */
function standInHtml(state: EditorState): { html: string; blocks: StandInBlock[]; scopes: StandInScope[] } {
  const doc = state.doc
  // One copy of the text: a `sliceDoc` per node costs a facet lookup and a descent of the document tree.
  const source = doc.toString()
  let html = ''
  const blocks: StandInBlock[] = []
  const scopes: StandInScope[] = []
  /** The scopes the walk is in, innermost last. */
  const inScopes: StandInScope[] = []
  /** The document offset up to which the text of the nodes entered is in `html`. */
  let at = 0
  /** Nodes entered and not yet left, the Document left out. */
  let level = 0
  const text = (to: number) => {
    html += escapedText(source.slice(at, to))
    at = to
  }
  const close = (node: SyntaxNodeRef) => {
    text(node.to)
    if (node.type.is('Block')) html += '</p>'
    if (DETAILS_SCOPES[node.name]) (inScopes.pop() as StandInScope).end = html.length
  }
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Document') return
      if (level > 0) text(node.from)
      if (node.name === 'LinkReference') {
        at = node.to
        return false
      }
      if (level === 0) {
        if (html !== '') html += '\n'
        at = node.from
        const htmlBlock = node.name === 'HTMLBlock'
        blocks.push({ start: html.length, htmlBlock, from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to })
      }
      if (HTML_NODES[node.name]) {
        html += source.slice(node.from, node.to)
        at = node.to
        return false
      }
      const kind = DETAILS_SCOPES[node.name]
      if (kind) {
        const scope = { kind, start: html.length, end: html.length }
        scopes.push(scope)
        inScopes.push(scope)
      }
      if (node.type.is('Block')) html += '<p>'
      if (QUOTED_MARKUP[node.name]) html += '"">'
      if (TEXT_NODES[node.name]) {
        close(node)
        return false
      }
      level++
    },
    leave(node) {
      if (node.name === 'Document') return
      level--
      close(node)
    },
  })
  return { html, blocks, scopes }
}

/**
 * Calls `onDetails` with the start, the end (after its `>`) and the kind of each `<details>` and `</details>`
 * tag that the browser's HTML tokenizer reads in `html`, in one linear pass. Like that tokenizer it skips
 * comments (`<!-->` and `<!--->` are whole comments, `-->` and `--!>` end one), bogus comments up to the first
 * `>` (`<?…`, `<!…` such as `<![CDATA[…`, and `</` before a non-letter), attribute values (quoted only right
 * after `=`), and the content of raw-text elements up to an end tag of the same name (script with its escaped
 * and double-escaped states; plaintext runs to the end). A tag name runs to a space, `/` or `>`, and a tag that
 * the text ends inside is no tag. When a skip would run past an offset of `restarts` (ascending) and
 * `mayRestart()` holds, scanning starts afresh at that offset instead; the skip then scans no further than that
 * offset, so each character is scanned a bounded number of times.
 */
function scanDetailsTags(
  html: string,
  restarts: readonly number[],
  mayRestart: () => boolean,
  onDetails: (start: number, end: number, closing: boolean) => void,
): void {
  let nextRestart = 0
  /** The first offset of `restarts` after `from` when scanning may start afresh there, else the text's length. */
  const limitAfter = (from: number) => {
    while ((restarts[nextRestart] ?? Number.POSITIVE_INFINITY) <= from) nextRestart++
    return mayRestart() ? (restarts[nextRestart] ?? html.length) : html.length
  }
  for (let at = html.indexOf('<'); at !== -1; ) {
    const next = html.charAt(at + 1)
    let resume: number
    if (next === '!') {
      const limit = limitAfter(at)
      resume = html.startsWith('--', at + 2) ? commentEnd(html, at + 4, limit) : bogusCommentEnd(html, at + 2, limit)
    } else if (next === '?') {
      resume = bogusCommentEnd(html, at + 2, limitAfter(at))
    } else {
      const closing = next === '/'
      const nameFrom = closing ? at + 2 : at + 1
      const first = html.charAt(nameFrom)
      if (!/^[a-z]$/i.test(first)) {
        // `<` before a non-letter is text; `</>` is dropped.
        resume = !closing ? at + 1 : first === '>' ? nameFrom + 1 : bogusCommentEnd(html, nameFrom, limitAfter(at))
      } else {
        let nameTo = nameFrom + 1
        while (nameTo < html.length && !endsTagName(html.charAt(nameTo))) nameTo++
        const limit = limitAfter(at)
        const end = tagEnd(html, nameTo, limit)
        if (end !== -1) {
          const name = html.slice(nameFrom, nameTo).toLowerCase()
          if (name === 'details') onDetails(at, end, closing)
          resume = closing ? end : rawTextEnd(html, name, end, limitAfter(at))
        } else if (limit < html.length) {
          resume = limit
        } else {
          return
        }
      }
    }
    at = html.indexOf('<', Math.min(resume, limitAfter(at)))
  }
}

/**
 * The offset after the comment whose text starts at `from`, right after its `<!--`, or `limit` when the comment
 * does not end before it.
 */
function commentEnd(html: string, from: number, limit: number): number {
  if (html.charAt(from) === '>') return from + 1
  if (html.startsWith('->', from)) return from + 2
  for (let dashes = indexBefore(html, '--', from, limit); dashes !== -1; ) {
    let after = dashes + 2
    while (html.charAt(after) === '-') after++
    if (html.charAt(after) === '>') return after + 1
    if (html.startsWith('!>', after)) return after + 2
    dashes = indexBefore(html, '--', after, limit)
  }
  return limit
}

/** The offset of the first `needle` at or after `from` that ends by `limit`, or -1; it searches no further. */
function indexBefore(html: string, needle: string, from: number, limit: number): number {
  // A slice of a long string shares its characters, so this does not copy them.
  const index = html.slice(from, limit).indexOf(needle)
  return index === -1 ? -1 : from + index
}

/** `text` as markdown-it writes it, with the characters it escapes (`<`, `>`, `"`) blanked; `&` is left as is. */
function escapedText(text: string): string {
  return text.replace(/[<>"]/g, ' ')
}

/** The offset after the first `>` at or after `from`, or `limit` when there is none before it. */
function bogusCommentEnd(html: string, from: number, limit: number): number {
  const close = indexBefore(html, '>', from, limit)
  return close === -1 ? limit : close + 1
}

function isHtmlSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\f' || char === '\r'
}

function endsTagName(char: string): boolean {
  return char === '/' || char === '>' || isHtmlSpace(char)
}

/**
 * The offset after the `>` that ends a tag whose attributes start at `from`, or -1 when the text ends or `limit`
 * comes first.
 */
function tagEnd(html: string, from: number, limit: number): number {
  let at = from
  while (at < limit) {
    const char = html.charAt(at)
    if (char === '>') return at + 1
    at++
    if (char === '/' || isHtmlSpace(char)) continue
    // An attribute name, whose first character may be `=`, runs to a space, `/`, `>` or `=`.
    while (at < limit && !endsTagName(html.charAt(at)) && html.charAt(at) !== '=') at++
    while (at < limit && isHtmlSpace(html.charAt(at))) at++
    if (at >= limit || html.charAt(at) !== '=') continue
    at++
    while (at < limit && isHtmlSpace(html.charAt(at))) at++
    const quote = html.charAt(at)
    if (at < limit && (quote === '"' || quote === "'")) {
      const close = indexBefore(html, quote, at + 1, limit)
      if (close === -1) return -1
      at = close + 1
    } else {
      while (at < limit && html.charAt(at) !== '>' && !isHtmlSpace(html.charAt(at))) at++
    }
  }
  return -1
}

/** Whether `name` (lower case) starts at `at`, followed by a space, `/` or `>`, as in an end tag that ends raw text. */
function isTagNameAt(html: string, at: number, name: string): boolean {
  return html.slice(at, at + name.length).toLowerCase() === name && endsTagName(html.charAt(at + name.length))
}

/**
 * Where scanning resumes after the start tag of `name` that ends at `from`: for a raw-text element, at the `<`
 * of the end tag that ends its content (or `limit` when none comes before it); for any other element, at `from`.
 */
function rawTextEnd(html: string, name: string, from: number, limit: number): number {
  if (name === 'plaintext') return limit
  if (name === 'script') return scriptEnd(html, from, limit)
  if (!RAW_TEXT.has(name)) return from
  for (let at = indexBefore(html, '</', from, limit); at !== -1; at = indexBefore(html, '</', at + 2, limit)) {
    if (isTagNameAt(html, at + 2, name)) return at
  }
  return limit
}

/**
 * The offset of the `</script` that ends script content starting at `from`, or `limit` when none comes before
 * it. As in the browser, `<!--` starts an escape that `-->` ends, and a `<script` inside an escape starts a
 * double escape, in which a `</script` only goes back to the escape.
 */
function scriptEnd(html: string, from: number, limit: number): number {
  let escaping: 'none' | 'escaped' | 'double' = 'none'
  for (let at = from; at < limit; at++) {
    const char = html.charAt(at)
    if (char === '-' && escaping !== 'none' && html.startsWith('-->', at)) {
      escaping = 'none'
      at += 2
    } else if (char === '<') {
      if (html.charAt(at + 1) === '/' && isTagNameAt(html, at + 2, 'script')) {
        if (escaping !== 'double') return at
        escaping = 'escaped'
      } else if (escaping === 'none' && html.startsWith('!--', at + 1)) {
        // Step onto the `--`, which can also end the escape, as in `<!-->`.
        escaping = 'escaped'
        at++
      } else if (escaping === 'escaped' && isTagNameAt(html, at + 1, 'script')) {
        escaping = 'double'
      }
    }
  }
  return limit
}

interface ParsedImage {
  url: string
  alt: string
  width?: number
  height?: number
}

/** `![alt](url "title")`; `![alt|200](url)` and `![alt|200x100](url)` set the display size (Obsidian style). */
function parseImage(state: EditorState, node: SyntaxNode): ParsedImage | undefined {
  const url = node.getChild('URL')
  const marks = node.getChildren('LinkMark')
  // `![a]()` is an image with an empty src; `![a][ref]` and `![a]` have no `(` mark and stay as text.
  if (!url && !isInlineImage(node, (from, to) => state.sliceDoc(from, to))) return undefined
  if (marks.length < 2) return undefined
  const rawUrl = url ? linkDestination(state.sliceDoc(url.from, url.to)) : ''
  const altText = state.sliceDoc(marks[0]?.to, marks[1]?.from)
  const size = /\|(\d+)(?:x(\d+))?\s*$/.exec(altText)
  if (!size) return { url: rawUrl, alt: altText }
  return {
    url: rawUrl,
    alt: altText.slice(0, size.index).trimEnd(),
    width: Number(size[1]),
    height: size[2] ? Number(size[2]) : undefined,
  }
}

/** TeX between the math delimiters, with blockquote markers removed. */
function mathSource(state: EditorState, node: SyntaxNode): string {
  const marks = node.getChildren('MathMark')
  const open = marks[0]
  const close = marks.length > 1 ? marks[marks.length - 1] : undefined
  return state.sliceDoc(open?.to ?? node.from, close?.from ?? node.to).trim()
}

/** The lines between a fence's opening and closing lines. */
function fenceSource(state: EditorState, node: SyntaxNode): string {
  const doc = state.doc
  const first = doc.lineAt(node.from).number + 1
  const closed = node.getChildren('CodeMark').length > 1
  const last = doc.lineAt(node.to).number - (closed ? 1 : 0)
  const lines: string[] = []
  for (let n = first; n <= last; n++) lines.push(doc.line(n).text)
  return lines.join('\n')
}

/** Splits a GFM table row on unescaped pipes outside code spans. */
function splitTableRow(text: string): string[] {
  let row = text.trim()
  if (row.startsWith('|')) row = row.slice(1)
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1)
  const cells: string[] = []
  let cell = ''
  let inCode = false
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]
    if (ch === '\\' && row[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '`') {
      inCode = !inCode
      cell += ch
    } else if (ch === '|' && !inCode) {
      cells.push(cell.trim())
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell.trim())
  return cells
}

function renderTable(state: EditorState, node: SyntaxNode, resolveAssetUrl: (relPath: string) => string): string {
  const doc = state.doc
  const firstLine = doc.lineAt(node.from).number
  const lastLine = doc.lineAt(node.to).number
  const header = splitTableRow(doc.line(firstLine).text)
  const aligns = splitTableRow(doc.line(Math.min(firstLine + 1, lastLine)).text).map((spec) => {
    const left = spec.startsWith(':')
    const right = spec.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return left ? 'left' : undefined
  })
  const cellHtml = (tag: 'th' | 'td', text: string, column: number) => {
    const align = aligns[column]
    const style = align ? ` style="text-align:${align}"` : ''
    return `<${tag}${style}>${renderInlineMarkdown(text, resolveAssetUrl)}</${tag}>`
  }

  let html = `<table><thead><tr>${header.map((text, i) => cellHtml('th', text, i)).join('')}</tr></thead><tbody>`
  for (let n = firstLine + 2; n <= lastLine; n++) {
    const cells = splitTableRow(doc.line(n).text)
    html += `<tr>${header.map((_, i) => cellHtml('td', cells[i] ?? '', i)).join('')}</tr>`
  }
  html += '</tbody></table>'
  return html.replace('<tbody></tbody>', '')
}
