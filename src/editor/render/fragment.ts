import type { Env, MarkdownIt, Token } from 'markdown-it'

import { HTML_POLICY } from '../../shared/html-policy.ts'
import { codeBlockHtml, createMarkdownIt, escapeHtml, fenceLanguage, mathBlockHtml } from '../../shared/markdown-it.ts'
import { renderMath } from './math.ts'
import { sanitizeHtmlFragment } from './sanitize.ts'

export interface FragmentOptions {
  /** URL for a relative image `src` as written in the note (`images/a.png`). */
  resolveAssetUrl(path: string): string
  /** Prefix for every kept id and `#…` link (see `SanitizeHooks.idPrefix`); unset, ids stay as written. */
  idPrefix?: string
  /** Render `source` as inline content: markdown-it's inline token alone (from `parseInline`), with no paragraph or other block around it and no footnotes section after it — `renderInline` would also render an inline footnote's footnotes section. */
  inline?: boolean
  /**
   * `false` renders with linkify off, as markdown-it renders text inside a link (the text of a Markdown link, or
   * text between an `<a …>` and its `</a>`), where it turns no URL into a link of its own; unset, linkify is on,
   * as in the export.
   */
  linkify?: boolean
  /**
   * The note's definitions (`readDefinitions`), so a reference link or image in `source` whose definition is
   * elsewhere in the note renders as in the export. Only the link references are read: a footnote reference still
   * renders against the definitions in `source` alone. Unset, `source` renders with its own definitions only.
   */
  definitions?: NoteDefinitions
}

/** Per-render state handed to the markdown-it rules through `env`. */
interface FragmentEnv extends Env {
  /** TeX of each math slot and whether it is display math, rendered with KaTeX after sanitising. */
  math: { tex: string; display: boolean }[]
  /** Random per render, so a note cannot forge a slot token or a note HTML mark. */
  nonce: string
  /** Wraps the HTML of each `html_block` and `html_inline` token in note HTML marks (`fragmentHtml`). */
  marks?: boolean
  /** Writes an `html_inline` tag off the allow-list as escaped text (block renders; not `inline` renders). */
  offListText?: boolean
}

/**
 * Around the note's own HTML in a render that `fragmentHtml` marks: `\uE002` and `\uE003` (private-use characters,
 * none of `<`, `>` or a quote), each followed by the render's nonce, so no note text, entity or definition can forge
 * one.
 */
const NOTE_HTML_START = '\uE002'
const NOTE_HTML_END = '\uE003'

/** Six random bytes as hex, for one render (`FragmentEnv.nonce`). */
function randomNonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** The tag name of an HTML tag as markdown-it reads one (`<name` then a space, `/` or `>`), else no match: `<a_b …>` is text. */
const TAG_NAME = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/

/** The allow-listed tag names (`HTML_POLICY.allowedTags`). */
const ALLOWED = new Set(HTML_POLICY.allowedTags)

/**
 * Whether `tag`, the text of an `html_inline` token, is a start or end tag of an element off the allow-list
 * (`<x-tag />`, `</x-tag>`). In a block widget's prose such a tag renders as its own escaped text, never as markup.
 */
export function isOffListTag(tag: string): boolean {
  const name = TAG_NAME.exec(tag)?.[1]
  return name !== undefined && !ALLOWED.has(name.toLowerCase())
}

/**
 * An `html_block` or `html_inline` token's HTML as markdown-it writes it, marked when `env` asks for it. With
 * `env.offListText`, an `html_inline` tag off the allow-list is written as escaped text and left unmarked.
 */
function noteHtml(tokens: Token[], index: number, _options: unknown, env?: Env): string {
  const token = tokens[index]
  const content = token?.content ?? ''
  const fragmentEnv = env as FragmentEnv | undefined
  if (fragmentEnv?.offListText && token?.type === 'html_inline' && isOffListTag(content)) return escapeHtml(content)
  if (!fragmentEnv?.marks) return content
  return `${NOTE_HTML_START}${fragmentEnv.nonce}${content}${NOTE_HTML_END}${fragmentEnv.nonce}`
}

function slot(env: FragmentEnv, tex: string, display: boolean): string {
  env.math.push({ tex, display })
  return `\uE000${env.nonce}:${env.math.length - 1}\uE001`
}

