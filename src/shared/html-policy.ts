/**
 * Allow-list for raw HTML in notes (and everything markdown-it emits), as plain data. Both sanitizers
 * read it: the export (`renderMarkdown` through sanitize-html) and the live preview
 * (`sanitizeHtmlFragment`, a DOM walker). Browser-safe: no imports (Biome enforces no `node:` imports
 * for `src/shared/**`), served to the page through `remix.json` `allowFiles`.
 *
 * Scripts, styles, frames, forms, SVG, MathML and event handlers go. The text of a tag that is not
 * allowed stays, except inside `nonTextTags`.
 */

const TEXT_ALIGN = /^(?:left|right|center)$/

export const HTML_POLICY = {
  /** sanitize-html's default tags, written out, plus `img`, `input`, `del`, `ins`, `details`, `summary`. */
  allowedTags: [
    'address',
    'article',
    'aside',
    'footer',
    'header',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hgroup',
    'main',
    'nav',
    'section',
    'blockquote',
    'dd',
    'div',
    'dl',
    'dt',
    'figcaption',
    'figure',
    'hr',
    'li',
    'menu',
    'ol',
    'p',
    'pre',
    'ul',
    'a',
    'abbr',
    'b',
    'bdi',
    'bdo',
    'br',
    'cite',
    'code',
    'data',
    'dfn',
    'em',
    'i',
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
    'caption',
    'col',
    'colgroup',
    'table',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
    'img',
    'input',
    'del',
    'ins',
    'details',
    'summary',
  ] as readonly string[],
  /**
   * Allowed attributes per tag; `*` applies to every tag. `id` stays as written (heading and footnote
   * anchors); in the app document an element id becomes a `window` property, so a caller that attaches
   * `sanitizeHtmlFragment` output there passes `idPrefix`.
   */
  allowedAttributes: {
    a: ['href', 'title', 'id'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    input: ['type', 'checked', 'disabled'],
    ol: ['start'],
    details: ['open'],
    th: ['style', 'colspan', 'rowspan'],
    td: ['style', 'colspan', 'rowspan'],
    '*': ['id', 'class'],
  } as Readonly<Record<string, readonly string[]>>,
  /** Allowed attributes without a value (`<details open>`); other attributes with an empty value go, except `allowedEmptyAttributes`. */
  booleanAttributes: ['checked', 'disabled', 'open'] as readonly string[],
  /** Non-boolean attributes kept with an empty value (`alt=""`). */
  allowedEmptyAttributes: ['alt'] as readonly string[],
  /** Allowed classes on any tag; `*` matches any run of characters. Other classes go. */
  allowedClasses: [
    'footnote*',
    'task-list-item*',
    'contains-task-list',
    'language-*',
    'math-block',
    'mermaid-*',
    'code-block',
  ] as readonly string[],
  /** Allowed `style` declarations per tag: property → value pattern. Other declarations go. */
  allowedStyles: {
    th: { 'text-align': TEXT_ALIGN },
    td: { 'text-align': TEXT_ALIGN },
  } as Readonly<Record<string, Readonly<Record<string, RegExp>>>>,
  /** Attributes that hold a URL, checked against the allowed schemes. */
  urlAttributes: ['href', 'src'] as readonly string[],
  /** URL schemes allowed in `urlAttributes`; a URL without a scheme (relative) is allowed. */
  allowedSchemes: ['http', 'https', 'mailto'] as readonly string[],
  /** Per-tag schemes that replace `allowedSchemes`. */
  allowedSchemesByTag: { img: ['http', 'https', 'data'] } as Readonly<Record<string, readonly string[]>>,
  /** Whether protocol-relative URLs (`//host/x`) stay. */
  allowProtocolRelative: false,
  /** Tags that are not allowed and go with their content, not only the tag; an allowed tag on this list is kept. */
  nonTextTags: ['script', 'style', 'textarea', 'option', 'xmp'] as readonly string[],
  /** An `input` survives only with this `type` (as written) and is always `disabled`. */
  inputType: 'checkbox',
}
