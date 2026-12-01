import type { Env } from 'markdown-it'

import { codeBlockHtml, createMarkdownIt, escapeHtml, fenceLanguage, mathBlockHtml } from '../../shared/markdown-it.ts'
import { renderMath } from './math.ts'
import { sanitizeHtmlFragment } from './sanitize.ts'

export interface FragmentOptions {
  /** URL for a relative image `src` as written in the note (`images/a.png`). */
  resolveAssetUrl(path: string): string
  /** Prefix for every kept id and `#…` link (see `SanitizeHooks.idPrefix`); unset, ids stay as written. */
  idPrefix?: string
  /** Render `source` as inline content (markdown-it `renderInline`): no paragraph or other block around it. */
  inline?: boolean
  /**
   * `false` renders with linkify off, as markdown-it renders the text of a link (its label), where it
   * turns no URL into a link of its own; unset, linkify is on, as in the export.
   */
  linkify?: boolean
}

/** Per-render state handed to the markdown-it rules through `env`. */
interface FragmentEnv extends Env {
  /** TeX of each math slot and whether it is display math, rendered with KaTeX after sanitising. */
  math: { tex: string; display: boolean }[]
  /** Random per render, so a note cannot forge a slot token. */
  nonce: string
}

function slot(env: FragmentEnv, tex: string, display: boolean): string {
  env.math.push({ tex, display })
  return `\uE000${env.nonce}:${env.math.length - 1}\uE001`
}

const md = createMarkdownIt()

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

/**
 * `source` (Markdown, e.g. one HTML construct of a note) rendered for the live preview with the export's
 * markdown-it configuration, as a new DocumentFragment: the HTML goes through `sanitizeHtmlFragment`,
 * a relative image `src` becomes `resolveAssetUrl`'s URL, a relative link `href` stays as written, and
 * fenced code other than ```` ```math ```` (mermaid included) stays escaped text in `<pre class="code-block">`
 * without syntax colours, and a ```` ```math ```` fence renders as KaTeX block math, as in the export.
 * Math is rendered with the editor's KaTeX call and inserted after sanitising, through slot tokens
 * carrying a per-render random nonce. A footnote reference renders against the definitions in `source` alone.
 * With `inline` set, `source` renders as inline content, as markdown-it renders the text of a paragraph;
 * with `linkify: false`, it renders with linkify off, as markdown-it renders the text of a link.
 */
export function renderMarkdownFragment(source: string, options: FragmentOptions): DocumentFragment {
  const nonce = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
  const env: FragmentEnv = { math: [], nonce }
  let html: string
  // One instance and its renderer rules for both: linkify goes off for this synchronous render only.
  const linkify = md.options.linkify
  if (options.linkify === false) md.set({ linkify: false })
  try {
    html = options.inline ? md.renderInline(source, env) : md.render(source, env)
  } finally {
    md.set({ linkify })
  }
  const fragment = sanitizeHtmlFragment(html, { image: options.resolveAssetUrl, idPrefix: options.idPrefix })
  if (env.math.length > 0) fillMathSlots(fragment, env)
  return fragment
}

/**
 * Whether markdown-it accepts `destination` (a link destination as written, `<…>` included) for a link or a
 * reference definition: unescaped and normalized as its link rules do, then through its `validateLink`, which
 * refuses `javascript:`, `vbscript:`, `file:` and non-image `data:` URLs.
 */
export function isLinkDestination(destination: string): boolean {
  const inner = destination.startsWith('<') && destination.endsWith('>') ? destination.slice(1, -1) : destination
  return md.validateLink(md.normalizeLink(md.utils.unescapeAll(inner)))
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