/**
 * A markdown-it instance for the live preview: the note configuration with linkify on or off, the editor's math and
 * fence rules, each `html_inline` token's offset, and the note HTML marks of `fragmentHtml`. Built once per linkify
 * setting, so no call changes the options of an instance another call uses.
 */
function createFragmentMarkdownIt(linkify: boolean): MarkdownIt {
  const md = createMarkdownIt().set({ linkify })
  // Each `html_inline` token records where it starts in the source it was read from (`meta.from`), so the live
  // preview can tell which tags markdown-it reads as HTML (`readInline`); what renders is unchanged. The wrapper
  // reads the rule from the ruler's private `__rules__` list, so a markdown-it without it fails at module load.
  const htmlInline = md.inline.ruler.__rules__.find((rule) => rule.name === 'html_inline')?.fn
  if (!htmlInline) throw new Error('markdown-it has no html_inline rule')
  md.inline.ruler.at('html_inline', (state, silent) => {
    const from = state.pos
    if (!htmlInline(state, silent)) return false
    const token = state.tokens.at(-1)
    if (!silent && token) token.meta = { from }
    return true
  })
  md.renderer.rules.html_block = noteHtml
  md.renderer.rules.html_inline = noteHtml
  // `env` is always the `FragmentEnv` that `renderMarkdownFragment` passes to `render`.
  md.renderer.rules.math_inline = (tokens, index, _options, env) => {
    const token = tokens[index]
    return token ? slot(env as FragmentEnv, token.content, token.markup === '$$') : ''
  }
  md.renderer.rules.math_block = (tokens, index, _options, env) => {
    const token = tokens[index]
    return token ? mathBlockHtml(slot(env as FragmentEnv, token.content, true)) : ''
  }
  md.renderer.rules.fence = (tokens, index, _options, env) => {
    const token = tokens[index]
    if (!token) return ''
    const language = fenceLanguage(token)
    if (language === 'math') return mathBlockHtml(slot(env as FragmentEnv, token.content, true))
    return codeBlockHtml(language, escapeHtml(token.content))
  }
  return md
}

/** The instances for linkify on (the export's setting) and off; `linkify: false` in the options picks the second. */
const linkified = createFragmentMarkdownIt(true)
const unlinkified = createFragmentMarkdownIt(false)

/**
 * `source` (Markdown, e.g. one HTML construct of a note) rendered for the live preview with the export's
 * markdown-it configuration, as a new DocumentFragment: the HTML goes through `sanitizeHtmlFragment`,
 * a relative image `src` becomes `resolveAssetUrl`'s URL, a relative link `href` stays as written, and
 * fenced code other than ```` ```math ```` (mermaid included) stays escaped text in `<pre class="code-block">`
 * without syntax colours, and a ```` ```math ```` fence renders as KaTeX block math, as in the export.
 * Math is rendered with the editor's KaTeX call and inserted after sanitising, through slot tokens
 * carrying a per-render random nonce. A reference link or image renders against `definitions` (the note's) and the
 * definitions in `source`; a footnote reference renders against the definitions in `source` alone.
 * With `inline` set, `source` renders as inline content, as markdown-it renders the text of a paragraph, and an
 * inline footnote (`^[…]`) as its reference alone, with no footnotes section; with `linkify: false`, it renders
 * with linkify off, as markdown-it renders text inside a link.
 */
export function renderMarkdownFragment(source: string, options: FragmentOptions): DocumentFragment {
  const nonce = randomNonce()
  const env: FragmentEnv = { math: [], nonce }
  const html = markdownHtml(source, options, env)
  const fragment = sanitizeHtmlFragment(html, { image: options.resolveAssetUrl, idPrefix: options.idPrefix })
  if (env.math.length > 0) fillMathSlots(fragment, env)
  return fragment
}

/** markdown-it's HTML for a fragment (`fragmentHtml`) and where the note's own HTML is in it. */
export interface FragmentHtml {
  html: string
  /**
   * Where each `html_block` and `html_inline` token's HTML (the note's HTML as written, and a task list item's
   * checkbox) starts and ends in `html`, as flat start, end pairs, ascending; markdown-it writes every other tag.
   */
  noteHtml: number[]
}

