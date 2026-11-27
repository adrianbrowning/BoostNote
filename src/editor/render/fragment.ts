import type { Env } from 'markdown-it'

import { createMarkdownIt } from '../../shared/markdown-it.ts'
import { renderMath } from './math.ts'
import { sanitizeHtmlFragment } from './sanitize.ts'

export interface FragmentOptions {
  /** URL for a relative image `src` as written in the note (`images/a.png`). */
  resolveAssetUrl(path: string): string
  /** Prefix for every kept id and `#…` link (see `SanitizeHooks.idPrefix`); unset, ids stay as written. */
  idPrefix?: string
}

/** Per-render state handed to the markdown-it rules through `env`. */
interface FragmentEnv extends Env {
  /** TeX of each math slot and whether it is display math, rendered with KaTeX after sanitising. */
  math: { tex: string; display: boolean }[]
  /** Random per render, so a note cannot forge a slot token. */
  nonce: string
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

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
  return token ? `<div class="math-block">${slot(env as FragmentEnv, token.content, true)}</div>\n` : ''
}
md.renderer.rules.fence = (tokens, index, _options, env) => {
  const token = tokens[index]
  if (!token) return ''
  const language = token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  if (language === 'math') return `<div class="math-block">${slot(env as FragmentEnv, token.content, true)}</div>\n`
  const languageClass = language === '' ? '' : ` class="language-${escapeHtml(language)}"`
  return `<pre class="code-block"><code${languageClass}>${escapeHtml(token.content)}</code></pre>\n`
}

/**
 * `source` (Markdown, e.g. one HTML construct of a note) rendered for the live preview with the export's
 * markdown-it configuration, as a new DocumentFragment: the HTML goes through `sanitizeHtmlFragment`,
 * a relative image `src` becomes `resolveAssetUrl`'s URL, a relative link `href` stays as written, and
 * fenced code (mermaid too) stays escaped text in `<pre class="code-block">` without syntax colours.
 * Math is rendered with the editor's KaTeX call and inserted after sanitising, through slot tokens
 * carrying a per-render random nonce. A footnote reference renders against the definitions in `source` alone.
 */
export function renderMarkdownFragment(source: string, options: FragmentOptions): DocumentFragment {
  const nonce = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')
  const env: FragmentEnv = { math: [], nonce }
  const fragment = sanitizeHtmlFragment(md.render(source, env), {
    image: options.resolveAssetUrl,
    idPrefix: options.idPrefix,
  })
  if (env.math.length > 0) fillMathSlots(fragment, env)
  return fragment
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
