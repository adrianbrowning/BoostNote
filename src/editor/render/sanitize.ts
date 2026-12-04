import { HTML_POLICY } from '../../shared/html-policy.ts'
import { isRelativeLink } from '../../shared/vault-ids.ts'

/** Rewrites of relative URLs and of ids, the browser counterpart of `renderMarkdown`'s `resolveImage` and `rewriteLink`. */
export interface SanitizeHooks {
  /** Replacement for a relative `img` `src` as written (`./todo.assets/a.png`); `undefined` keeps it. */
  image?(src: string): string | undefined
  /** Replacement for a relative `a` `href` as written (`other.md#x`); `undefined` keeps it. */
  link?(href: string): string | undefined
  /**
   * Prefix for every kept `id` and for the fragment of every `#…` `href` (`user-content-`: `id="x"` →
   * `id="user-content-x"`, `href="#x"` → `href="#user-content-x"`). A caller that attaches the fragment
   * to the app document passes one: there each element id becomes a named property of `window`, so a
   * note's `id="boostnote"` would shadow an app global that is not defined yet. Unset, ids stay as the
   * export keeps them.
   */
  idPrefix?: string
}

const ALLOWED_TAGS = new Set(HTML_POLICY.allowedTags)
const DROPPED_TAGS = new Set(HTML_POLICY.nonTextTags)
/** `HTML_POLICY.allowedClasses` as one pattern: a glob's `*` matches any run of characters. */
const ALLOWED_CLASS = new RegExp(
  `^(?:${HTML_POLICY.allowedClasses.map((glob) => glob.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '*' ? '.*' : `\\${ch}`))).join('|')})$`,
)

/** How many nested iframe fallbacks are sanitized as HTML, sanitize-html's `MAX_IFRAME_FALLBACK_DEPTH`. */
const MAX_IFRAME_FALLBACK_DEPTH = 8

/**
 * `html` (raw HTML of a note) as a new DocumentFragment that holds only what `HTML_POLICY` allows,
 * the browser counterpart of the sanitize-html pass in `renderMarkdown`. The HTML is parsed in an inert
 * `<template>` (nothing loads or runs) and never assigned to a connected element; the result is built
 * from new nodes. A tag that is not allowed goes and its content stays, except for `nonTextTags`. A
 * browser's raw iframe text is sanitized as HTML up to 8 nested iframes and kept as text past that, as
 * sanitize-html does. A relative `img` `src` or `a` `href` that passed the allow-list goes through `hooks`,
 * whose results are trusted as they are; `hooks.idPrefix` prefixes ids and `#…` links.
 */
export function sanitizeHtmlFragment(html: string, hooks: SanitizeHooks = {}): DocumentFragment {
  return sanitizeAtDepth(html, hooks, 0)
}

/** `sanitizeHtmlFragment` inside `iframeDepth` iframe fallbacks. */
function sanitizeAtDepth(html: string, hooks: SanitizeHooks, iframeDepth: number): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = html
  const fragment = document.createDocumentFragment()
  copyChildren(template.content, fragment, hooks, iframeDepth)
  return fragment
}

function copyChildren(from: Node, to: Node, hooks: SanitizeHooks, iframeDepth: number): void {
  for (const node of from.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) to.appendChild(document.createTextNode((node as Text).data))
    else if (node.nodeType === Node.ELEMENT_NODE) copyElement(node as Element, to, hooks, iframeDepth)
  }
}

function copyElement(element: Element, to: Node, hooks: SanitizeHooks, iframeDepth: number): void {
  const tag = element.localName.toLowerCase()
  if (!ALLOWED_TAGS.has(tag)) {
    if (DROPPED_TAGS.has(tag)) return
    // An HTML template's children live in its `content` (a `template` inside svg or math is a plain element).
    // A browser reads an iframe's children as raw text, which sanitize-html sanitizes as HTML up to its depth
    // cap; a parser that reads them as elements (happy-dom) gives a text child only when the iframe holds
    // text alone, and decodes its entities first, unlike a browser or htmlparser2.
    if (element instanceof HTMLTemplateElement) copyChildren(element.content, to, hooks, iframeDepth)
    else if (
      tag === 'iframe' &&
      iframeDepth < MAX_IFRAME_FALLBACK_DEPTH &&
      element.childNodes.length === 1 &&
      element.firstChild?.nodeType === Node.TEXT_NODE
    ) {
      to.appendChild(sanitizeAtDepth(element.textContent ?? '', hooks, iframeDepth + 1))
    } else copyChildren(element, to, hooks, iframeDepth)
    return
  }
  if (tag === 'input' && !keepsInput(element.getAttribute('type'))) return
  const copy = document.createElement(tag)
  for (const name of element.getAttributeNames()) {
    let value = allowedValue(tag, name, element.getAttribute(name) ?? '')
    if (value === undefined) continue
    const hook = tag === 'img' && name === 'src' ? hooks.image : tag === 'a' && name === 'href' ? hooks.link : undefined
    if (hook && isRelativeLink(value)) value = hook(value) ?? value
    if (hooks.idPrefix !== undefined) {
      if (name === 'id') value = hooks.idPrefix + value
      else if (tag === 'a' && name === 'href' && value.startsWith('#') && value !== '#') {
        value = `#${hooks.idPrefix}${value.slice(1)}`
      }
    }
    copy.setAttribute(name, value)
  }
  if (tag === 'input') copy.setAttribute('disabled', '')
  copyChildren(element, copy, hooks, iframeDepth)
  to.appendChild(copy)
}

