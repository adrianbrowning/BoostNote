import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode, SyntaxNodeRef } from '@lezer/common'
import { decodeHTMLAttribute } from 'entities'

import { HTML_POLICY } from '../../shared/html-policy.ts'
import {
  definitionTarget,
  type FragmentHtml,
  fragmentHtml,
  isOffListTag,
  normalizeReference,
} from '../render/fragment.ts'
import { keepsInput } from '../render/sanitize.ts'
import {
  noteDefinitions,
  readsNoHtml,
  SELF_CLOSING_LINE,
  selfClosingRunEnd,
  usedDefinitions,
  VOID_ELEMENTS,
} from './inline-html.ts'
import { perState, perTree } from './memo.ts'
import { selectionTouches } from './selection.ts'

/**
 * Elements whose content the browser reads as text up to an end tag of the same name: raw text and RCDATA.
 * Script and plaintext have their own rules. A Set, as the key is a tag name from note text, which must not
 * match an inherited property such as `constructor`.
 */
const RAW_TEXT = new Set(['style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'])

/** The tag names that start an HTML block of markdown-it's type 6 (its `html_blocks` list), at the start of a line. */
const MARKDOWN_IT_BLOCK_NAMES: ReadonlySet<string> = new Set(
  'address article aside base basefont blockquote body caption center col colgroup dd details dialog dir dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul'.split(
    ' ',
  ),
)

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
/**
 * A footnote that markdown-it-footnote moves out of place: an inline footnote `^[…]`, or a line that starts a footnote
 * definition `[^label]:` (after the spaces, quote marks and list markers of a quote or list; a label holds no space or
 * line break, as markdown-it-footnote reads it). Its content goes to the footnotes section at the end of the fragment
 * (a definition nothing refers to is dropped), so tags in it are not where lezer reads them: a construct whose text
 * holds markup in a footnote's reach gets the rendered check (`footnoteReachMarkup`).
 */
const FOOTNOTE = /\^\[|(?:^|\n)(?:[ \t>]|[-+*][ \t]|\d+[.)][ \t])*\[\^[^\] \n]+\]:/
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
 * Nodes whose HTML element bounds the tags of a construct's element in it. A heading, blockquote or list item
 * (`element`) closes every element of that name opened in it at its end, and an end tag in it closes one opened
 * outside when none opened in it is open. A table's cells are scope boundaries (`table`), so tags in a table never
 * reach outside.
 */
