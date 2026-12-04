import { randomBytes } from 'node:crypto'
import MarkdownIt, { type Env, type StateCore, type Token } from 'markdown-it'
import footnote from 'markdown-it-footnote'
import sanitizeHtml from 'sanitize-html'

import { renderMath } from '../editor/render/math.ts'
import { HTML_POLICY } from '../shared/html-policy.ts'
import { isRelativeLink, parentOf, relativeId, resolveNoteLink, splitNoteExtension } from '../shared/vault-ids.ts'
import { parseNoteText } from '../vault/frontmatter.ts'
import { highlight, loadLanguages } from './highlight.ts'
import { mathPlugin } from './math.ts'

export interface RenderOptions {
  /**
   * Replacement URL for a relative image `src` as written in the note (`./todo.assets/x.png`),
   * typically a `data:` URI; `undefined` keeps the link.
   */
  resolveImage?(src: string): Promise<string | undefined>
  /** Replacement for a relative link `href` (`other.md#x` → `other.html#x`); `undefined` keeps it. */
  rewriteLink?(href: string): string | undefined
  /** SVG of a mermaid diagram; a rejection is shown as an error box. Without it, diagrams stay code blocks. */
  renderMermaid?(source: string): Promise<string>
}

export interface RenderedMarkdown {
  /** Sanitised HTML of the body. */
  html: string
  /** Whether KaTeX markup is in `html` (the document then needs KaTeX's stylesheet). */
  hasMath: boolean
}

/** Per-render state handed to the markdown-it rules through `env`. */
interface RenderEnv extends Env {
  /** Trusted HTML (KaTeX, highlighted code, mermaid SVG) inserted after sanitising. */
  slots: string[]
  /** Random per render, so a note cannot forge a slot token. */
  nonce: string
  mermaid: Map<string, { svg: string } | { error: string }>
  hasMath: boolean
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function slot(env: RenderEnv, html: string): string {
  env.slots.push(html)
  return `\uE000${env.nonce}:${env.slots.length - 1}\uE001`
}

const fenceLanguage = (token: Token) => token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''

/** `- [ ] item` / `- [x] item`: a disabled checkbox and the classes GitHub uses. */
function taskLists(state: StateCore): void {
  const tokens = state.tokens
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i]
    const item = tokens[i - 2]
    if (inline?.type !== 'inline' || tokens[i - 1]?.type !== 'paragraph_open' || item?.type !== 'list_item_open') {
      continue
    }
    const match = /^\[([ xX])\](?: |$)/.exec(inline.content)
    const first = inline.children?.[0]
    if (!match || first?.type !== 'text') continue
    first.content = first.content.slice(match[0].length)
    const checkbox = new state.Token('html_inline', '', 0)
    checkbox.content = `<input type="checkbox" class="task-list-item-checkbox" disabled${match[1] === ' ' ? '' : ' checked'}> `
    inline.children?.unshift(checkbox)
    item.attrJoin('class', 'task-list-item')
    for (let j = i - 3; j >= 0; j--) {
      const list = tokens[j]
      if ((list?.type === 'bullet_list_open' || list?.type === 'ordered_list_open') && list.level === item.level - 1) {
        if (!String(list.attrGet('class') ?? '').includes('contains-task-list'))
          list.attrJoin('class', 'contains-task-list')
        break
      }
    }
  }
}

/** GitHub-style heading ids (`## Hello, World` → `hello-world`), numbered when repeated. */
function headingIds(state: StateCore): void {
  const seen = new Map<string, number>()
  const tokens = state.tokens
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i]
    if (open?.type !== 'heading_open') continue
    const text = (tokens[i + 1]?.children ?? []).map((child) => child.content).join('')
    const base =
      text
        .toLowerCase()
        .trim()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .replace(/\s/g, '-') || 'section'
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    open.attrSet('id', count === 0 ? base : `${base}-${count}`)
  }
}

