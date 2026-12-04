/**
 * The markdown-it configuration of a note, shared by the export (`renderMarkdown`) and the live preview
 * (`renderMarkdownFragment`): raw HTML, linkify autolinks, footnotes, math with the editor's rules, GitHub
 * task lists and heading ids. Browser-safe (no `node:` imports), served to the page through `remix.json`
 * `allowFiles`; markdown-it and its dependencies come through `allowPackages`. Each caller sets its own
 * renderer rules for `math_inline`, `math_block` and `fence`, building their markup with the helpers below.
 */
import markdownit, { type MarkdownIt, type StateCore, type Token } from 'markdown-it'
import footnote from 'markdown-it-footnote'

import { mathPlugin } from './markdown-math.ts'

/** `text` escaped for HTML text and attribute values. */
export const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** First word of a fence's info string, lowercased (```` ```JS title ```` → `js`); `''` when none. */
export const fenceLanguage = (token: Token) => token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''

/** Wrapper of block math (`$$…$$` block and ```` ```math ````) around its rendered `inner` HTML. */
export const mathBlockHtml = (inner: string) => `<div class="math-block">${inner}</div>\n`

/** Wrapper of a code fence around its rendered `inner` HTML, with a `language-x` class unless `language` is `''`. */
export const codeBlockHtml = (language: string, inner: string) =>
  `<pre class="code-block"><code${language === '' ? '' : ` class="language-${escapeHtml(language)}"`}>${inner}</code></pre>\n`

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

/** A new markdown-it instance with the note configuration, so each caller's renderer rules stay its own. */
export function createMarkdownIt(): MarkdownIt {
  return markdownit({ html: true, linkify: true })
    .use(footnote)
    .use(mathPlugin)
    .use((parser) => {
      parser.core.ruler.after('inline', 'task_lists', taskLists)
      parser.core.ruler.push('heading_ids', headingIds)
    })
}