/** Whether the sanitizer keeps an `input` whose `type` attribute is `type` (`null` for none): `HTML_POLICY.inputType` alone. */
export function keepsInput(type: string | null): boolean {
  return type === HTML_POLICY.inputType
}

/** The value attribute `name` keeps on `tag` (filtered for `class` and `style`), `undefined` if it goes. */
function allowedValue(tag: string, name: string, value: string): string | undefined {
  const { allowedAttributes, booleanAttributes, allowedEmptyAttributes } = HTML_POLICY
  if (!allowedAttributes[tag]?.includes(name) && !allowedAttributes['*']?.includes(name)) return undefined
  if (value === '' && !booleanAttributes.includes(name) && !allowedEmptyAttributes.includes(name)) return undefined
  if (HTML_POLICY.urlAttributes.includes(name) && isUnsafeUrl(tag, value)) return undefined
  if (name === 'class') {
    const classes = value
      .split(/\s+/)
      .filter((name) => ALLOWED_CLASS.test(name))
      .join(' ')
    return classes === '' ? undefined : classes
  }
  if (name === 'style') {
    const style = allowedStyle(tag, value)
    return style === '' ? undefined : style
  }
  return value
}

/**
 * Whether `url` on `tag` breaks the scheme rules, checked as sanitize-html does: after removing the
 * characters browsers ignore (code points up to space) and `<!-- -->` comments, it has a scheme outside
 * the tag's allowed schemes, or it is protocol-relative (`//`, `\\`) and those are not allowed.
 */
function isUnsafeUrl(tag: string, url: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers ignore these in URLs.
  const clean = withoutUrlComments(url.replace(/[\x00-\x20]+/g, ''))
  const scheme = /^([a-zA-Z][a-zA-Z0-9.\-+]*):/.exec(clean)?.[1]
  if (scheme === undefined) return !HTML_POLICY.allowProtocolRelative && /^[/\\]{2}/.test(clean)
  const schemes = HTML_POLICY.allowedSchemesByTag[tag] ?? HTML_POLICY.allowedSchemes
  return !schemes.includes(scheme.toLowerCase())
}

/**
 * `url` without `<!-- -->` comments, as sanitize-html removes them: the first `<!--` goes with the first
 * `-->` that starts after it, then again on the result, until a `<!--` has no `-->` after it. One pass
 * left to right: the text before the `<!--` at the end of `kept` holds none, so this is where the
 * repeated search from the start would find the next one.
 */
function withoutUrlComments(url: string): string {
  const kept: string[] = []
  for (let i = 0; i < url.length; ) {
    kept.push(url.charAt(i++))
    const n = kept.length
    if (n < 4 || kept[n - 4] !== '<' || kept[n - 3] !== '!' || kept[n - 2] !== '-' || kept[n - 1] !== '-') continue
    const close = url.indexOf('-->', i)
    if (close === -1) {
      kept.push(url.slice(i))
      break
    }
    kept.length = n - 4
    i = close + 3
  }
  return kept.join('')
}

/**
 * The declarations of `style` that `HTML_POLICY.allowedStyles` allows on `tag`, as `prop:value;prop:value`,
 * read as the export's postcss parse reads them: CSS comments count as spaces, and a style postcss
 * rejects (an unclosed comment, a `{` or `}`, a declaration without a `:`) keeps nothing.
 */
function allowedStyle(tag: string, style: string): string {
  const text = withoutCssComments(style)
  if (text === undefined || /[{}]/.test(text)) return ''
  const rules = HTML_POLICY.allowedStyles[tag] ?? {}
  const kept: string[] = []
  for (const declaration of text.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon < 0) {
      if (declaration.trim() !== '') return ''
      continue
    }
    const property = declaration.slice(0, colon).trim()
    const raw = declaration.slice(colon + 1).trim()
    const important = /!\s*important$/i.exec(raw)
    const value = important ? raw.slice(0, important.index).trimEnd() : raw
    if (Object.hasOwn(rules, property) && rules[property]?.test(value)) {
      kept.push(`${property}:${value}${important ? ' !important' : ''}`)
    }
  }
  return kept.join(';')
}

/** `style` with each CSS comment replaced by a space; `undefined` when a comment is not closed. */
function withoutCssComments(style: string): string | undefined {
  const parts: string[] = []
  let from = 0
  for (let open = style.indexOf('/*'); open !== -1; open = style.indexOf('/*', from)) {
    const close = style.indexOf('*/', open + 2)
    if (close === -1) return undefined
    parts.push(style.slice(from, open), ' ')
    from = close + 2
  }
  parts.push(style.slice(from))
  return parts.join('')
}
