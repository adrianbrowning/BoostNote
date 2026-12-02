import type { EditorState, TransactionSpec } from '@codemirror/state'
import { type EditorView, WidgetType } from '@codemirror/view'

import type { EditorTheme } from '../config.ts'
import { isModClick, modClickLink } from '../links.ts'
import { type FragmentOptions, renderMarkdownFragment } from '../render/fragment.ts'
import { renderMath } from '../render/math.ts'
import { cachedMermaid, type MermaidResult, mermaidNodes, renderMermaid } from '../render/mermaid.ts'
import type { KeyedDefinitions } from './inline-html.ts'
import { setEditorFocused } from './selection.ts'

/** `•` in place of a `-`/`*`/`+` bullet when the cursor is elsewhere. */
export class BulletWidget extends WidgetType {
  eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lp-bullet'
    span.textContent = '•'
    return span
  }
}

/** Toggles the GFM task marker (`[ ]` ↔ `[x]`) that starts at `pos`. */
export function toggleTaskAt(state: EditorState, pos: number): TransactionSpec | null {
  const marker = state.sliceDoc(pos, pos + 3)
  if (!/^\[[ xX]\]$/.test(marker)) return null
  return {
    changes: { from: pos + 1, to: pos + 2, insert: marker[1] === ' ' ? 'x' : ' ' },
    userEvent: 'input.toggle-task',
  }
}

export class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super()
  }
  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.className = 'cm-lp-checkbox'
    box.checked = this.checked
    box.setAttribute('aria-label', this.checked ? 'Mark task as not done' : 'Mark task as done')
    // Toggle on mousedown so the editor never moves the cursor into the marker (which would reveal it).
    box.addEventListener('mousedown', (event) => {
      event.preventDefault()
      const spec = toggleTaskAt(view.state, view.posAtDOM(box))
      if (spec) view.dispatch(spec)
    })
    box.addEventListener('click', (event) => event.preventDefault())
    return box
  }
  ignoreEvent(): boolean {
    return true
  }
}

export class HorizontalRuleWidget extends WidgetType {
  eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    const hr = document.createElement('hr')
    hr.className = 'cm-lp-hr'
    return hr
  }
}

export class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly width: number | undefined,
    readonly height: number | undefined,
  ) {
    super()
  }
  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src && other.alt === this.alt && other.width === this.width && other.height === this.height
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const img = document.createElement('img')
    img.className = 'cm-lp-image'
    img.src = this.src
    img.alt = this.alt
    img.title = this.alt
    if (this.width) img.width = this.width
    if (this.height) img.height = this.height
    img.addEventListener('load', () => view.requestMeasure())
    img.addEventListener('error', () => img.classList.add('cm-lp-image-broken'))
    return img
  }
}

export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly display: boolean,
  ) {
    super()
  }
  eq(other: MathWidget): boolean {
    return other.tex === this.tex && other.display === this.display
  }
  toDOM(): HTMLElement {
    const el = document.createElement(this.display ? 'div' : 'span')
    el.className = this.display ? 'cm-lp-math cm-lp-math-block' : 'cm-lp-math'
    el.innerHTML = renderMath(this.tex, this.display)
    return el
  }
  ignoreEvent(): boolean {
    return false
  }
}

export class TableWidget extends WidgetType {
  /** `nested`: the table is inside a list item, so it keeps the text column's width. */
  constructor(
    readonly html: string,
    readonly nested: boolean,
  ) {
    super()
  }
  eq(other: TableWidget): boolean {
    return other.html === this.html && other.nested === this.nested
  }
  toDOM(): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = this.nested ? 'cm-lp-table cm-lp-rendered cm-lp-table-nested' : 'cm-lp-table cm-lp-rendered'
    wrap.innerHTML = this.html
    return wrap
  }
  ignoreEvent(): boolean {
    return false
  }
}

/** The summary of `details`: as in HTML, its first `<summary>` child. */
function disclosureSummary(details: Element): Element | undefined {
  for (const child of details.children) if (child.localName === 'summary') return child
  return undefined
}

/** Whether `summary` is the summary of its parent `<details>`. */
function isDisclosureSummary(summary: Element): boolean {
  const details = summary.parentElement
  return details?.localName === 'details' && disclosureSummary(details) === summary
}

/**
 * A `tag` element of class `className` and `cm-lp-rendered` holding `source`, rendered with `renderMarkdownFragment`
 * and the `user-content-` id prefix, so a note id cannot become a `window` property of the app document
 * (`window.boostnote`). The HTML block and inline HTML widgets build their elements here; `TableWidget` sets its own
 * escaped table HTML (`renderInlineMarkdown`).
 */