/**
 * The HTML that `renderMarkdownFragment` sanitizes for `source` with these options, before sanitising: markdown-it's
 * output with each math formula as a slot token, which holds no `<`, `>` or quote, and where the note's own HTML is in
 * it. The marks it renders with to find that HTML carry a per-render nonce and are taken out again, so `html` is the
 * widget's HTML.
 */
export function fragmentHtml(
  source: string,
  options: Pick<FragmentOptions, 'definitions' | 'inline' | 'linkify'>,
): FragmentHtml {
  const nonce = randomNonce()
  const marked = markdownHtml(source, options, { math: [], nonce, marks: true })
  // The marks alternate, as no note HTML renders inside another: odd pieces are the note's HTML.
  const pieces = marked.split(new RegExp(`[${NOTE_HTML_START}${NOTE_HTML_END}]${nonce}`))
  const noteHtml: number[] = []
  let length = 0
  pieces.forEach((piece, index) => {
    if (index % 2 === 1) noteHtml.push(length, length + piece.length)
    length += piece.length
  })
  return { html: pieces.join(''), noteHtml }
}

/** markdown-it's HTML for `source` (`renderMarkdownFragment`), its math slots recorded in `env`. */
function markdownHtml(
  source: string,
  options: Pick<FragmentOptions, 'definitions' | 'inline' | 'linkify'>,
  env: FragmentEnv,
): string {
  // A layer over the note's references, not a copy (constant time per render): markdown-it reads the inherited
  // entries and adds the definitions it reads in `source` to the layer, leaving the note's object unchanged.
  if (options.definitions) env.references = Object.create(options.definitions.references)
  const md = options.linkify === false ? unlinkified : linkified
  // In inline mode only the inline token renders: the footnote plugin appends a footnotes section after it for an
  // inline footnote (`^[…]`), which would show inside the line.
  if (options.inline) return md.renderer.render(md.parseInline(source, env).slice(0, 1), md.options, env)
  env.offListText = true
  return md.render(source, env)
}

/** The definitions of a note that markdown-it reads in every block of it: link references and footnotes. */
export interface NoteDefinitions {
  /** The link reference definitions whose destination markdown-it accepts, by normalized label. */
  references: NonNullable<Env['references']>
  /** The footnote labels, keyed `:label` as the footnote plugin keys them. */
  footnotes: Record<string, number>
}

/** The definitions in `note` (a whole note), read with markdown-it's block rules alone. */
export function readDefinitions(note: string): NoteDefinitions {
  const env: Env = {}
  linkified.block.parse(note.replaceAll('\0', '\uFFFD'), linkified, env, [])
  const footnotes = (env.footnotes as { refs?: Record<string, number> } | undefined)?.refs ?? {}
  return { references: env.references ?? {}, footnotes }
}

/**
 * The labels, normalized as markdown-it normalizes them (`normalizeReference`), that markdown-it's link and image
 * rules look up as a reference in `source` read alone, as `renderMarkdownFragment` reads it: `source` is read twice
 * with link references that record each label read during the inline phase, once with no label resolving and once
 * with every label resolving. The reference block rule's duplicate check, which reads a definition's own label, is
 * not recorded, so a definition in `source` that nothing in it uses gives no label. markdown-it's other inline rules
 * read a code span, inline math, an autolink or inline HTML first, so a bracket in one gives no label. Which labels it
 * looks up hangs on which resolve (a resolved link inside a link text keeps the outer text from being a link, a
 * resolved reference link keeps its text from being read as other inline content), so the two reads together give
 * the labels a read with the note's definitions looks up.
 */
export function lookedUpReferences(source: string): string[] {
  const labels = new Set<string>()
  const text = source.replaceAll('\0', '\uFFFD')
  const rules = linkified.core.ruler.__rules__.filter((rule) => rule.enabled)
  for (const resolved of [undefined, { href: '', title: '' }]) {
    let recording = false
    const references = new Proxy<NonNullable<Env['references']>>(
      {},
      {
        get(_target, label) {
          if (recording && typeof label === 'string') labels.add(label)
          return resolved
        },
      },
    )
    const state = new linkified.core.State(text, linkified, { references })
    for (const rule of rules) {
      recording = rule.name === 'inline'
      rule.fn(state)
    }
  }
  return [...labels]
}