const HTML_SCOPES: Record<string, 'element' | 'table'> = {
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
 * The shared allow-list (`HTML_POLICY.allowedTags`): the tags whose element a construct may open, and the only tags a
 * checked construct may hold (`matchedTagRanges`). A Set, as the key is a tag name from note text.
 */
const OPENER_TAGS = new Set(HTML_POLICY.allowedTags)

/** A top-level HTML construct: its full lines, from its opening block's first line start to its last line end. */
export interface HtmlConstruct {
  from: number
  to: number
}

/**
 * The HTML constructs that the selection touches, whose exact source shows. Kept per state (`perState`), so the
 * state field and the marker plugin share one result.
 */
export const revealedConstructs: (state: EditorState) => readonly HtmlConstruct[] = perState((state) =>
  htmlConstructs(state).filter((construct) => selectionTouches(state, construct.from, construct.to)),
)

/**
 * The top-level HTML constructs in document order: from an HTML block whose text starts with the start tag of an
 * allow-listed element (`OPENER_TAGS`: `<div align="center">`, `<p>`, `<table>`, `<details open>`) to the block
 * holding its matching end tag, nesting counted, or, for a void element with no end tag (a block `<img>`, on one line
 * or several), to the block holding its start tag's `>`. A top-level paragraph whose first line is one start tag
 * ending in `/>` (`<img src="a.png" />`) counts as an HTML block, as markdown-it reads it (`SELF_CLOSING_LINE`). The
 * rules, all that the scan follows; a note outside them may show as source where the browser would render a widget,
 * which is safe:
 *
 * - **Elements.** Each element name that starts an HTML block is scanned on its own: only tags of that name open,
 *   close and bound its constructs by the rules below, while the **Inner tags** check reads tags of every name. Of
 *   the constructs of all names, one inside or
 *   overlapping an earlier one that renders is left out, so a `<details>` construct inside a rendered `<div>` one
 *   is part of the div's widget. An HTML block whose first tag is off the allow-list (`<script>`, `<style>`,
 *   `<iframe>`), whose first tag is `<col>` (outside a table the browser's fragment parser drops every
 *   later start tag and character after it) or that starts with a comment or an end tag opens no construct, and
 *   HTML in a blockquote or list item is no top-level block.
 * - **Stand-in HTML.** The scan reads one text standing in for markdown-it's HTML: HTML blocks and inline HTML
 *   as written, `<block>`…`</block>` around every other block (a name off the allow-list: it ends a tag left
 *   open as markdown-it's block tags do, but is no element of the note), `"">` at the start of markup that
 *   markdown-it writes with a quoted attribute (`QUOTED_MARKUP`), nothing for a link reference definition (a
 *   top-level one is still a block of its own, so what it adds to the checks below counts only for a construct
 *   whose opener and closer enclose it, never for a construct before or after it), and other text with `<`, `>`
 *   and `"` blanked, as markdown-it escapes them; code (`TEXT_NODES`) is text. So a
 *   comment, raw-text element, attribute value or tag left open in one block runs on until that text ends it,
 *   except that an HTML block met while no top-level element of the scanned name is open starts the scan afresh,
 *   as the widget renders a construct starting there alone; a tag left open there is cut, and counts as a tag that
 *   the text ends inside (**Inner tags**).
 * - **Tags.** A start or end tag of the scanned name in any case, read as the browser's tokenizer reads tags,
 *   never inside comments, bogus comments, attribute values or raw text (see `scanTags`). The raw-text elements
 *   are style, textarea, title, xmp, iframe, noembed and noframes (`RAW_TEXT`, up to an end tag of the same
 *   name), script (with its escaped states, up to `</script`) and plaintext (to the end).
 * - **Scopes.** A heading, blockquote or list item (`HTML_SCOPES` `element`) ends every element of the name
 *   opened in it at its end. A table (`table`) is a wall: tags in it are ignored.
 * - **Closers.** An end tag closes the innermost open element of its name, in its scope or outside it, and ends
 *   the scopes opened inside that element, so later tags in them count outside them. With none open it is
 *   ignored.
 * - **Constructs.** A construct opens at a top-level element (one opened outside every scope) whose `<` is the
 *   first character of an HTML block. It ends at the last line of the first block that ends with every
 *   top-level element of its name opened since then closed, so sections written back to back in one HTML block
 *   form one construct. When no block end closes them all, a construct whose own end tag came ends at the last
 *   block that ended with all its sections closed. An unclosed construct is left out, and so is one nested in
 *   another that renders. A void element (`VOID_ELEMENTS`, such as `<img>` or `<hr>`) has no end tag: a construct
 *   it opens ends at the block holding its start tag's `>`.
 * - **Inner tags.** A construct stays source when it holds markup that the browser drops
 *   with its text: an HTML comment (`<!-- -->`), a bogus comment (a processing instruction `<?…>`, a declaration
 *   `<!…>`, a CDATA section `<![CDATA[…]]>`, `</` before a character other than a letter or `>`), `</>` or a tag that
 *   the text ends inside (or that a later HTML block cuts); a tag off the allow-list (`<script>`, `<style>`,
 *   `<blink>`) that starts an HTML block (an off-list tag that markdown-it reads as inline HTML in prose, such as
 *   `<x-tag />`, is no such tag: the widget writes it as escaped text, `isOffListTag`, and the stand-in as text; one
 *   alone on the first line of a paragraph, or one of markdown-it's block names (`<search>`) at an indent under four
 *   columns, after quote marks or list markers, such as `- <x-tag />`, is an HTML block to markdown-it, so
 *   it stays raw and counts; on a later line of a paragraph a tag alone that is not one of markdown-it's block names
 *   is inline HTML);
 *   an `input` the sanitizer drops (`dropsInput`: any but a checkbox); or an unmatched tag: a start
 *   tag of a non-void element with no end tag of its name in nesting order, an end tag with no start tag, or an end
 *   tag of a void element. Every such piece of markup and tag the scan reads in it counts (the stand-in `<block>`
 *   tags do not), in any block and scope. The scan reads only the markup lezer reads as HTML and markdown-it writes
 *   as HTML in place: a tag, comment or processing instruction that lezer reads in an image's label is text, as
 *   markdown-it writes the label, HTML and all, escaped into the image's `alt` attribute. Markup in text that
 *   lezer reads as text but markdown-it may write as HTML (`<!doctype x>`, a comment in a subscript run) is left to
 *   the rendered HTML check below. A construct that stays source shows its own tags as source, and the
 *   constructs inside it render by these rules, as inside an unclosed one. `<details>` follows the same rules.
 * - **Rendered HTML.** The stand-in cannot tell every quote markdown-it writes (a linkified URL, a footnote
 *   reference, an aligned table cell; none for inline math), so an attribute value left open across blocks may end
 *   elsewhere in the widget's HTML, and lezer reads as text some markup that markdown-it writes as HTML (a lowercase
 *   declaration `<!doctype x>`, a comment in a subscript run, an autolink that lezer reads over a comment, a comment in
 *   a link reference definition markdown-it refuses and reads as a paragraph), and markdown-it-footnote writes the
 *   HTML of a footnote out of place, in the footnotes section at the end (or drops a definition nothing refers to),
 *   where lezer reads it in place. So a
 *   construct that would render by the rules above and holds a tag that starts in one block and ends in a later one,
 *   a footnote (`FOOTNOTE`: an inline `^[…]` in a top-level block other than HTML or code, or a definition
 *   `[^label]:` at a line start there, after any quote marks and list markers, or read by lezer as a link reference
 *   definition) whose construct's text as written also holds, in a footnote's reach (an inline footnote's bracketed
 *   span; a definition's lines up to a blank line followed by a line indented less than 4 columns), a `<` that a
 *   letter, `!`, `?` or `/` follows (`footnoteReachMarkup`; read in the
 *   raw text, as markdown-it-footnote reads a definition on through lines lezer reads as code),
 *   or a `<` of text that a letter, `!`, `?` or `/` follows (`unsure`), outside code (`TEXT_NODES`) and outside what
 *   markdown-it reads no HTML in as lezer reads it (`readsNoHtml`: a backslash escape, an autolink holding no `<` after
 *   its first, the destination or title of a link or image markdown-it reads as that link or image, not one with a
 *   `javascript:` destination nor a link right after an unescaped `^`, which markdown-it reads as an inline footnote), or such a `<` in the text of a link reference definition that markdown-it does not read as lezer
 *   does (`readsDefinition`), or a self-closing tag line (`SELF_CLOSING_LINE`) whose HTML block in markdown-it, which
 *   runs on to the first blank line below it (`selfClosingRunEnd`), holds a block that lezer does not read as an HTML
 *   block ending there too (code in a fence, heading, quote or list there is HTML to markdown-it, and what follows
 *   that blank line in a `<pre` block holding it is Markdown to markdown-it), is also rendered as its widget renders
 *   it (`fragmentHtml`, with the note's link reference definitions its source can look up, `usedDefinitions`, the
 *   same ones its widget gets), and
 *   stays source when that HTML, read as the browser reads it, holds markup that the browser drops with its text, a
 *   tag off the allow-list, an `input` the sanitizer drops (one whose `type` is not `checkbox`), or a note tag left
 *   unmatched by the rules of the inner tags above (`dropsText`). A matched construct whose HTML holds none of these
 *   renders, such as `<p>\n<b>x</b>` … `## Head` … `</p>`; one whose open attribute value runs over markdown-it's own tags stays source. The constructs inside one kept source this way stay
 *   source with it. A construct with none of these is not rendered for its check (a `<` before a space, as in `1 < 2`, is
 *   no markup in either parser), so typing inside it renders nothing with markdown-it until its widget shows.
 *
 * Every pass takes time linear in the note length, plus binary searches (O(n log n) at worst): one iterative walk of
 * the syntax tree builds the stand-in HTML (`standInHtml`; a link reference definition holding a `<` that may start
 * markup has it read the note's definitions with markdown-it's block rules, once per document, `noteDefinitions`, which
 * the widgets read too), one regular-expression pass finds where the text of a tag
 * of each element name that starts an HTML block appears (`nameTagStarts`), and a scan per such name reads its tags
 * (`elementConstructs`), pushing and popping each open element once. A name's scan reads only from the HTML block
 * start before each place its name appears while no element of the name is open, and jumps over the rest, where the
 * scan would start afresh at that block anyway; so a note whose HTML blocks open many different names is not read
 * once per name (a name that is left open, or that appears in many paragraphs after one HTML block, still reads that
 * part of the note). One pass over the tags read in each scan then tells in constant time whether a construct
 * holds only matched tags (`matchedTagRanges`), once binary searches find its first and last tags. The constructs
 * whose rendered HTML is checked do not overlap, so the renders and their scans together read each part of the note
 * at most once; each render reads the used link reference definitions through a layer over them, not a copy
 * (`fragmentHtml`). A construct source checked by the pass before with the same used definitions
 * (`usedDefinitions`) is not rendered again (`lastChecks`). The result depends only on the document
 * and its syntax tree, so it is kept per tree (`perTree`): a selection-only transaction, or a second caller for the
 * same state, gets it without a new scan.
 */
export const htmlConstructs: (state: EditorState) => readonly HtmlConstruct[] = perTree((state) => {
  const standIn = standInHtml(state)
  const { html, blocks } = standIn
  const restarts = blocks.filter((block) => block.htmlBlock).map((block) => block.start)
  const names = openerNames(html, blocks)
  const tagStarts = nameTagStarts(html, names)
  /** Each element's construct by its first line start. */
  const found = new Map<number, FoundConstruct>()
  for (const name of names) {
    const starts = tagStarts.get(name) ?? []
    for (const construct of elementConstructs(standIn, restarts, name, starts)) found.set(construct.from, construct)
  }
  const outermost: HtmlConstruct[] = []
  /**
   * The end of the last construct that renders or whose rendered HTML keeps it source: a construct inside or
   * overlapping it is left out, so each part of the note is rendered for a check at most once.
   */
  let claimed = -1
  /** The check of each construct source this pass checked: whether its rendered HTML drops note text, and its key. */
  const checks = new Map<string, Check>()
  freshChecks = 0
  for (const block of blocks) {
    const construct = found.get(block.from)
    if (!construct?.renders || construct.from < claimed) continue
    claimed = construct.to
    if (construct.unsure) {
      const source = state.sliceDoc(construct.from, construct.to)
      // The same definitions as its widget's: the check renders the HTML the widget would.
      const used = usedDefinitions(state, source)
      let check = checks.get(source) ?? lastChecks.get(source)
      if (check?.key !== used.key) {
        freshChecks++
        check = { key: used.key, drops: dropsText(fragmentHtml(source, { definitions: used.definitions })) }
      }
      checks.set(source, check)
      if (check.drops) continue
    }
    outermost.push({ from: construct.from, to: construct.to })
  }
  lastChecks = checks
  return outermost
})

/** A construct's check: whether its rendered HTML drops note text, and the key of the definitions it rendered with. */
interface Check {
  drops: boolean
  key: string
}

/**
 * The checks of the last `htmlConstructs` pass by construct source (`dropsText` of its rendered HTML), with the key of
 * the link reference definitions the source can use (`usedDefinitions`) that they rendered with. A check depends on
 * those two alone (the widget renders its footnotes from its own source), so a pass takes it from here when the pass
 * before checked the same source with the same used definitions, and an edit outside every construct, or to a
 * definition no construct uses, renders none of them again. A pass keeps only its own checks.
 */
let lastChecks = new Map<string, Check>()

/** How many constructs the last `htmlConstructs` pass rendered for its check: those it could not take from the pass before. */
let freshChecks = 0

/** How many constructs the last pass rendered with markdown-it to check them (`dropsText`). */
export function freshConstructChecks(): number {
  return freshChecks
}

/**
 * Whether `html`, markdown-it's HTML for a construct as its widget renders it (`fragmentHtml`), holds what the
 * widget would drop with note text, read as the browser reads it (`scanTags`): markup the browser drops (a comment, a
 * bogus comment, `</>`, a tag the text ends inside); a tag off the allow-list, whose element the sanitizer drops; an
 * `input` the sanitizer drops (`dropsInput`); or a note tag left unmatched. The note tags are those whose `<` is in
 * the note's HTML (`noteHtml`), matched by the rules of `matchedTagRanges`; a note tag that an attribute value left
 * open, up to a quote markdown-it writes, is no tag. A note tag that runs past its own range of the note's HTML
 * (an open attribute value or a missing `>` carried it over markdown-it's own tags and text) keeps the construct source.
 * markdown-it's own tags are all on the allow-list and are not matched, and it escapes every other `<` of the note,
 * so what this finds comes from the note's HTML.
 */
function dropsText({ html, noteHtml }: FragmentHtml): boolean {
  let drops = false
  const noteTags: ReadTag[] = []
  /** Index in `noteHtml` of the first range that ends after the tag scanned. */
  let range = 0
  scanTags(
    html,
    [],
    () => false,
    (start, end, name, closing) => {
      if (!OPENER_TAGS.has(name) || (name === 'input' && !closing && dropsInput(html, start, end))) drops = true
      while ((noteHtml[range + 1] ?? Number.POSITIVE_INFINITY) <= start) range += 2
      if ((noteHtml[range] ?? Number.POSITIVE_INFINITY) <= start) {
        noteTags.push({ start, name, closing })
        // A tag of the note's HTML never ends outside its own range, unless an open attribute value or a missing `>`
        // carried it over markdown-it's own tags and text.
        if (end > (noteHtml[range + 1] as number)) drops = true
      }
    },
    () => {
      drops = true
    },
  )
  return drops || !matchedTagRanges(noteTags)(0, noteTags.length)
}

/**
 * Whether the sanitizer drops the `input` start tag from `start` to `end` of `html`, by the value of its first `type`
 * attribute (`keepsInput`), its character references decoded as the browser decodes an attribute value.
 */
function dropsInput(html: string, start: number, end: number): boolean {
  const found: { type?: string } = {}
  tagEnd(html, start + '<input'.length, end, (name, value) => {
    if (found.type === undefined && name.toLowerCase() === 'type') found.type = decodeHTMLAttribute(value)
  })
  return !keepsInput(found.type ?? null)
}

/**
 * The allow-listed names of the start tags that HTML blocks start with, each once. `col` opens no construct: outside
 * a table the browser's fragment parser drops every later start tag and character after it, so its widget would hide
 * the note text that follows.
 */
function openerNames(html: string, blocks: readonly StandInBlock[]): Set<string> {
  const names = new Set<string>()
  for (const { start, htmlBlock } of blocks) {
    if (!htmlBlock || html.charAt(start) !== '<') continue
    let nameTo = start + 1
    while (nameTo < html.length && !endsTagName(html.charAt(nameTo))) nameTo++
    const name = html.slice(start + 1, nameTo).toLowerCase()
    if (OPENER_TAGS.has(name) && name !== 'col') names.add(name)
  }
  return names
}

/**
 * For each of `names`, the ascending offsets in `html` of each `<name` and `</name` whose name, as a tag name runs (to
 * a space, `/` or `>`), is that name in any case: a superset of where `scanTags` reads a tag of the name, in one pass.
 */
function nameTagStarts(html: string, names: ReadonlySet<string>): Map<string, number[]> {
  const starts = new Map<string, number[]>()
  for (const name of names) starts.set(name, [])
  for (const match of html.matchAll(/<\/?([A-Za-z][^\s/>]*)/g)) {
    starts.get((match[1] as string).toLowerCase())?.push(match.index)
  }
  return starts
}

/**
 * Every construct that `name` opens, nested ones included, in document order, by the rules of `htmlConstructs` for
 * the tags of `name` alone. `restarts` holds where each HTML block starts in `html`, and `tagStarts` where the text of
 * a tag of `name` may start (`nameTagStarts`). While no element of `name` is open and no block waits to settle, the
 * scan jumps to the last HTML block start at or before the next of `tagStarts`: the scan starts afresh there anyway,
 * and nothing before it changes the result. A construct holding a tag off the allow-list or an unmatched tag
 * (`matchedTagRanges`) does not render.
 */
function elementConstructs(
  { html, blocks, scopes, wrappers, textMarkup, footnotes, footnoteMarkup }: StandIn,
  restarts: readonly number[],
  name: string,
  tagStarts: readonly number[],
): FoundConstruct[] {
  /** Where each tag that makes a construct `unsure` (see `FoundConstruct`) starts, ascending. */
  const unsure: number[] = []
  const isVoid = VOID_ELEMENTS.has(name)
  /** Every tag the scan reads in document order, the stand-in block tags left out. */
  const tags: ReadTag[] = []
  /** Index in `wrappers` of the first stand-in block tag at or after the scan position. */
  let nextWrapper = 0
  /** Every construct opener in document order, so the constructs come out in order with no sort. */
  const openers: Pending[] = []
  /**
   * The open elements at the scan position, innermost last: scopes and elements of `name`. `end` is where one ends
   * in `html`: a scope's end, for an element in a scope that scope's end, and for a top-level element never.
   * `closes` is the index of the element that an end tag here closes, or -1 for none.
   */
  type Open = { end: number; table: boolean; closes: number }
  const stack: Open[] = []
  /** Number of open top-level elements of `name`. */
  let depth = 0
  /**
   * Constructs whose tags are still open: their first line start, where their opener's block starts in `html`, the
   * depth before their opener and, once a block closed them and opened more, the line end of the last such block;
   * `to` once a block closed them all.
   */
  type Pending = { from: number; start: number; base: number; fallback?: number; to?: number }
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
  /** Moves the scan to the last block that starts at or before `index` of `html`, settling the block it leaves. */
  const reach = (index: number) => {
    if ((blocks[current + 1]?.start ?? Number.POSITIVE_INFINITY) > index) return
    // Settling the block left empties `closed`, so the blocks after it up to `index` have nothing to settle.
    settle(blocks[current]?.to ?? 0)
    current = firstIndex(blocks, index + 1, (block) => block.start) - 1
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
  /** Index in `tagStarts` of the first one at or after the scan position. */
  let nextTagStart = 0
  /** Where the scan goes on from `from`: there, or a later HTML block start when nothing in between counts. */
  const jump = (from: number) => {
    if (depth !== 0) return from
    // Settles the block the scan has left, so a construct it closed gets its end.
    reach(from)
    if (closed.length > 0) return from
    while ((tagStarts[nextTagStart] ?? Number.POSITIVE_INFINITY) < from) nextTagStart++
    const tagStart = tagStarts[nextTagStart]
    if (tagStart === undefined) return html.length
    const restart = restarts[firstIndex(restarts, tagStart + 1, (start) => start) - 1] ?? 0
    if (restart <= from) return from
    // No scope or element of `name` is open at a top-level HTML block start with no element of `name` open.
    popEnded(restart)
    nextScope = firstIndex(scopes, restart, (scope) => scope.start)
    nextWrapper = firstIndex(wrappers, restart, (start) => start)
    reach(restart)
    return restart
  }
  scanTags(
    html,
    restarts,
    () => depth === 0,
    (start, end, tagName, closing) => {
      while ((wrappers[nextWrapper] ?? Number.POSITIVE_INFINITY) < start) nextWrapper++
      if (wrappers[nextWrapper] !== start) tags.push({ start, name: tagName, closing })
      const nextBlock = blocks[firstIndex(blocks, start + 1, (block) => block.start)]
      const acrossBlocks = (nextBlock?.start ?? end) < end
      if (acrossBlocks) unsure.push(start)
      // An input the sanitizer drops counts as markup dropped with its text, off the allow-list.
      if (tagName === 'input' && !closing && dropsInput(html, start, end))
        tags.push({ start, name: '', closing: false })
      if (tagName !== name) return
      reach(start)
      enterScopes(start)
      const top = stack.at(-1)
      if (top?.table) return
      const block = blocks[current]
      const opener = !closing && block?.htmlBlock && block.start === start ? block : undefined
      // A tag that the text of another block completes counts in the block holding its `>`.
      reach(end - 1)
      if (isVoid) {
        // No element opens, so the construct is closed with its start tag.
        if (opener) {
          const entry = { from: opener.from, start: opener.start, base: depth }
          openers.push(entry)
          closed.push(entry)
        }
      } else if (closing) {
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
          const entry = { from: opener.from, start: opener.start, base: depth }
          pending.push(entry)
          openers.push(entry)
        }
        depth++
      }
    },
    (start) => {
      tags.push({ start, name: '', closing: false })
    },
    jump,
  )
  reach(html.length)
  settle(blocks[current]?.to ?? 0)
  const matched = matchedTagRanges(tags)
  const constructs: FoundConstruct[] = []
  for (const { from, start, to, fallback } of openers) {
    const end = to ?? fallback
    if (end === undefined) continue
    // A nested construct ends before the one around it, so the ends are not in order: each is looked up.
    const after = blocks[firstIndex(blocks, end, (block) => block.to) + 1]?.start ?? html.length
    const firstTag = firstIndex(tags, start, (tag) => tag.start)
    const endTag = firstIndex(tags, after, (tag) => tag.start)
    const unsureTag = unsure[firstIndex(unsure, start, (at) => at)] ?? Number.POSITIVE_INFINITY
    const markup = textMarkup[firstIndex(textMarkup, start, (at) => at)] ?? Number.POSITIVE_INFINITY
    const footnote = footnotes[firstIndex(footnotes, start, (at) => at)] ?? Number.POSITIVE_INFINITY
    const reachMarkup = footnoteMarkup[firstIndex(footnoteMarkup, from, (at) => at)] ?? Number.POSITIVE_INFINITY
    const unsureNow = unsureTag < after || markup < after || (footnote < after && reachMarkup < end)
    constructs.push({ from, to: end, renders: matched(firstTag, endTag), unsure: unsureNow })
  }
  return constructs
}

/**
 * Where each `<` that a letter, `!`, `?` or `/` follows lies in the reach of a footnote (`FOOTNOTE`) in `source`, as
 * written, ascending: markup that markdown-it-footnote may carry out of place. An inline `^[…]` reaches over its
 * bracketed span, to its matching `]`, else to the end of its paragraph (a blank line). A definition `[^label]:`
 * reaches from its line through the following lines up to a blank line followed by a line indented less than 4
 * columns, as markdown-it-footnote reads a definition on through lazy lines and lines indented 4 or more columns
 * after a blank line, which lezer may read as code or as other blocks; a `<` in code or a code span counts too, which
 * is safe. A plain reference `[^1]` moves nothing, so markup outside every reach, a construct's own tags included,
 * does not count. One pass over the text: an inline footnote or a definition that starts inside the reach of an
 * earlier definition is skipped, as that reach already holds its own; an inline footnote that starts inside an
 * earlier inline span is skipped too, and a definition that starts inside one is scanned from that span's end.
 */
function footnoteReachMarkup(source: string): number[] {
  const markup: number[] = []
  /** Where the markup before is collected. */
  let covered = 0
  /** Where the last definition's reach ends; a definition that starts before it reaches no further. */
  let definitionEnd = 0
  /** The next `<` the search reads, or -1; it only moves forward, so every reach's search together reads the note once. */
  let nextLt = source.indexOf('<')
  const collect = (from: number, to: number) => {
    const start = Math.max(from, covered)
    if (nextLt !== -1 && nextLt < start) nextLt = source.indexOf('<', start)
    for (; nextLt !== -1 && nextLt < to; nextLt = source.indexOf('<', nextLt + 1)) {
      if (/^[A-Za-z!?/]$/.test(source.charAt(nextLt + 1))) markup.push(nextLt)
    }
    covered = Math.max(covered, to)
  }
  const lineEnd = (at: number) => {
    const end = source.indexOf('\n', at)
    return end === -1 ? source.length : end
  }
  const blank = (from: number, to: number) => /^[ \t]*$/.test(source.slice(from, to))
  const indent = (from: number) => {
    let column = 0
    for (let at = from; ; at++) {
      const char = source.charAt(at)
      if (char === ' ') column++
      else if (char === '\t') column += 4 - (column % 4)
      else return column
    }
  }
  for (const match of source.matchAll(new RegExp(FOOTNOTE.source, 'g'))) {
    const start = match.index
    if (match[0] === '^[') {
      if (start < covered) continue
      let depth = 1
      let at = start + 2
      for (; at < source.length && depth > 0; at++) {
        const char = source.charAt(at)
        if (char === '\\') at++
        else if (char === '[') depth++
        else if (char === ']') depth--
        else if (char === '\n' && blank(at + 1, lineEnd(at + 1))) break
      }
      collect(start, at)
      continue
    }
    if (start < definitionEnd) continue
    // From the line that holds the later of the definition and the end of the inline span before (see above).
    let end = lineEnd(source.lastIndexOf('\n', Math.max(start + match[0].length - 1, covered) - 1) + 1)
    while (end < source.length) {
      const next = end + 1
      const nextEnd = lineEnd(next)
      if (blank(next, nextEnd)) {
        // The whole run of blank lines at once, so each is read once.
        let after = nextEnd + 1
        while (after < source.length && blank(after, lineEnd(after))) after = lineEnd(after) + 1
        if (after >= source.length || indent(after) < 4) break
        end = after - 1
      } else {
        end = nextEnd
      }
    }
    collect(start, end)
    definitionEnd = end
  }
  return markup
}

/**
 * A construct of one element (`elementConstructs`); `renders` is false when its tags keep it source (an `input` the
 * sanitizer drops among them), and `unsure` is true when the stand-in alone cannot tell that its widget keeps its
 * text: it holds a tag that starts in one block and ends in a later one, where markdown-it may write a quote that
 * ends an attribute value elsewhere, a `<` of text that may start markup markdown-it reads as HTML (`StandIn.textMarkup`),
 * or a footnote whose reach holds markup in its text, which markdown-it may write out of place (`footnoteReachMarkup`).
 */
interface FoundConstruct extends HtmlConstruct {
  renders: boolean
  unsure: boolean
}

/**
 * A start or end tag that `scanTags` read: where it starts in the HTML scanned and its name in lower case. Markup that
 * the browser drops with its text (`scanTags`'s `onDropped`: a comment, a bogus comment such as `<?…>`, `</>` or a tag
 * the text ends inside, or that a later HTML block cuts) is read as a tag with an empty name, which is off the
 * allow-list, so a construct holding one stays source.
 */
interface ReadTag {
  start: number
  name: string
  closing: boolean
}

/** The first index of `items`, ascending by `key`, whose key is at least `value`; `items.length` for none. */
function firstIndex<T>(items: readonly T[], value: number, key: (item: T) => number): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (key(items[middle] as T) < value) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * For the tags of one scan, in document order, a test of whether the tags from index `first` up to index `end`
 * (exclusive) are all on the allow-list (`OPENER_TAGS`) and matched: every start tag of a non-void element closed by
 * an end tag of its name, in nesting order, and no comment, no end tag without its start tag and no end tag of a void
 * element. One pass matches the tags of the whole scan with one stack of open elements and counts the faults: a tag
 * off the allow-list (a comment included), an end tag of a void element, and an end tag that does not close the
 * innermost open element. Up to a
 * fault, the stack above the elements open at `first` holds just what the tags from `first` opened, so they match
 * when none of them is a fault, as many elements are open at `end` as at `first`, and the innermost element open at
 * `first` is not closed before `end`. Each test then takes constant time, so the nested constructs of a scan cost
 * no tag reads of their own.
 */
function matchedTagRanges(tags: readonly ReadTag[]): (first: number, end: number) => boolean {
  const count = tags.length
  /** Number of faults before each index. */
  const faults = new Int32Array(count + 1)
  /** Number of open elements before each index. */
  const depth = new Int32Array(count + 1)
  /** Index of the start tag of the innermost element open before each index, or -1. */
  const innermost = new Int32Array(count + 1)
  /** Index of the end tag that closes the element each start tag opens; `count` while it is not closed. */
  const closedAt = new Int32Array(count).fill(count)
  const open: number[] = []
  tags.forEach(({ name, closing }, index) => {
    depth[index] = open.length
    innermost[index] = open.at(-1) ?? -1
    let fault = false
    if (!OPENER_TAGS.has(name)) {
      fault = true
    } else if (VOID_ELEMENTS.has(name)) {
      fault = closing
    } else if (!closing) {
      open.push(index)
    } else if (tags[open.at(-1) ?? -1]?.name === name) {
      closedAt[open.pop() as number] = index
    } else {
      fault = true
    }
    faults[index + 1] = (faults[index] as number) + (fault ? 1 : 0)
  })
  depth[count] = open.length
  innermost[count] = open.at(-1) ?? -1
  return (first, end) => {
    const outer = innermost[first] as number
    return (
      faults[end] === faults[first] &&
      depth[end] === depth[first] &&
      (outer === -1 || (closedAt[outer] as number) >= end)
    )
  }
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

/** A node of `HTML_SCOPES` and its part of `html`, from its start to its end. */
interface StandInScope {
  kind: 'element' | 'table'
  start: number
  end: number
}

/** The stand-in HTML of a document (`standInHtml`). */
interface StandIn {
  /** The document's text. */
  source: string
  html: string
  blocks: StandInBlock[]
  scopes: StandInScope[]
  /** Where each `<block>` and `</block>` that stands in for markdown-it's block tags starts in `html`, ascending. */
  wrappers: number[]
  /**
   * Where each `<` of text that a letter, `!`, `?` or `/` follows is in `html`, blanked, ascending, outside code and
   * outside what markdown-it reads no HTML in (`readsNoHtml`): lezer read no HTML there, but markdown-it may (a
   * lowercase declaration `<!doctype x>`, a comment in a subscript run, an autolink that lezer reads over a comment, a
   * comment in the title of a link or image whose destination markdown-it refuses, or of a link right after an
   * unescaped `^`, which markdown-it reads as an inline footnote), or HTML that lezer reads in an image's label, which
   * the stand-in writes as text, as markdown-it writes it into the `alt` attribute. A link reference definition that
   * holds such a `<` and that markdown-it does not read as lezer does (`readsDefinition`), or whose label starts with
   * `^` (a footnote definition to markdown-it), adds one offset, where it would be, and so does each block that starts
   * in the HTML block markdown-it reads from a self-closing tag line paragraph, from
   * that line to the first blank line below it (`selfClosingRunEnd`), at the start of that block, unless lezer reads
   * that block as an HTML block that ends there too: markdown-it reads that block as part of the paragraph's HTML
   * block, code and all, and what follows the blank line as Markdown, though a lezer block may run on through it.
   */
  textMarkup: number[]
  /**
   * Where each top-level block other than HTML or code that holds a footnote (`FOOTNOTE`) starts, and each footnote
   * definition, ascending. markdown-it moves a footnote to the footnotes section, so a construct holding one gets the
   * rendered check when markup in its text lies in a footnote's reach (`footnoteReachMarkup`), which the footnote may
   * carry out of place; a footnote whose reach holds no markup moves no tag, so its construct needs no check.
   */
  footnotes: number[]
  /** `footnoteReachMarkup` of `source`, or empty when no block holds a footnote. */
  footnoteMarkup: number[]
}

/**
 * The text that stands in for the HTML markdown-it renders for the document (see `htmlConstructs`), with its
 * top-level blocks, one line break apart, and its scopes in document order. One walk of the syntax tree, with
 * no recursion, so a deeply nested quote or list cannot overflow the call stack.
 */
function standInHtml(state: EditorState): StandIn {
  const doc = state.doc
  // One copy of the text: a `sliceDoc` per node costs a facet lookup and a descent of the document tree.
  const source = doc.toString()
  let html = ''
  const blocks: StandInBlock[] = []
  const scopes: StandInScope[] = []
  const wrappers: number[] = []
  const textMarkup: number[] = []
  const footnotes: number[] = []
  /** The scopes the walk is in, innermost last. */
  const inScopes: StandInScope[] = []
  /** The document offset up to which the text of the nodes entered is in `html`. */
  let at = 0
  /** Nodes entered and not yet left, the Document left out. */
  let level = 0
  /**
   * The end of the HTML block that markdown-it reads from the last self-closing tag line paragraph
   * (`selfClosingRunEnd`), or -1 for none: a top-level block that starts up to there may be HTML to markdown-it.
   */
  let runEnd = -1
  let offListLine = -1
  /** The start of the paragraph whose nearest ListItem is `itemOf`, so a paragraph's ancestors are walked once. */
  let itemFor = -1
  let itemOf: SyntaxNode | null = null
  /** Images entered and not yet left: markdown-it writes an image's label as its `alt` text, HTML and all. */
  let imageDepth = 0
  const read = (from: number, to: number) => source.slice(from, to)
  /**
   * Writes the source up to `to` as text; `code` when it is the content of a `TEXT_NODES` node or of one that
   * markdown-it reads no HTML in (`readsNoHtml`), so no `<` of it goes to `textMarkup`.
   */
  const text = (to: number, code = false) => {
    const part = source.slice(at, to)
    if (!code) {
      for (let index = part.indexOf('<'); index !== -1; index = part.indexOf('<', index + 1)) {
        if (/^[A-Za-z!?/]$/.test(source.charAt(at + index + 1))) textMarkup.push(html.length + index)
      }
    }
    html += escapedText(part)
    at = to
  }
  const close = (node: SyntaxNodeRef, code = false) => {
    text(node.to, code)
    if (node.type.is('Block')) {
      wrappers.push(html.length)
      html += '</block>'
    }
    if (HTML_SCOPES[node.name]) (inScopes.pop() as StandInScope).end = html.length
  }
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Document') return
      if (level > 0) text(node.from)
      if (node.name === 'LinkReference') {
        // A top-level definition is a block of its own, so its offsets fall in no construct before or after it.
        if (level === 0) {
          if (blocks.length > 0) html += '\n'
          blocks.push({
            start: html.length,
            htmlBlock: false,
            from: doc.lineAt(node.from).from,
            to: doc.lineAt(node.to).to,
          })
        }
        // markdown-it writes no HTML for a definition it reads; one it refuses becomes a paragraph, HTML and all.
        // A definition in a self-closing tag line's HTML block is part of that block to markdown-it.
        if (
          node.from <= runEnd ||
          (/<[A-Za-z!?/]/.test(read(node.from, node.to)) &&
            (read(node.from, node.from + 2) === '[^' || !readsDefinition(state, node, read)))
        ) {
          textMarkup.push(html.length)
        }
        if (read(node.from, node.from + 2) === '[^') footnotes.push(html.length)
        at = node.to
        return false
      }
      /** A paragraph that markdown-it reads as an HTML block (`SELF_CLOSING_LINE`), written as an HTML block is. */
      let htmlParagraph = false
      if (level === 0) {
        if (blocks.length > 0) html += '\n'
        at = node.from
        htmlParagraph =
          node.name === 'Paragraph' &&
          source.charAt(node.from) === '<' &&
          SELF_CLOSING_LINE.test(source.slice(node.from, doc.lineAt(node.from).to))
        const htmlBlock = htmlParagraph || node.name === 'HTMLBlock'
        blocks.push({ start: html.length, htmlBlock, from: doc.lineAt(node.from).from, to: doc.lineAt(node.to).to })
        // markdown-it's HTML block from a self-closing tag line runs on to a blank line, through every block that
        // lezer starts there (a fence, heading, quote or list), so code there may be HTML to it: the construct gets
        // the rendered check. Only an HTML block that ends before that blank line is written raw as markdown-it reads
        // it; one that runs on through it (a `<pre` holding a blank line) is Markdown to markdown-it after the blank.
        if (node.from <= runEnd) {
          if (!(htmlParagraph || HTML_NODES[node.name]) || node.to > runEnd) textMarkup.push(html.length)
        } else {
          runEnd = htmlParagraph ? selfClosingRunEnd(doc, node.from) : -1
        }
        if (
          !(htmlParagraph || HTML_NODES[node.name] || TEXT_NODES[node.name]) &&
          FOOTNOTE.test(source.slice(node.from, node.to))
        ) {
          footnotes.push(html.length)
        }
      }
      if (imageDepth > 0 && HTML_NODES[node.name]) {
        text(node.to)
        return false
      }
      // An off-list tag in prose is text in the widget (`offListText`): written as escaped text, no markup. One alone
      // on its line (after quote marks or list markers) is an HTML block to markdown-it, not inline HTML, so it stays
      // raw and the construct gets the rendered check.
      if (node.name === 'HTMLTag' && level > 0 && isOffListTag(read(node.from, node.to))) {
        const line = doc.lineAt(node.from)
        // A later tag on a line already handled has an earlier tag's `<` in its prefix, so it never starts the line.
        const startsLine =
          line.from !== offListLine && /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*$/.test(source.slice(line.from, node.from))
        offListLine = line.from
        const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(read(node.from, node.to))?.[1]?.toLowerCase() ?? ''
        // markdown-it's type 7 block (any tag alone on its line) cannot interrupt a paragraph, so on a paragraph's
        // later line such a tag is inline HTML. Its type 6 block (a block name) can interrupt one, so a block name at
        // an indent under four columns still starts an HTML block there.
        const paragraph = node.node.parent
        const continuation = startsLine && paragraph?.name === 'Paragraph' && paragraph.from < node.from
        // Inside a list item the indent counts from the item's content column (after its marker and spaces).
        if (continuation && paragraph.from !== itemFor) {
          itemFor = paragraph.from
          itemOf = null
          for (let up: SyntaxNode | null = paragraph; up && !itemOf; up = up.parent)
            if (up.name === 'ListItem') itemOf = up
        }
        const item = continuation ? itemOf : null
        const prefix = continuation ? source.slice(line.from, node.from) : ''
        let deep = false
        if (continuation && item) {
          const mark = item.firstChild
          const markLine = doc.lineAt(item.from)
          const content = mark ? mark.to - markLine.from + 1 : 0
          deep = /^[ \t]*$/.test(prefix) && (prefix.includes('\t') || prefix.length - content >= 4)
        } else if (continuation) {
          let count = 0
          let sawTab = false
          for (let i = prefix.length - 1; i >= 0; i--) {
            const ch = prefix.charCodeAt(i)
            if (ch === 9) sawTab = true
            else if (ch !== 32) break
            count++
          }
          deep = sawTab || count >= 4
        }
        const alone =
          startsLine &&
          !deep &&
          (MARKDOWN_IT_BLOCK_NAMES.has(name) || (!continuation && source.slice(node.to, line.to).trim() === ''))
        if (!alone) {
          html += escapedText(source.slice(at, node.to))
          at = node.to
          return false
        }
        textMarkup.push(html.length)
      }
      if (htmlParagraph || HTML_NODES[node.name]) {
        html += source.slice(node.from, node.to)
        at = node.to
        return false
      }
      const kind = HTML_SCOPES[node.name]
      if (kind) {
        const scope = { kind, start: html.length, end: html.length }
        scopes.push(scope)
        inScopes.push(scope)
      }
      if (node.type.is('Block')) {
        wrappers.push(html.length)
        html += '<block>'
      }
      if (QUOTED_MARKUP[node.name]) html += '"">'
      // A `<` that markdown-it reads as text, as lezer does (`readsNoHtml`), starts no markup in either parser.
      if (TEXT_NODES[node.name] || readsNoHtml(node, read)) {
        close(node, true)
        return false
      }
      if (node.name === 'Image') imageDepth++
      level++
    },
    leave(node) {
      if (node.name === 'Document') return
      level--
      if (node.name === 'Image') imageDepth--
      close(node)
    },
  })
  const footnoteMarkup = footnotes.length > 0 ? footnoteReachMarkup(source) : []
  return { source, html, blocks, scopes, wrappers, textMarkup, footnotes, footnoteMarkup }
}