const md = new MarkdownIt({ html: true, linkify: true })
  .use(footnote)
  .use(mathPlugin)
  .use((parser) => {
    parser.core.ruler.after('inline', 'task_lists', taskLists)
    parser.core.ruler.push('heading_ids', headingIds)
  })

// `env` is always the `RenderEnv` that `renderMarkdown` passes to `parse` and `render`.
md.renderer.rules.math_inline = (tokens, index, _options, env) => {
  const token = tokens[index]
  if (!token) return ''
  const state = env as RenderEnv
  state.hasMath = true
  return slot(state, renderMath(token.content, token.markup === '$$'))
}
md.renderer.rules.math_block = (tokens, index, _options, env) => {
  const token = tokens[index]
  if (!token) return ''
  const state = env as RenderEnv
  state.hasMath = true
  return `<div class="math-block">${slot(state, renderMath(token.content, true))}</div>\n`
}
md.renderer.rules.fence = (tokens, index, _options, env) => {
  const token = tokens[index]
  if (!token) return ''
  const state = env as RenderEnv
  const language = fenceLanguage(token)
  if (language === 'math') {
    state.hasMath = true
    return `<div class="math-block">${slot(state, renderMath(token.content, true))}</div>\n`
  }
  const diagram = language === 'mermaid' ? state.mermaid.get(token.content) : undefined
  if (diagram && 'svg' in diagram) return `<div class="mermaid-diagram">${slot(state, diagram.svg)}</div>\n`
  if (diagram) {
    return slot(
      state,
      `<div class="mermaid-error"><p>Mermaid: ${escapeHtml(diagram.error)}</p><pre><code>${escapeHtml(token.content)}</code></pre></div>\n`,
    )
  }
  const languageClass = language === '' ? '' : ` class="language-${escapeHtml(language)}"`
  return slot(
    state,
    `<pre class="code-block"><code${languageClass}>${highlight(token.content, token.info)}</code></pre>\n`,
  )
}

/**
 * sanitize-html options for the shared allow-list (`HTML_POLICY`): an `input` that is not a checkbox
 * goes, the rest get `disabled`. An empty value goes except on `booleanAttributes` (kept bare) and
 * `allowedEmptyAttributes` (kept as `=""`). `transformTags` adds tag rewrites that run before the
 * allow-list; an entry for `input` replaces the one that sets `disabled`, so it must set `disabled` itself.
 */
export function sanitizeOptions(transformTags: sanitizeHtml.IOptions['transformTags'] = {}): sanitizeHtml.IOptions {
  const policy = HTML_POLICY
  const attributes = new Set(Object.values(policy.allowedAttributes).flat())
  // sanitize-html 2.x reads `allowedEmptyAttributes`; @types/sanitize-html leaves it out of `IOptions`.
  const options: sanitizeHtml.IOptions & { allowedEmptyAttributes: string[] } = {
    allowedTags: [...policy.allowedTags],
    nonBooleanAttributes: [...attributes].filter((name) => !policy.booleanAttributes.includes(name)),
    allowedEmptyAttributes: [...policy.allowedEmptyAttributes],
    allowedAttributes: Object.fromEntries(Object.entries(policy.allowedAttributes).map(([tag, a]) => [tag, [...a]])),
    allowedClasses: { '*': [...policy.allowedClasses] },
    allowedStyles: Object.fromEntries(
      Object.entries(policy.allowedStyles).map(([tag, styles]) => [
        tag,
        Object.fromEntries(Object.entries(styles).map(([property, value]) => [property, [value]])),
      ]),
    ),
    allowedSchemes: [...policy.allowedSchemes],
    allowedSchemesByTag: Object.fromEntries(Object.entries(policy.allowedSchemesByTag).map(([t, s]) => [t, [...s]])),
    allowedSchemesAppliedToAttributes: [...policy.urlAttributes],
    allowProtocolRelative: policy.allowProtocolRelative,
    nonTextTags: [...policy.nonTextTags],
    exclusiveFilter: (frame) => frame.tag === 'input' && frame.attribs.type !== policy.inputType,
    transformTags: {
      input: (tagName, attribs) => ({ tagName, attribs: { ...attribs, disabled: '' } }),
      ...transformTags,
    },
  }
  return options
}