/** A link label as markdown-it normalizes it to look up a reference definition (`NoteDefinitions.references`). */
export const normalizeReference: (label: string) => string = linkified.utils.normalizeReference

/**
 * Whether markdown-it's link rule reads the `(` at `from` of `source`, right after a link text's `]`, as an inline
 * link that ends before `max`: an optional destination it accepts, an optional title, then `)`. Such a link looks no
 * reference definition up; otherwise the rule falls back to a reference by the link text.
 */
export function readsInlineLink(source: string, from: number, max: number): boolean {
  const skipSpace = (at: number) => {
    let pos = at
    while (pos < max && ' \t\n'.includes(source.charAt(pos))) pos++
    return pos
  }
  let pos = skipSpace(from + 1)
  if (pos >= max) return false
  const destination = linkified.helpers.parseLinkDestination(source, pos, max)
  if (destination.ok) {
    if (linkified.validateLink(linkified.normalizeLink(destination.str))) pos = destination.pos
    const start = pos
    pos = skipSpace(pos)
    const title = linkified.helpers.parseLinkTitle(source, pos, max)
    if (pos < max && start !== pos && title.ok) pos = skipSpace(title.pos)
  }
  return pos < max && source.charAt(pos) === ')'
}

/**
 * The target that markdown-it's reference rule reads from a link reference definition's destination and title as
 * written (`title` undefined for none), as `NoteDefinitions.references` holds it: the normalized `href` and the
 * `title`. `undefined` when it refuses either as a whole: a destination it does not accept (`javascript:`) or a title
 * it cannot read, such as a `(…)` title holding an unescaped `(`.
 */
export function definitionTarget(
  destination: string,
  title: string | undefined,
): { href: string; title: string } | undefined {
  const read = linkified.helpers.parseLinkDestination(destination, 0, destination.length)
  if (!read.ok || read.pos !== destination.length) return undefined
  const href = linkified.normalizeLink(read.str)
  if (!linkified.validateLink(href)) return undefined
  if (title === undefined) return { href, title: '' }
  const titleRead = linkified.helpers.parseLinkTitle(title, 0, title.length)
  return titleRead.ok && titleRead.pos === title.length ? { href, title: titleRead.str } : undefined
}

/**
 * markdown-it's inline tokens for `source` (the inline text of a paragraph or heading, or a part of it), read with
 * the note's `definitions` (unset, none) and linkify on or off (`linkify`, as `renderMarkdownFragment` takes it).
 * Each top-level `html_inline` token holds its offset in `source` in `meta.from`; one in an image label (in an image
 * token's `children`) holds its offset in the label text, which markdown-it parses on its own.
 */
export function readInline(source: string, options: { definitions?: NoteDefinitions; linkify?: boolean }): Token[] {
  const { definitions } = options
  // The footnote plugin numbers the labels it meets in `refs`, so each read writes to its own layer over them.
  const env: Env = definitions
    ? { references: definitions.references, footnotes: { refs: Object.create(definitions.footnotes) } }
    : {}
  const md = options.linkify === false ? unlinkified : linkified
  return md.parseInline(source, env)[0]?.children ?? []
}

/** Replaces each slot token in the text of `root` with its KaTeX markup. */
function fillMathSlots(root: Node, env: FragmentEnv): void {
  const token = new RegExp(`\uE000${env.nonce}:(\\d+)\uE001`)
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const texts: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node as Text)
  for (const text of texts) {
    // Split with a capture group: even entries are text, odd entries are slot indexes.
    const pieces = text.data.split(token)
    if (pieces.length === 1) continue
    const parts = document.createDocumentFragment()
    pieces.forEach((piece, i) => {
      const math = i % 2 === 1 ? env.math[Number(piece)] : undefined
      if (math) parts.append(katexNodes(math.tex, math.display))
      else if (i % 2 === 0) parts.append(piece)
    })
    text.replaceWith(parts)
  }
}

/** KaTeX's (trusted) markup for `tex`, parsed in an inert `<template>`. */
function katexNodes(tex: string, display: boolean): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = renderMath(tex, display)
  return template.content
}