/**
 * Whether markdown-it reads `node`, a lezer `LinkReference`, as the definition lezer reads there: the note's
 * definitions (`noteDefinitions`) hold its label with the target its destination and title give (`definitionTarget`).
 * Otherwise markdown-it may read its lines as a paragraph, as it does a definition whose destination it refuses
 * (`javascript:`) or whose title it cannot read. A later definition of a label that an earlier one defines differently
 * counts as unread, which is safe. `read` gives the document's text between two offsets.
 */
function readsDefinition(state: EditorState, node: SyntaxNodeRef, read: (from: number, to: number) => string): boolean {
  let label: string | undefined
  let destination: string | undefined
  let title: string | undefined
  for (let child = node.node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'LinkLabel') label = read(child.from + 1, child.to - 1)
    else if (child.name === 'URL') destination = read(child.from, child.to)
    else if (child.name === 'LinkTitle') title = read(child.from, child.to)
  }
  if (label === undefined || destination === undefined) return false
  const target = definitionTarget(destination, title)
  const references = noteDefinitions(state).definitions.references
  const key = normalizeReference(label)
  const known = Object.hasOwn(references, key) ? references[key] : undefined
  return target !== undefined && known?.href === target.href && known.title === target.title
}

/**
 * Calls `onTag` with the start, the end (after its `>`), the name (in lower case) and the kind of each start and end
 * tag that the browser's HTML tokenizer reads in `html`, and `onDropped` with the start of each piece of markup that
 * the browser drops with its text: a comment (`<!--`), a bogus comment (`<?…`, `<!…` such as `<![CDATA[…`, and `</`
 * before a character other than a letter or `>`), `</>`, and a tag that the text ends inside, which is no tag; in one
 * linear pass. Like that tokenizer it skips comments (`<!-->` and `<!--->` are whole comments, `-->` and `--!>` end
 * one), bogus comments up to the first `>`, attribute values (quoted only right after `=`), and the content of
 * raw-text elements up to an end tag of the same name (script with its escaped and double-escaped states; plaintext
 * runs to the end). A tag name runs to a space, `/` or `>`. When a skip would run past an offset of `restarts`
 * (ascending) and `mayRestart()` holds, scanning starts afresh at that offset instead (a tag cut there is no tag, and
 * `onDropped` gets its start, as the text before that offset ends inside it); the skip then scans no further than that
 * offset, so each character is scanned a bounded number of times. `jump`, when given, gets each offset the scan would
 * go on from and returns where it goes on instead (that offset or a later one).
 */
