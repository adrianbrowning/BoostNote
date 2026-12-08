// @vitest-environment happy-dom
import { forceParsing } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { afterEach, describe, expect, it } from 'vitest'

import type { LivePreviewEditor } from '../../src/editor/index.ts'
import { buildPreviewWidgets } from '../../src/editor/live-preview/blocks.ts'
import { freshConstructChecks, htmlConstructs } from '../../src/editor/live-preview/html-blocks.ts'
import { inlineHtmlSpans, VOID_ELEMENTS } from '../../src/editor/live-preview/inline-html.ts'
import { editorFocusTracking } from '../../src/editor/live-preview/selection.ts'
import { HtmlBlockWidget, ImageWidget } from '../../src/editor/live-preview/widgets.ts'
import { HTML_POLICY } from '../../src/shared/html-policy.ts'
import { decorationList, growthRatio, hidden, markdownState, mountEditor, widgets } from './helpers.ts'

const DIV = '<div align="center">\n\n**Centered**\n\n</div>'
const P = '<p>Hello</p>'
const TABLE = '<table><tr><td>x</td></tr></table>'
const IMG = '<img src="images/a.png" alt="a">'

const texts = (doc: string) => widgets(doc).map((item) => item.text)

describe('HTML block widgets', () => {
  it.each([DIV, P, TABLE, IMG, '<hr>', '<img src="images/a.png" alt="a" />', '<br/>'])(
    'renders %j as one block widget over its full lines',
    (block) => {
      const found = widgets(`Intro\n\n${block}\n\nafter‸`)
      expect(found).toHaveLength(1)
      expect(found[0]).toMatchObject({ block: true, text: block })
      expect(found[0]?.widget).toBeInstanceOf(HtmlBlockWidget)
      expect(found[0]?.widget).toMatchObject({ source: block })
    },
  )

  it.each([
    '<script>x</script>',
    '<style>p{}</style>',
    '<iframe src="https://x"></iframe>',
    '<div>\n\nbody',
    '<div>\n<!-- TODO: fix -->\nHello\n</div>',
    '<div>\n\n<!-- c -->\n\n</div>',
    '<div>\n\nText <!-- c --> more\n\n</div>',
    '<!-- c -->',
    '> <div>\n>\n> x\n>\n> </div>',
    '> <div>x</div>',
    '- <div>x</div>',
    '<col>\nSome note text',
    '<col><b>x</b>',
  ])('keeps %j as source', (block) => {
    expect(widgets(`${block}\n\nafter‸`)).toEqual([])
  })

  it('shows the source while the cursor is on any line of the div construct', () => {
    const doc = `Intro\n\n${DIV}\n\nafter`
    let lineStart = doc.indexOf('<div')
    for (const line of DIV.split('\n')) {
      const lineEnd = lineStart + line.length
      for (const pos of new Set([lineStart, lineEnd])) {
        expect(widgets(`${doc.slice(0, pos)}‸${doc.slice(pos)}`), `cursor at ${pos} on line ${line}`).toEqual([])
      }
      lineStart = lineEnd + 1
    }
    expect(texts(`${doc}‸`)).toEqual([DIV])
  })

  it('renders the div construct under the cursor while the editor is unfocused', () => {
    const state = markdownState(DIV.replace('Centered', 'Cen‸tered'), editorFocusTracking)
    const found = decorationList(buildPreviewWidgets(state))
    expect(found.map((range) => state.sliceDoc(range.from, range.to))).toEqual([DIV])
    expect(found[0]?.value.spec.widget).toBeInstanceOf(HtmlBlockWidget)
  })

  it('builds no inner widget and hides no marker in a div construct the cursor touches', () => {
    const doc = '<div>‸\n\n![a](a.png) **bold**\n\n</div>'
    expect(widgets(doc)).toEqual([])
    expect(hidden(doc)).toEqual([])
    const shown = widgets(`${doc.replace('‸', '')}\n\nafter‸`)
    expect(shown.filter((item) => item.widget instanceof ImageWidget)).toEqual([])
  })

  it.each(['<div>\n\n<span>\n\n![a](a.png) **bold**\n\n</div>', '<div>\n\n![a](a.png) **bold**'])(
    'keeps the tags of %j as source and gives the Markdown inside live preview',
    (block) => {
      const doc = `${block}\n\nafter‸`
      const found = widgets(doc)
      expect(found.filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
      expect(found.filter((item) => item.widget instanceof ImageWidget).map((item) => item.text)).toEqual([
        '![a](a.png)',
      ])
      expect(hidden(doc).filter((text) => text === '**')).toEqual(['**', '**'])
    },
  )

  it('keeps a void element construct whose start tag a link’s quote ends in a later block as source', () => {
    // With its definition, `[l]` renders as a link whose `href="` ends the title value, so the hr tag ends there.
    const hr = '<hr title="x\n\n[l]'
    expect(widgets(`${hr}\n\n[l]: u\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it('counts nested tags of the opening element and ends at its matching closing tag', () => {
    const nested = '<div>\n\n<div>\n\ninner\n\n</div>\n\nouter\n\n</div>'
    expect(texts(`${nested}\n\nafter‸`)).toEqual([nested])
    // The outer <div> is never closed: only the inner construct renders, as for details.
    expect(texts('<div>\n\n<div>\n\ninner\n\n</div>\n\nafter‸')).toEqual(['<div>\n\ninner\n\n</div>'])
  })

  it('renders details inside a div and a div inside details as one outer widget', () => {
    const details = '<details>\n<summary>S</summary>\n\nbody\n\n</details>'
    const divOuter = `<div>\n\n${details}\n\n</div>`
    expect(texts(`${divOuter}\n\nafter‸`)).toEqual([divOuter])
    const detailsOuter = `<details>\n<summary>S</summary>\n\n${DIV}\n\n</details>`
    expect(texts(`${detailsOuter}\n\nafter‸`)).toEqual([detailsOuter])
  })

  it.each([
    '<div><span>x</div>',
    '<div>\n\n<span>\n\nx\n\n</div>',
    '<div>x</span></div>',
    '<div>x</br></div>',
    '<div>\n\n<b><i>x</b></i>\n\n</div>',
    '<div><script>x</script></div>',
    '<div>\n\n<style>p{}</style>\n\n</div>',
    '<div>\n\nPress <blink>K</blink>\n\n</div>',
  ])('keeps a construct holding an unmatched or disallowed tag as source: %j', (block) => {
    expect(widgets(`${block}\n\nafter‸`)).toEqual([])
  })

  it.each([
    '<div>\n<?x y?>\n</div>',
    '<div>\n<!x y>\n</div>',
    '<div>\n<![CDATA[x]]>\n</div>',
    '<div>\n</ 1>\n</div>',
    '<div>\n</>\n</div>',
    '<div>\n\nText <?x?> more\n\n</div>',
  ])('keeps a construct holding markup the browser reads as a comment or drops as source: %j', (block) => {
    expect(widgets(`${block}\n\nafter‸`)).toEqual([])
  })

  it.each([
    '<div>\n<b title="x\n\nsecret\n\nhttps://e.com <!-- hidden -->\n\n[l](u)\n\n</b></div>',
    '<div>\n<b title="x\n\nsecret\n\nhttps://e.com <script>x</script>\n\n[l](u)\n\n</b></div>',
    '<div>\n<b title="x\n\nsecret\n\nhttps://e.com <?x?>\n\n[l](u)\n\n</b></div>',
    '<div>\n<b title="x\n\n$a$\n\n</b></div>',
  ])('keeps a construct whose rendered HTML reads an open attribute value to other markup as source: %j', (block) => {
    // The Markdown inside keeps its live preview, such as an inline math widget.
    expect(widgets(`${block}\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it.each([
    '<div>\n<b title="x\n\n$y$ </b>\n\n[l](u)\n\n</div>',
    '<div>\n<b title="x\n\nhttps://x.dev </i>\n\n[l](u) </b>\n\n</div>',
  ])('keeps a construct whose rendered HTML leaves a note tag unmatched as source: %j', (block) => {
    expect(widgets(`${block}\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it.each([
    '<div>\n<b title="x\n\nsecret\n\n[l](u)\n\n</b></div>',
    '<p>\n<b title="x\n\n## Head\n\n</b></p>',
    '<div>\n<b title="x\n\n```\ncode\n```\n\n</b></div>',
    '<div>\n<b title="x\n\n- [ ] task\n\n</b></div>',
    '<div>\n<b title="x\n\n[link](u)\n\n</b></div>',
    '<details>\n<b title="x\n\nsecret\n\n[l](u)\n\n</b></details>',
    '<details>\n<b title="x\n\n## Head\n\n</b></details>',
    '<details>\n<b title="x\n\n```\ncode\n```\n\n</b></details>',
    '<details>\n<b title="x\n\n- [ ] task\n\n</b></details>',
    '<details>\n<b title="x\n\n[link](u)\n\n</b></details>',
  ])('keeps a construct whose open attribute value swallows markdown-it’s own markup as source: %j', (block) => {
    expect(widgets(`${block}\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it.each([
    '<div>\n<input type="text">\n</div>',
    '<input type="text">',
    '<input type="Checkbox">',
    '<input>',
    '<div>\n<input type="text" type="checkbox">\n</div>',
  ])('keeps a construct holding an input the sanitizer drops as source: %j', (block) => {
    expect(widgets(`${block}\n\nafter‸`)).toEqual([])
  })

  it.each(['<input type="text" />', '<input />', '<input type="radio" />', '<object data="placeholder" />'])(
    'keeps a self-closing HTML block line that stays source as source, with no widget of any kind: %j',
    (block) => {
      expect(buildPreviewWidgets(markdownState(`${block}\n\nafter‸`)).size).toBe(0)
    },
  )

  it('renders a construct holding a checkbox input, as written or as a task list item', () => {
    const block = '<div>\n<input type="checkbox">\n</div>'
    expect(texts(`${block}\n\n<input type="checkbox">\n\nafter‸`)).toEqual([block, '<input type="checkbox">'])
    const tasks = '<div>\n\n- [ ] task\n\n</div>'
    expect(widgets(`${tasks}\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toHaveLength(1)
  })

  it('reads only the first type attribute of an input, by a name in any case, as the browser does', () => {
    const block = '<div>\n<input TYPE="checkbox" type="text">\n</div>'
    expect(texts(`${block}\n\nafter‸`)).toEqual([block])
  })

  it('reads an input type with character references as the sanitizer does, decoded', () => {
    const kept = '<div>\n<input type="&#99;heckbox">\n</div>'
    expect(texts(`${kept}\n\nafter‸`)).toEqual([kept])
    expect(widgets('<div>\n<input type="&#116;ext">\n</div>\n\nafter‸')).toEqual([])
  })

  it.each([
    ['<div>\n\n[l](u "&#xE002;")\n\n</div>', ''],
    ['<div>\n\n&#xE003; and &#xE002; x\n\n</div>', ''],
    ['<div>\n\n[l]\n\n</div>', '\n\n[l]: u "&#xE002;"'],
    ['<div>\n\n\uE002 x \uE003\n\n</div>', ''],
  ])('renders a matched construct whose rendered HTML holds private-use characters: %j', (doc, rest) => {
    expect(texts(`${doc}${rest}\n\nafter‸`)).toEqual([doc])
  })

  it('keeps as source a construct that closes an element opened before it and opens one of the same name again', () => {
    // The outer p stays source for its comment; the div's last block closes that p and opens a new one. The div stays
    // source by its tags alone, so the details inside it renders, as inside an unclosed one.
    const details = '<details>\n<summary>S</summary>\n\nin\n\n</details>'
    const doc = `<p><!-- c -->\n\n<div>\n\n${details}\n\n</div></p><p>\n\ny\n\n</p>`
    expect(texts(`${doc}\n\nafter‸`)).toEqual([details])
  })

  it('checks the rendered HTML with the note’s link reference definitions, as the widget renders it', () => {
    // With its definition, `[l]` renders as a link whose `href="` ends the title value over markdown-it's tags.
    const doc = '<div>\n<b title="x\n\n[l]\n\n</b></div>'
    expect(texts(`${doc}\n\n[l]: u\n\nafter‸`)).toEqual([])
    // Without it, `[l]` is text and the value stays open to the end: the construct is source too.
    expect(texts(`${doc}\n\nafter‸`)).toEqual([])
  })

  it.each([
    '<details>\n<summary>S</summary>\n\n<!-- c -->\n\nbody\n\n</details>',
    '<details>\n<summary>S</summary>\n<?x y?>\n\nbody\n\n</details>',
    '<details>\n<summary>S</summary>\n\nbody <span>\n\n</details>',
    '<details>\n<summary>S</summary>\n\nbody </span>\n\n</details>',
    '<details>\n<summary>S</summary>\n\n<b><i>x</b></i>\n\n</details>',
    '<details>\n<summary>S</summary>\n\n<script>x</script>\n\n</details>',
    '<details>\n<summary>S</summary>\n\nPress <blink>K</blink>\n\n</details>',
    '<details>\n<summary>S</summary>\n<input type="text">\n</details>',
    '<details>\n<summary>S</summary>\n<b title="x\n\nsecret\n\nhttps://e.com <!-- hidden -->\n\n[l](u)\n\n</b></details>',
  ])('keeps a details construct holding markup the widget would drop as source, as for a div: %j', (details) => {
    expect(widgets(`${details}\n\nafter‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it.each([
    '<details>\n<summary>S</summary>\n\nbody\n\n</details>\n<b title="x',
    '<div>\n\nText\n\n</div>\n<b title="x',
    '<img src="a.png">\n<img src="b.png" alt="x',
  ])('keeps as source a construct whose block ends inside a tag cut at a later HTML block: %j', (block) => {
    const doc = `${block}\n\n<p>after</p>\n\nend‸`
    const covered = widgets(doc).filter((item) => item.widget instanceof HtmlBlockWidget && item.text.includes(block))
    expect(covered).toEqual([])
  })

  it.each([
    '<div>\n\nText <!doctype hidden words> more\n\n</div>',
    '<details>\n<summary>S</summary>\n\nText <!doctype hidden words> more\n\n</details>',
    '<div>\n\nText ~a<!--x-->b~ more\n\n</div>',
    '<details>\n<summary>S</summary>\n\nText ~a<!--x-->b~ more\n\n</details>',
    '<div>\n\nText <ab:x<!--hidden--> more\n\n</div>',
    '<details>\n<summary>S</summary>\n\nText <ab:x<!--hidden--> more\n\n</details>',
    '<div>\n\nText [a](javascript:x "<!--hidden-->") more\n\n</div>',
    '<details>\n<summary>S</summary>\n\nText [a](javascript:x "<!--hidden-->") more\n\n</details>',
    '<div>\n\nText ![a](javascript:x "<!--hidden-->") more\n\n</div>',
    '<details>\n<summary>S</summary>\n\nText ![a](javascript:x "<!--hidden-->") more\n\n</details>',
    '<div>\n\n^[a](b "<!--hidden-->")\n\n</div>',
    '<details>\n<summary>S</summary>\n\n^[a](b "<!--hidden-->")\n\n</details>',
    '<div>\n\n^[a](<!--x-->)\n\n</div>',
    '<div>\n\n[a]: javascript:x "<!--hidden-->"\n\n</div>',
    '<div>\n\n[a]: x (b (<!--hidden-->)\n\n</div>',
    '<div>\n\n[a]: x\n(b (<!--hidden-->)\n\n</div>',
    '<details>\n<summary>S</summary>\n\n[a]: javascript:x "<!--hidden-->"\n\n</details>',
  ])('keeps as source a construct holding markup that lezer reads as text and markdown-it as HTML: %j', (block) => {
    expect(widgets(`${block}\n\nend‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it.each([
    '<div>\n\n![logo <b>](x.png) text</b>\n\n</div>',
    '<p>\n\n![a <i>](x.png)\n\nmore</i> text\n\n</p>',
    '<details>\n<summary>S</summary>\n\n![logo <b>](x.png) text</b>\n\n</details>',
    '<div>\n\n[^1]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n[^1]: note\n<b>x\n\nbold</b> here\n\n</div>',
    '<div>\n\n[^1]: note\nmore\n<b>x\n\nbold</b> here\n\n</div>',
    '<div>\n\ntext\n[^1]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n> [^1]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n- [^1]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n1. [^1]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n[^a\tb]: <b>note\n\nbold</b> here\n\n</div>',
    '<div>\n\n^[a <b>] x</b>\n\n</div>',
    '<div>\n\nsee[^1]\n\n[^1]: note\n\n    <b>x\n\n</div>',
    '<div>\n\nsee[^1]\n\n[^1]: note\n\n    <b>x\n\nbold</b> here\n\n</div>',
    '<details>\n\nsee[^1]\n\n[^1]: <summary>note\n\ntext</summary>\n\n</details>',
    '<details>\n\n[^1]: <summary>note\n\ntext</summary>\n\n</details>',
  ])('keeps as source a construct holding a tag that markdown-it writes as text or out of place: %j', (block) => {
    expect(widgets(`${block}\n\nend‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it('renders a construct whose image label holds a matched tag pair, written as alt text', () => {
    const doc = '<div>\n\n![logo <kbd>K</kbd>](x.png)\n\n</div>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it.each([
    '```html\n<!-- note -->\n```',
    '# Head `<!-- note -->`',
    '> quote `<!-- note -->`',
    '- item `<!-- note -->`',
    '<pre>x</pre>\n```html\n<!-- note -->\n```',
    '<pre title="a\n\n[b](c) <!-- note --> ">\n</pre>',
  ])(
    'keeps as source a details construct whose self-closing tag line is directly followed by a block markdown-it reads as part of its HTML block: %j',
    (next) => {
      const details = `<details>\n<summary>S</summary>\n\n<img src="a.png" />\n${next}\n\n</details>`
      expect(widgets(`${details}\n\nend‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
    },
  )

  it('keeps as source a div construct whose self-closing tag line is followed by an HTML block holding a blank line', () => {
    const div =
      '<div align="center">\n\n<img src="a.png" />\n<pre title="a\n\n[b](c) <!-- note --> ">\n</pre>\n\n</div>'
    expect(widgets(`${div}\n\nend‸`).filter((item) => item.widget instanceof HtmlBlockWidget)).toEqual([])
  })

  it('renders a details construct whose self-closing tag line is directly followed by a fence that holds no markup', () => {
    const details = '<details>\n<summary>S</summary>\n\n<img src="a.png" />\n```\ncode\n```\n\n</details>'
    expect(texts(`${details}\n\nend‸`)).toEqual([details])
  })

  it.each([
    '<img src="a.png" />\n# <kbd>placeholder</kbd>',
    '<img src="a.png" />\n```\ncode\n```\n# <kbd>placeholder</kbd>',
  ])('builds no inline span in a block markdown-it reads as part of a self-closing line’s HTML block: %j', (doc) => {
    const state = markdownState(`${doc}\n\nafter‸`).update({}).state
    expect(inlineHtmlSpans(state)).toEqual([])
    const apart = markdownState(`${doc.replace('\n# ', '\n\n# ')}\n\nafter‸`).update({}).state
    expect(inlineHtmlSpans(apart)).toHaveLength(1)
  })

  it('builds the inline span of a block after the blank line that ends a self-closing line’s HTML block inside a lezer <pre block', () => {
    // markdown-it's HTML block ends at the blank line inside the lezer `<pre` block; the heading below is Markdown.
    const doc = '<img src="a.png" />\n<pre title="a\n\nb">\n</pre>\n# <kbd>placeholder</kbd>'
    expect(inlineHtmlSpans(markdownState(`${doc}\n\nafter‸`).update({}).state)).toHaveLength(1)
  })

  it('renders a construct whose text holds a < that starts no markup', () => {
    const doc = '<div>\n\n**bold** and 1 < 2\n\n</div>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it.each(['[a]: https://example.com', '[a]: <docs/a b.md> "<em>"'])(
    'renders a construct holding a definition markdown-it reads: %j',
    (definition) => {
      const doc = `<div>\n\ntext [a]\n\n${definition}\n\n</div>`
      expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
    },
  )

  it('renders a details construct whose inner tags are all allow-listed and matched', () => {
    const details = '<details open>\n<summary>S <kbd>K</kbd></summary>\n\nbody <b>x</b>\n\n</details>'
    expect(texts(`${details}\n\nafter‸`)).toEqual([details])
  })

  it.each([
    [
      '<div>\n\n<details>\n<summary>S</summary>\n\nbody\n\n</details>\n\n<span>\n\n</div>',
      '<details>\n<summary>S</summary>\n\nbody\n\n</details>',
    ],
    ['<div>\n\n<p>\n\nHello\n\n</p>\n\n<span>\n\n</div>', '<p>\n\nHello\n\n</p>'],
    ['<div>\n\n<div>\n\ninner\n\n</div>\n\n<span>\n\n</div>', '<div>\n\ninner\n\n</div>'],
  ])('renders the construct inside %j, kept as source, as inside an unclosed one', (doc, inner) => {
    expect(texts(`${doc}\n\nafter‸`)).toEqual([inner])
  })

  it('renders a construct whose inner tags are all allow-listed and matched', () => {
    const doc = '<div>\n\nPress <kbd>K</kbd>, see <img src="a.png"><br>\n\n<table><tr><td>x</td></tr></table>\n\n</div>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it('counts only the note’s own p tags, not the paragraphs markdown-it writes around blocks', () => {
    // The open value would swallow the heading, so that fixture stays source; a well-formed one shows `</p>` is the note's own.
    expect(texts('<p>\n<b title="x\n\n## Head\n\n</b></p>\n\nafter‸')).toEqual([])
    const doc = '<p>\n<b>x</b>\n\n## Head\n\n</p>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
    const paragraph = '<p>\n\nHello\n\n</p>'
    expect(texts(`${paragraph}\n\nafter‸`)).toEqual([paragraph])
  })

  /** A state for `doc` whose whole parse is in its field. */
  const parsed = (doc: string) => markdownState(doc).update({}).state
  const widgetTexts = (state: EditorState) =>
    decorationList(buildPreviewWidgets(state)).map((range) => state.sliceDoc(range.from, range.to))

  it('builds widgets after thousands of unmatched <div> blocks in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({ size, state: parsed(`${'<div>\n\n'.repeat(size)}${DIV}\n\nafter`) }),
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    // Linear growth gives about 4 for the 4x input, quadratic about 16.
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('builds widgets for thousands of constructs of several elements and deep nesting in linear time', () => {
    const run = `${DIV}\n\n${P}\n\n${TABLE}\n\n${IMG}\n\n`
    const counts: Record<number, number> = {}
    const ratio = growthRatio(
      (size) => ({
        size,
        state: parsed(`${run.repeat(size / 4)}${'<div>\n\n'.repeat(size)}${'</div>\n\n'.repeat(size)}after`),
      }),
      ({ size, state }) => {
        counts[size] = widgetTexts(state).length
      },
      1000,
    )
    expect(counts).toEqual({ 1000: 1001, 4000: 4001 })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('checks the tags of thousands of nested constructs kept as source in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({
        size,
        state: parsed(`${'<div>\n\n'.repeat(size)}<span>\n\n${'</div>\n\n'.repeat(size)}${DIV}\n\nafter`),
      }),
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('reads a footnote definition over thousands of blank lines in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({
        size,
        state: parsed(`${DIV}\n\n[^x]: note${'\n'.repeat(size * 4)}    indented\n\nafter`),
      }),
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('reads thousands of footnote definitions before thousands of blank lines in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => {
        const definitions = Array.from({ length: size }, (_, n) => `[^n${n}]: note ${n}`).join('\n')
        return { size, state: parsed(`${DIV}\n\n${definitions}${'\n'.repeat(size)}after`) }
      },
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('reads thousands of inline footnotes in one paragraph in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({ size, state: parsed(`${DIV}\n\n${'^['.repeat(size)}\n\nafter`) }),
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('reads thousands of separate inline footnotes before a long text without markup in linear time', () => {
    const results: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({
        size,
        state: parsed(`${DIV}\n\n${'^[a] '.repeat(size)}\n\n${'text '.repeat(size * 20)}`),
      }),
      ({ size, state }) => {
        results[size] = widgetTexts(state)
      },
      1000,
    )
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('compares thousands of widgets using the last of thousands of definitions after a change to it in linear time', () => {
    const htmlWidgets = (state: EditorState) =>
      decorationList(buildPreviewWidgets(state)).map((range) => range.value.spec.widget as HtmlBlockWidget)
    const results: Record<number, boolean[]> = {}
    const ratio = growthRatio(
      (size) => {
        const defs = Array.from({ length: size }, (_, i) => `[k${i}]: https://example.com/${'x'.repeat(40)}/${i}`)
        const doc = `${`<div>\n\n[k${size - 1}]\n\n</div>\n\n`.repeat(size)}${defs.join('\n')}`
        // A change at the end of the definition the widgets use, so comparing a whole-note key would read every one.
        return { size, before: htmlWidgets(parsed(`${doc}a\n`)), after: htmlWidgets(parsed(`${doc}b\n`)) }
      },
      ({ size, before, after }) => {
        results[size] = [...new Set(after.map((widget, i) => widget.eq(before[i] as HtmlBlockWidget)))]
      },
      1000,
    )
    expect(results).toEqual({ 1000: [false], 4000: [false] })
    expect(ratio).toBeLessThan(8)
  }, 30_000)

  it('finds the same constructs when openers of several names overlap or stay unclosed after many paragraphs', () => {
    const filler = 'Some text here.\n\n'.repeat(50)
    const section = '<section>\n\nin section\n\n</section>'
    expect(texts(`<div>\n\n${filler}${section}\n\n${filler}<p>\n\nHello\n\n</p>\n\nafter‸`)).toEqual([
      section,
      '<p>\n\nHello\n\n</p>',
    ])
    expect(texts(`<div>\n\n${filler}<section>\n\nx\n\n</div>\n\n${filler}</section>\n\n${DIV}\n\nafter‸`)).toEqual([
      DIV,
    ])
  })

  it('finds the HTML constructs of a note in time that does not grow with the number of opener tag names', () => {
    const names = HTML_POLICY.allowedTags.filter((name) => !VOID_ELEMENTS.has(name) && name !== 'col').slice(0, 64)
    const maxLength = Math.max(...names.map((name) => name.length))
    const counts: Record<number, number> = {}
    const lengths: Record<number, number> = {}
    const ratio = growthRatio(
      (count) => {
        // 64 HTML blocks of one length after 4000 paragraphs in every note; only the number of distinct names changes.
        const blocks = Array.from({ length: 64 }, (_, i) => {
          const name = names[i % count] as string
          return `<${name}>\n${'x'.repeat(1 + 2 * (maxLength - name.length))}\n</${name}>`
        })
        const text = `${'Some text here.\n\n'.repeat(4000)}${blocks.join('\n\n')}\n\nafter`
        lengths[count] = text.length
        return { count, state: parsed(text) }
      },
      ({ count, state }) => {
        counts[count] = htmlConstructs(state).length
      },
      16,
    )
    expect(counts).toEqual({ 16: 64, 64: 64 })
    expect(lengths[16]).toBe(lengths[64])
    // A scan per name gives about 4 for 4x the names, one scan for all names about 1.
    expect(ratio).toBeLessThan(2)
  }, 20_000)

  /** A construct whose rendered HTML reads a comment that the stand-in reads inside an attribute value. */
  const hiding = (text: string) => `<div>\n<b title="x\n\n${text}\n\nhttps://e.com <!-- c -->\n\n[l](u)\n\n</b></div>`

  it('renders thousands of nested constructs kept as source for their rendered HTML in linear time', () => {
    const results: Record<number, string[]> = {}
    let run = 0
    const ratio = growthRatio(
      (size) => ({
        size,
        // Each run a new note, so no check comes from the pass before.
        state: parsed(
          `${'<div>\n\n'.repeat(size)}${hiding(`run ${run++}`)}\n\n${'</div>\n\n'.repeat(size)}${DIV}\n\nafter`,
        ),
      }),
      ({ size, state }) => {
        results[size] = widgetTexts(state).filter((text) => text.startsWith('<'))
      },
      1000,
    )
    // The outermost div renders a comment: the divs inside it stay source with it, and only DIV renders.
    expect(results).toEqual({ 1000: [DIV], 4000: [DIV] })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('renders thousands of constructs in a note with thousands of link reference definitions in linear time', () => {
    const counts: Record<number, number> = {}
    let run = 0
    const ratio = growthRatio(
      (size) => {
        // Each run a new note, so no check comes from the pass before.
        const id = run++
        const blocks = Array.from({ length: size }, (_, i) => `<p>r${id}x${i}</p>\n\n`).join('')
        const definitions = Array.from({ length: size }, (_, i) => `[r${i}]: https://x.dev/${i}\n`).join('')
        return { size, state: parsed(`${blocks}${definitions}\nafter`) }
      },
      ({ size, state }) => {
        counts[size] = widgetTexts(state).filter((text) => text.startsWith('<p>')).length
      },
      1000,
    )
    expect(counts).toEqual({ 1000: 1000, 4000: 4000 })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('renders no construct again for its check after an edit outside every construct', () => {
    // Sources no other test checks, so none comes from an earlier pass.
    // Each holds a `<` that only the rendered check reads, so each is rendered for its check.
    const div = '<div>\n\nx <http://a b> <i>cached div</i>\n\n</div>'
    const p = '<p>\n\nx <http://a b> <i>cached p</i>\n\n</p>'
    const state = parsed(`${div}\n\n${p}\n\n${hiding('cached')}\n\nafter`)
    expect(widgetTexts(state).filter((text) => text.startsWith('<'))).toEqual([div, p])
    expect(freshConstructChecks()).toBe(3)
    const edited = state.update({ changes: { from: state.doc.length, insert: ' more' } }).state
    expect(widgetTexts(edited).filter((text) => text.startsWith('<'))).toEqual([div, p])
    expect(freshConstructChecks()).toBe(0)
  })

  it('renders no construct with markdown-it for its check while typing inside one with no tag across blocks', () => {
    // A source no other test checks, so none comes from an earlier pass.
    const doc =
      '<div align="center">\n\n**typing** here <kbd>K</kbd> <input type="checkbox" checked> and 1 < 2\n\n- [ ] task\n\n</div>\n\nafter'
    let state = parsed(doc)
    expect(htmlConstructs(state)).toHaveLength(1)
    expect(freshConstructChecks()).toBe(0)
    for (const char of 'abc') {
      const at = state.doc.toString().indexOf(' here')
      state = state.update({ changes: { from: at, insert: char } }).state
      expect(htmlConstructs(state)).toHaveLength(1)
      expect(freshConstructChecks()).toBe(0)
    }
  })

  it.each([
    'an autolink <https://example.com> and <me@example.com>',
    'a destination [a](<docs/a b.md>) and a title [b](c.md "<em>")',
    'an image destination ![a](<docs/a b.png>)',
    'an image title ![a](c.png "<em>")',
    'a plain image ![logo](x.png)',
    'escapes \\<b and \\<!-- x',
  ])('renders no construct with markdown-it for its check while typing inside one holding %s', (body) => {
    // Sources no other test checks, so none comes from an earlier pass.
    let state = parsed(`<div align="center">\n\ntyping here ${body}\n\n</div>\n\nafter`)
    expect(htmlConstructs(state)).toHaveLength(1)
    expect(freshConstructChecks()).toBe(0)
    for (const char of 'ab') {
      const at = state.doc.toString().indexOf(' here')
      state = state.update({ changes: { from: at, insert: char } }).state
      expect(htmlConstructs(state)).toHaveLength(1)
      expect(freshConstructChecks()).toBe(0)
    }
  })

  it('renders no construct with markdown-it for its check while typing inside one holding a definition markdown-it reads', () => {
    // A source no other test checks, so none comes from an earlier pass.
    let state = parsed('<div align="center">\n\ntyping here\n\n[a]: <docs/a b.md> "<em>"\n\n</div>\n\nafter')
    expect(htmlConstructs(state)).toHaveLength(1)
    expect(freshConstructChecks()).toBe(0)
    for (const char of 'ab') {
      const at = state.doc.toString().indexOf(' here')
      state = state.update({ changes: { from: at, insert: char } }).state
      expect(htmlConstructs(state)).toHaveLength(1)
      expect(freshConstructChecks()).toBe(0)
    }
  })

  it.each([
    ['an inline footnote', '<div align="center">\n\ntyping here^[a note] after.\n\n</div>\n\nafter'],
    [
      'a footnote reference and definition',
      '<div align="center">\n\ntyping here[^1]\n\n[^1]: A note.\n\n</div>\n\nafter',
    ],
    [
      'a plain footnote beside its summary',
      '<details>\n<summary>Placeholder</summary>\n\ntyping here^[a note] after.\n\n</details>\n\nafter',
    ],
    [
      'only its summary, before a footnote definition',
      '<details>\n<summary>Placeholder</summary>\n\ntyping here\n\n</details>\n\n[^1]: https://example.com\n\n## Next',
    ],
    [
      'only its summary, after a footnote definition that starts the note',
      '[^1]: https://example.com\n\n<details>\n<summary>Placeholder</summary>\n\ntyping here\n\n</details>\n\n## Next',
    ],
    [
      'only its summary, before a definition markdown-it refuses, holding a comment',
      '<details>\n<summary>Placeholder</summary>\n\ntyping here\n\n</details>\n\n[a]: javascript:x "<!--hidden-->"\n\n## Next',
    ],
    ['an inline footnote beside an unrelated tag pair', '<div>\n\n<b>x</b>\n\ntyping here^[note].\n\n</div>\n\nafter'],
    [
      'a footnote reference beside a tag pair, with its definition',
      '<details>\n<summary>S</summary>\n\nPress <kbd>K</kbd>[^1] typing here\n\n[^1]: A note.\n\n</details>\n\nafter',
    ],
    ['an inline footnote beside a code span holding a tag', '<div>\n\n`<x>` typing here^[note].\n\n</div>\n\nafter'],
    [
      'only its summary, after a definition that starts the note and holds a comment',
      '[a]: javascript:x "<!--c-->"\n\n<details>\n<summary>S</summary>\n\ntyping here\n\n</details>\n\nafter',
    ],
  ])(
    'renders no construct with markdown-it for its check while typing inside one holding %s with no HTML',
    (_, doc) => {
      // Sources no other test checks, so none comes from an earlier pass.
      let state = parsed(doc)
      expect(htmlConstructs(state)).toHaveLength(1)
      expect(freshConstructChecks()).toBe(0)
      for (const char of 'ab') {
        const at = state.doc.toString().indexOf(' here')
        state = state.update({ changes: { from: at, insert: char } }).state
        expect(htmlConstructs(state)).toHaveLength(1)
        expect(freshConstructChecks()).toBe(0)
      }
    },
  )

  it.each([
    ['an HTML block directly', '<div align="center">\n\ntyping here\n\n<img src="placeholder.png" />\n</div>\n\nafter'],
    ['a blank line', '<div align="center">\n\n<img src="placeholder.png" />\n\ntyping here\n\n</div>\n\nafter'],
    [
      'a one-line HTML block',
      '<div align="center">\n\ntyping here\n\n<img src="placeholder.png" />\n<pre>x</pre>\n\n</div>\n\nafter',
    ],
  ])(
    'renders no construct with markdown-it for its check while typing inside one whose self-closing tag line %s follows',
    (_, doc) => {
      // Sources no other test checks, so none comes from an earlier pass.
      let state = parsed(doc)
      expect(htmlConstructs(state)).toHaveLength(1)
      expect(freshConstructChecks()).toBe(0)
      for (const char of 'ab') {
        const at = state.doc.toString().indexOf(' here')
        state = state.update({ changes: { from: at, insert: char } }).state
        expect(htmlConstructs(state)).toHaveLength(1)
        expect(freshConstructChecks()).toBe(0)
      }
    },
  )

  it('reuses the check of a construct with no [ when an edit changes the note’s link references', () => {
    // A source no other test checks, so none comes from an earlier pass.
    const construct = '<div>\n\nx <http://a b> <i>no references here</i>\n\n</div>'
    const doc = `${construct}\n\n[l]: https://example.com\n\nafter`
    const state = parsed(doc)
    expect(widgetTexts(state).filter((text) => text.startsWith('<'))).toEqual([construct])
    expect(freshConstructChecks()).toBe(1)
    const at = doc.indexOf('example')
    const edited = state.update({ changes: { from: at, insert: 'x' } }).state
    expect(widgetTexts(edited).filter((text) => text.startsWith('<'))).toEqual([construct])
    expect(freshConstructChecks()).toBe(0)
  })

  it('checks a construct again when an edit elsewhere changes the note’s link references', () => {
    // A source no other test checks, so none comes from an earlier pass.
    // The note's definition of `[l]` changes how the construct renders, so its check is made again; it renders either way.
    const construct = '<div>\n\nx <http://a b> <i>cross</i> [l] ref\n\n</div>'
    const state = parsed(`${construct}\n\n[l]: u\n\nafter`)
    expect(widgetTexts(state).filter((text) => text.startsWith('<'))).toEqual([construct])
    const from = construct.length + 2
    const edited = state.update({ changes: { from, to: from + '[l]: u\n\n'.length } }).state
    expect(widgetTexts(edited).filter((text) => text.startsWith('<'))).toEqual([construct])
    expect(freshConstructChecks()).toBe(1)
  })

  it('reuses the check of a construct with a [ when an edit changes a link reference it does not use', () => {
    // A source no other test checks, so none comes from an earlier pass.
    const construct = '<div>\n\nx <http://a b> <i>cross</i> subset [label][r]\n\n</div>'
    const doc = `${construct}\n\n[r]: https://example.com\n[other]: https://other.dev\n\nafter`
    const state = parsed(doc)
    expect(widgetTexts(state).filter((text) => text.startsWith('<'))).toEqual([construct])
    expect(freshConstructChecks()).toBe(1)
    const at = doc.indexOf('other.dev')
    const edited = state.update({ changes: { from: at, insert: 'x' } }).state
    expect(widgetTexts(edited).filter((text) => text.startsWith('<'))).toEqual([construct])
    expect(freshConstructChecks()).toBe(0)
  })
})

describe('HTML block widget in a mounted editor', () => {
  let editor: LivePreviewEditor | undefined
  afterEach(() => {
    editor?.destroy()
    editor = undefined
  })

  it('renders the div’s Markdown, the raw table’s cell and the img through resolveAssetUrl', () => {
    const mounted = mountEditor(`${DIV}\n\n${TABLE}\n\n${IMG}\n\nend`, {
      resolveAssetUrl: (relPath) => `asset:${relPath}`,
    })
    editor = mounted.editor
    const { parent } = mounted
    expect(parent.querySelectorAll('.cm-lp-html-block')).toHaveLength(3)
    expect(parent.querySelector('.cm-lp-html-block div strong')?.textContent).toBe('Centered')
    expect(parent.querySelector('.cm-lp-html-block table td')?.textContent).toBe('x')
    expect(parent.querySelector('.cm-lp-html-block img')?.getAttribute('src')).toBe('asset:images/a.png')
  })

  it('renders a reference link with the note’s definition, and again when the definition changes', () => {
    const doc = '<div>\n\n[label][r]\n\n</div>\n\n[r]: https://example.com'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const link = () => mounted.parent.querySelector('.cm-lp-html-block a')
    expect(link()?.getAttribute('href')).toBe('https://example.com')
    expect(link()?.textContent).toBe('label')
    const at = doc.indexOf('example')
    editor.view.dispatch({ changes: { from: at, to: at + 'example'.length, insert: 'example.org' } })
    expect(link()?.getAttribute('href')).toBe('https://example.org.com')
  })

  it('applies a keystroke in a note with thousands of blocks and link reference definitions in linear time', () => {
    const mounted: LivePreviewEditor[] = []
    let run = 0
    try {
      const ratio = growthRatio(
        (size) => {
          const id = run++
          const blocks = Array.from({ length: size }, (_, i) => `<p>k${id}x${i}</p>\n\n`).join('')
          const url = `https://x.dev/${'a'.repeat(2000)}`
          const definitions = Array.from({ length: size }, (_, i) => `[k${i}]: ${url}/${i}\n`).join('')
          const { editor: view } = mountEditor(`${blocks}${definitions}\nafter`)
          mounted.push(view)
          forceParsing(view.view, view.view.state.doc.length, 1e9)
          return { view }
        },
        ({ view }) => {
          view.view.dispatch({ changes: { from: view.view.state.doc.length, insert: 'x' } })
        },
        1000,
      )
      expect(ratio).toBeLessThan(8)
    } finally {
      for (const view of mounted) view.destroy()
    }
  }, 30_000)

  it('renders a linked reference image with the note’s definitions', () => {
    const doc =
      '<div align="center">\n\n[![build][badge]][ci]\n\n</div>\n\n[badge]: images/b.png\n[ci]: https://ci.example'
    const mounted = mountEditor(doc, { resolveAssetUrl: (relPath) => `asset:${relPath}` })
    editor = mounted.editor
    const link = mounted.parent.querySelector('.cm-lp-html-block a')
    expect(link?.getAttribute('href')).toBe('https://ci.example')
    expect(link?.querySelector('img')?.getAttribute('src')).toBe('asset:images/b.png')
  })

  it('keeps an opened details widget when a footnote definition elsewhere in the note changes', () => {
    const doc = '<details>\n<summary>More</summary>\n\nBody\n\n</details>\n\nText'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    editor.view.dispatch({ changes: { from: doc.length, insert: '\n\n[^n]: A note.' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
  })

  it('keeps an opened details widget holding a reference link when a footnote definition elsewhere is added', () => {
    const doc = '<details>\n<summary>More</summary>\n\n[label][r]\n\n</details>\n\n[r]: https://example.com'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    editor.view.dispatch({ changes: { from: doc.length, insert: '\n\n[^n]: A note.' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
    expect(details.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
  })

  it('keeps an opened details widget with no reference link when a reference definition elsewhere changes', () => {
    const doc = '<details>\n<summary>More</summary>\n\nBody\n\n</details>\n\n[r]: https://example.com'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    const at = doc.indexOf('example')
    editor.view.dispatch({ changes: { from: at, insert: 'x' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
  })

  it.each(['- [ ] pack', 'see [a](b.md)', 'note[^1]\n\n[^1]: n', '[label][r]'])(
    'keeps an opened details widget holding %j when a reference definition it does not use is added or edited',
    (body) => {
      const doc = `<details>\n<summary>More</summary>\n\n${body}\n\n</details>\n\n[r]: https://example.com`
      const mounted = mountEditor(doc)
      editor = mounted.editor
      const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
      details.open = true
      editor.view.dispatch({ changes: { from: editor.view.state.doc.length, insert: '\n[docs]: https://x' } })
      expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
      const at = editor.view.state.doc.toString().indexOf('https://x')
      editor.view.dispatch({ changes: { from: at + 'https://x'.length, insert: 'y' } })
      expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
      expect(details.open).toBe(true)
    },
  )

  it.each([
    '- [ ] pack `[unused]`',
    'math $[unused]$',
    'see <https://a.example/[unused]>',
    'a <span title="[unused]">b</span>',
  ])('keeps an opened details widget holding %j when the definition labelled as its bracketed text changes', (body) => {
    const doc = `<details>\n<summary>S</summary>\n\n${body}\n\n</details>\n\n[unused]: https://a.example`
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    const at = editor.view.state.doc.toString().lastIndexOf('a.example')
    editor.view.dispatch({ changes: { from: at, to: at + 1, insert: 'b' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
  })

  it('keeps an opened details widget holding its own unused definition when an earlier same-label definition changes', () => {
    const doc =
      '[unused]: https://a.example\n\n<details>\n<summary>S</summary>\n\n- [ ] pack\n\n[unused]: https://local\n\n</details>'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    const at = doc.indexOf('a.example')
    editor.view.dispatch({ changes: { from: at, to: at + 1, insert: 'b' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
  })

  it('renders an opened details widget again when an earlier definition of a label its body uses changes', () => {
    const doc =
      '[used]: https://a.example\n\n<details>\n<summary>S</summary>\n\nsee [used]\n\n[used]: https://local\n\n</details>'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const at = doc.indexOf('a.example')
    editor.view.dispatch({ changes: { from: at, to: at + 1, insert: 'b' } })
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    expect(details.querySelector('a')?.getAttribute('href')).toBe('https://b.example')
  })

  it.each([
    'see [docs](./docs.md)',
    'see [docs](<./a b.md> "Title")',
    'see [docs][r]',
    'see [docs](\n./docs.md)',
    'see [docs](./docs.md\n"T")',
    '- see [docs](\n  ./docs.md)',
    'see [docs](\n<./docs.md>)',
    'see [docs](\n./docs.md) a | b',
    'a | b [docs](\n./docs.md)',
  ])('keeps an opened details widget holding %j when a definition labelled as its link text changes', (body) => {
    const doc = `<details>\n<summary>More</summary>\n\n${body}\n\n</details>\n\n[r]: https://r.dev\n[docs]: https://example.com`
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    const at = doc.indexOf('example')
    editor.view.dispatch({ changes: { from: at, insert: 'x' } })
    expect(mounted.parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details.open).toBe(true)
  })

  it.each([
    'see [docs]',
    'see [docs][]',
    'see [docs](javascript:alert)',
    'see [text][docs](./a.md)',
    'see [docs][\n\nr]',
    '| a |\n| - |\n| [docs][ | r] |',
    'see [docs](x "a\n# b")',
    'see [docs](x "a\n> b")',
    'see [docs](x "a\n\nb")',
    'see [docs](x "a\n| b") |\n| - |',
  ])('renders a details widget holding %j again when the definition it looks up changes', (body) => {
    const doc = `<details>\n<summary>More</summary>\n\n${body}\n\n</details>\n\n[docs]: https://example.com`
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const at = doc.indexOf('example')
    editor.view.dispatch({ changes: { from: at, insert: 'x' } })
    const rendered = mounted.parent.querySelector('.cm-lp-html-block details')
    expect(rendered?.querySelector('a')?.getAttribute('href')).toBe('https://xexample.com')
  })

  it('renders an opened details widget again with the new link when a definition it uses changes', () => {
    const doc = '<details>\n<summary>More</summary>\n\n- [ ] [label][R  ]\n\n</details>\n\n[r]: https://example.com'
    const mounted = mountEditor(doc)
    editor = mounted.editor
    const details = mounted.parent.querySelector('.cm-lp-html-block details') as HTMLDetailsElement
    details.open = true
    const at = doc.indexOf('example')
    editor.view.dispatch({ changes: { from: at, insert: 'x' } })
    const rendered = mounted.parent.querySelector('.cm-lp-html-block details')
    expect(rendered).not.toBe(details)
    expect(rendered?.querySelector('a')?.getAttribute('href')).toBe('https://xexample.com')
  })

  it('renders a footnote reference whose definition is outside the widget as literal text', () => {
    const mounted = mountEditor('<div>\n\nsee[^n]\n\n</div>\n\n[^n]: A note.')
    editor = mounted.editor
    const widget = mounted.parent.querySelector('.cm-lp-html-block') as HTMLElement
    expect(widget.textContent).toContain('see[^n]')
    expect(widget.querySelector('sup')).toBeNull()
    expect(widget.querySelector('a[href^="#"]')).toBeNull()
    expect(widget.querySelector('section.footnotes')).toBeNull()
  })
})