function renderNoteHtml(
  view: EditorView,
  tag: 'div' | 'span',
  className: string,
  source: string,
  options: Omit<FragmentOptions, 'idPrefix'>,
): HTMLElement {
  const wrap = document.createElement(tag)
  wrap.className = `${className} cm-lp-rendered`
  wrap.append(renderMarkdownFragment(source, { ...options, idPrefix: 'user-content-' }))
  // A loaded image changes the widget's height without a DOM mutation CodeMirror sees.
  for (const img of wrap.querySelectorAll('img')) img.addEventListener('load', () => view.requestMeasure())
  return wrap
}

/**
 * The `<summary>` that holds `target`, when that summary is a child of a `<details>`; null for a target
 * elsewhere, such as the disclosure body. A later `<summary>` of a details is body content.
 */
function summaryAt(target: EventTarget | null): HTMLElement | null {
  let summary = target instanceof Element ? target.closest('summary') : null
  while (summary && !isDisclosureSummary(summary)) summary = summary.parentElement?.closest('summary') ?? null
  return summary instanceof HTMLElement ? summary : null
}

function toggle(summary: HTMLElement): void {
  const details = summary.parentElement as HTMLDetailsElement
  details.open = !details.open
}

const ARROW_KEYS: Record<string, true> = { ArrowUp: true, ArrowDown: true, ArrowLeft: true, ArrowRight: true }

/**
 * A top-level HTML construct (`htmlConstructs`: a `<div>`, `<p>`, raw `<table>`, block `<img>`, `<details>` and the
 * other allow-listed elements) rendered with `renderMarkdownFragment` and the note's definitions (`noteDefinitions`),
 * so a reference link or image in it whose definition is elsewhere in the note renders as in the export. A widget whose
 * source holds no `[` gets no definitions (`NO_DEFINITIONS`), as it can hold no reference link or image; the widget
 * renders again when the note's link reference definitions change only when its source holds a `[`, and never when
 * only the footnote definitions do (its footnotes come from its own source), so an opened `<details>` stays open
 * across definition edits it cannot use. A click in the widget outside a summary, or an arrow key on any focused
 * element in it, puts the cursor at the construct's start, which shows its source.
 * Toggling a `<details>` in it is view-only: a click on a summary, or Enter or Space on a focused one, opens or
 * closes its disclosure in the widget DOM and never edits the document or moves the cursor; a click on a summary
 * nested in another toggles only the inner one. A summary is the first `<summary>` of its `<details>`; a later one
 * is body content, and a `<details>` with none gets a `Details` summary, the label the browser shows for it. The
 * editor sees only a mousedown or click outside a summary (so `openLinkOnModClick` keeps a plain click on a body link
 * from navigating), a Cmd/Ctrl-press on a link anywhere in the widget (so `openLinkOnModClick` opens it through
 * `onOpenLink`) and a drop (so a dropped image goes into the note). Other keys, input and clipboard events on a
 * focused summary or body link never reach the editor.
 */
export class HtmlBlockWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly resolveAssetUrl: (relPath: string) => string,
    readonly note: KeyedDefinitions,
  ) {
    super()
  }
  eq(other: HtmlBlockWidget): boolean {
    return (
      other.source === this.source &&
      other.resolveAssetUrl === this.resolveAssetUrl &&
      other.note.referencesVersion === this.note.referencesVersion
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = renderNoteHtml(view, 'div', 'cm-lp-html-block', this.source, {
      resolveAssetUrl: this.resolveAssetUrl,
      definitions: this.note.definitions,
    })
    const showSource = () => {
      view.dispatch({
        selection: { anchor: view.posAtDOM(wrap) },
        effects: setEditorFocused.of(true),
        userEvent: 'select',
      })
      view.focus()
    }
    // A details without a summary gets the browser's fallback label as a real one: events on the fallback in the
    // shadow tree reach the listeners as events on the details, which then could not tell it from the body.
    for (const details of wrap.querySelectorAll('details')) {
      if (disclosureSummary(details)) continue
      const summary = document.createElement('summary')
      summary.textContent = 'Details'
      details.prepend(summary)
    }
    // The click listener cancels the native summary toggle and toggles itself, so a Mod-click on a link does not
    // toggle. The keydown handler toggles on Enter or Space and cancels the click those keys would make, so they
    // toggle once.
    for (const summary of wrap.querySelectorAll<HTMLElement>('details > summary')) {
      if (!isDisclosureSummary(summary)) continue
      summary.tabIndex = 0
      summary.addEventListener('click', (event) => {
        event.preventDefault()
        // A click on a summary nested in this one bubbles here too; only the innermost summary toggles.
        if (!modClickLink(event) && summaryAt(event.target) === summary) toggle(summary)
      })
      summary.addEventListener('keydown', (event) => {
        if (event.target !== summary || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        toggle(summary)
      })
    }
    wrap.addEventListener('keydown', (event) => {
      if (!ARROW_KEYS[event.key]) return
      event.preventDefault()
      showSource()
    })
    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || isModClick(event) || summaryAt(event.target)) return
      event.preventDefault()
      showSource()
    })
    return wrap
  }
  ignoreEvent(event: Event): boolean {
    if (event.type === 'mousedown') return summaryAt(event.target) !== null && !modClickLink(event)
    if (event.type === 'click') return summaryAt(event.target) !== null
    return event.type !== 'drop'
  }
}