function scanTags(
  html: string,
  restarts: readonly number[],
  mayRestart: () => boolean,
  onTag: (start: number, end: number, name: string, closing: boolean) => void,
  onDropped: (start: number) => void,
  jump: (from: number) => number = (from) => from,
): void {
  let nextRestart = 0
  /** The first offset of `restarts` after `from` when scanning may start afresh there, else the text's length. */
  const limitAfter = (from: number) => {
    if ((restarts[nextRestart] ?? Number.POSITIVE_INFINITY) <= from) {
      nextRestart = firstIndex(restarts, from + 1, (start) => start)
    }
    return mayRestart() ? (restarts[nextRestart] ?? html.length) : html.length
  }
  for (let at = html.indexOf('<', jump(0)); at !== -1; ) {
    const next = html.charAt(at + 1)
    let resume: number
    if (next === '!' || next === '?') {
      onDropped(at)
      const limit = limitAfter(at)
      resume =
        next === '!' && html.startsWith('--', at + 2)
          ? commentEnd(html, at + 4, limit)
          : bogusCommentEnd(html, at + 2, limit)
    } else {
      const closing = next === '/'
      const nameFrom = closing ? at + 2 : at + 1
      const first = html.charAt(nameFrom)
      if (!/^[a-z]$/i.test(first)) {
        // `<` before a non-letter is text; `</>` is dropped, and `</` before any other non-letter starts a bogus comment.
        if (closing && first !== '') onDropped(at)
        resume = !closing ? at + 1 : first === '>' ? nameFrom + 1 : bogusCommentEnd(html, nameFrom, limitAfter(at))
      } else {
        let nameTo = nameFrom + 1
        while (nameTo < html.length && !endsTagName(html.charAt(nameTo))) nameTo++
        const limit = limitAfter(at)
        const end = tagEnd(html, nameTo, limit)
        if (end !== -1) {
          const name = html.slice(nameFrom, nameTo).toLowerCase()
          onTag(at, end, name, closing)
          resume = closing ? end : rawTextEnd(html, name, end, limitAfter(at))
        } else {
          // A tag cut at a restart is no tag, and the text before the restart ends inside it.
          onDropped(at)
          if (limit === html.length) return
          resume = limit
        }
      }
    }
    at = html.indexOf('<', jump(Math.min(resume, limitAfter(at))))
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
 * comes first. `onAttribute`, when given, gets the name (as written) and the value (as written, without its quotes;
 * empty for none) of each attribute in order.
 */
function tagEnd(
  html: string,
  from: number,
  limit: number,
  onAttribute?: (name: string, value: string) => void,
): number {
  let at = from
  while (at < limit) {
    const char = html.charAt(at)
    if (char === '>') return at + 1
    const nameFrom = at
    at++
    if (char === '/' || isHtmlSpace(char)) continue
    // An attribute name, whose first character may be `=`, runs to a space, `/`, `>` or `=`.
    while (at < limit && !endsTagName(html.charAt(at)) && html.charAt(at) !== '=') at++
    const nameTo = at
    while (at < limit && isHtmlSpace(html.charAt(at))) at++
    if (at >= limit || html.charAt(at) !== '=') {
      onAttribute?.(html.slice(nameFrom, nameTo), '')
      continue
    }
    at++
    while (at < limit && isHtmlSpace(html.charAt(at))) at++
    const quote = html.charAt(at)
    if (at < limit && (quote === '"' || quote === "'")) {
      const close = indexBefore(html, quote, at + 1, limit)
      if (close === -1) return -1
      onAttribute?.(html.slice(nameFrom, nameTo), html.slice(at + 1, close))
      at = close + 1
    } else {
      const valueFrom = at
      while (at < limit && html.charAt(at) !== '>' && !isHtmlSpace(html.charAt(at))) at++
      onAttribute?.(html.slice(nameFrom, nameTo), html.slice(valueFrom, at))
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