/**
 * Renders a note to sanitised HTML: GFM (tables, task lists, strikethrough, autolinks), footnotes,
 * heading ids, KaTeX (`$…$`, `$$…$$`, ```` ```math ````, as in the editor), highlighted fenced code and
 * mermaid diagrams. Frontmatter is stripped. Raw HTML passes an allow-list; generated KaTeX, code and
 * SVG are inserted after sanitising.
 */
export async function renderMarkdown(markdown: string, options: RenderOptions = {}): Promise<RenderedMarkdown> {
  const env: RenderEnv = { slots: [], nonce: randomBytes(6).toString('hex'), mermaid: new Map(), hasMath: false }
  const tokens = md.parse(parseNoteText(markdown).body, env)

  const fences = tokens.filter((token) => token.type === 'fence')
  await loadLanguages(fences.map((token) => token.info))
  const { renderMermaid } = options
  if (renderMermaid) {
    // One at a time: the renderer (a hidden window) lays out one diagram after the other anyway.
    for (const token of fences) {
      if (fenceLanguage(token) !== 'mermaid' || env.mermaid.has(token.content)) continue
      env.mermaid.set(
        token.content,
        await renderMermaid(token.content).then(
          (svg) => ({ svg }),
          (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
        ),
      )
    }
  }

  const images: string[] = []
  const imageToken = (index: number) => `\uE000${env.nonce}:img${index}\uE001`
  const sanitized = sanitizeHtml(
    md.renderer.render(tokens, md.options, env),
    sanitizeOptions({
      img: (tagName, attribs) => {
        const src = attribs.src ?? ''
        if (!options.resolveImage || !isRelativeLink(src)) return { tagName, attribs }
        images.push(src)
        return { tagName, attribs: { ...attribs, src: imageToken(images.length - 1) } }
      },
      a: (tagName, attribs) => {
        const href = attribs.href
        const next = href !== undefined && isRelativeLink(href) ? options.rewriteLink?.(href) : undefined
        return { tagName, attribs: next === undefined ? attribs : { ...attribs, href: next } }
      },
    }),
  )

  const resolved = await Promise.all(
    images.map(async (src) => (await options.resolveImage?.(src).catch(() => undefined)) ?? src),
  )
  const html = sanitized.replace(new RegExp(`\uE000${env.nonce}:(img)?(\\d+)\uE001`, 'g'), (_whole, img, index) => {
    const i = Number(index)
    return img ? escapeHtml(resolved[i] ?? '') : (env.slots[i] ?? '')
  })
  return { html, hasMath: env.hasMath }
}

/**
 * `other.md#x` → `other.html#x`: links between notes of an exported folder, from note `fromId`,
 * by the shared `resolveNoteLink` rule: a link that leaves the vault gives `undefined`. With
 * `pages`, the page is `pages`' entry for the exact resolved note id, and a link to an id `pages`
 * lacks gives `undefined` (left as written: no extension-case folding onto another note's page);
 * without `pages`, it is that id with its note extension (`.md` in any case, or `.mdx`) swapped for
 * `.html` (`doc.mdx` → `doc.html`). The link is that
 * page relative to `fromId`'s folder (`sub//../ch3.md` → `ch3.html`, `other.md/#x` →
 * `other.html#x`, `Plan.MD` → `Plan.html`), each segment percent-encoded, plus the raw query and
 * fragment. Anything else: `undefined`.
 */
export function noteLinkToHtml(fromId: string, href: string, pages?: ReadonlyMap<string, string>): string | undefined {
  const note = resolveNoteLink(fromId, href)
  if (note === undefined) return undefined
  const target = pages ? pages.get(note) : `${splitNoteExtension(note).base}.html`
  if (target === undefined) return undefined
  const page = relativeId(parentOf(fromId), target)
  return `${page.split('/').map(encodeURIComponent).join('/')}${/[?#].*$/.exec(href)?.[0] ?? ''}`
}