/**
 * An inline HTML span (an allow-listed phrasing tag pair or void tag in a top-level paragraph or heading) rendered
 * with `renderMarkdownFragment` as inline content. It carries `cm-lp-rendered`, so a plain click on a link in it does
 * not navigate; the editor sees its events, so a click places the cursor at the span, which shows its source.
 */
export class InlineHtmlWidget extends WidgetType {
  /**
   * `linkify`: whether the span renders with linkify on; off where markdown-it reads the span inside a link in the
   * note (`inlineHtmlSpans`), where it turns no URL into a link of its own. `breaks`: how many line breaks the
   * rendered span shows (its `<br>` tags and hard breaks, less a trailing one), which CodeMirror's height map needs
   * for a line not drawn yet (`lineBreaks`). `trailingBreak`: whether the span's last line break is the last thing
   * its source line shows; the widget leaves it out, as the source line break already ends the line.
   */
  constructor(
    readonly source: string,
    readonly resolveAssetUrl: (relPath: string) => string,
    readonly linkify: boolean,
    readonly breaks: number,
    readonly trailingBreak: boolean,
  ) {
    super()
  }
  override get lineBreaks(): number {
    return this.breaks
  }
  eq(other: InlineHtmlWidget): boolean {
    return (
      other.source === this.source &&
      other.resolveAssetUrl === this.resolveAssetUrl &&
      other.linkify === this.linkify &&
      other.trailingBreak === this.trailingBreak
    )
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = renderNoteHtml(view, 'span', 'cm-lp-inline-html', this.source, {
      resolveAssetUrl: this.resolveAssetUrl,
      inline: true,
      linkify: this.linkify,
    })
    const breaks = this.trailingBreak ? wrap.querySelectorAll('br') : undefined
    breaks?.[breaks.length - 1]?.remove()
    return wrap
  }
  ignoreEvent(): boolean {
    return false
  }
}

const mermaidHeights = new Map<string, number>()

export class MermaidWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly theme: EditorTheme,
  ) {
    super()
  }
  eq(other: MermaidWidget): boolean {
    return other.source === this.source && other.theme === this.theme
  }
  get estimatedHeight(): number {
    return mermaidHeights.get(this.source) ?? 120
  }
  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'cm-lp-mermaid'
    const cached = cachedMermaid(this.source, this.theme)
    if (cached) {
      this.fill(wrap, cached)
    } else {
      wrap.classList.add('cm-lp-mermaid-loading')
      wrap.textContent = 'Rendering diagram…'
      void renderMermaid(this.source, this.theme).then((result) => {
        this.fill(wrap, result)
        if (!wrap.isConnected) return
        view.requestMeasure({
          read: () => wrap.getBoundingClientRect().height,
          write: (height) => {
            if (height > 0) mermaidHeights.set(this.source, height)
          },
        })
      })
    }
    return wrap
  }
  private fill(wrap: HTMLElement, result: MermaidResult): void {
    wrap.classList.remove('cm-lp-mermaid-loading')
    if ('svg' in result) {
      // Sanitised by mermaid (securityLevel: 'strict' runs DOMPurify over the output).
      wrap.replaceChildren(mermaidNodes(result.svg))
      wrap.classList.remove('cm-lp-mermaid-error')
      return
    }
    wrap.classList.add('cm-lp-mermaid-error')
    wrap.replaceChildren()
    const title = document.createElement('strong')
    title.textContent = 'Mermaid error'
    const message = document.createElement('pre')
    message.textContent = result.error
    wrap.append(title, message)
  }
  ignoreEvent(): boolean {
    return false
  }
}

export class CodeLanguageWidget extends WidgetType {
  constructor(readonly language: string) {
    super()
  }
  eq(other: CodeLanguageWidget): boolean {
    return other.language === this.language
  }
  toDOM(): HTMLElement {
    const label = document.createElement('span')
    label.className = 'cm-lp-code-lang'
    label.textContent = this.language
    label.setAttribute('aria-hidden', 'true')
    return label
  }
}
