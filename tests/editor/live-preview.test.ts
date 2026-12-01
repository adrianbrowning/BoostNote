// @vitest-environment happy-dom
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'

import { editorHost } from '../../src/editor/config.ts'
import { markdownSupport } from '../../src/editor/language.ts'
import { buildPreviewWidgets, previewWidgets } from '../../src/editor/live-preview/blocks.ts'
import { heldBlockReadings } from '../../src/editor/live-preview/inline-html.ts'
import { buildMarkerDecorations, livePreviewMarkers } from '../../src/editor/live-preview/markers.ts'
import { editorFocusTracking, setEditorFocused } from '../../src/editor/live-preview/selection.ts'
import {
  CheckboxWidget,
  DetailsWidget,
  ImageWidget,
  InlineHtmlWidget,
  MathWidget,
  MermaidWidget,
  TableWidget,
  toggleTaskAt,
} from '../../src/editor/live-preview/widgets.ts'
import { decorationList, growthRatio, hiddenTexts, markdownState } from './helpers.ts'

const hidden = (doc: string) => {
  const state = markdownState(doc)
  return hiddenTexts(state, buildMarkerDecorations(state))
}

const widgets = (doc: string, extensions: Extension = []) => {
  const state = markdownState(doc, extensions)
  return decorationList(buildPreviewWidgets(state)).map((range) => ({
    widget: range.value.spec.widget as unknown,
    block: range.value.spec.block === true,
    text: state.sliceDoc(range.from, range.to),
  }))
}

describe('marker hiding', () => {
  it('hides heading markers unless the cursor is on the heading line', () => {
    expect(hidden('# Title\n\ntext‸')).toEqual(['# '])
    expect(hidden('# Ti‸tle\n\ntext')).toEqual([])
    expect(hidden('## Closed ##\n‸')).toEqual(['## ', ' ##'])
  })

  it('hides emphasis, strong, strikethrough and code markers until the selection touches them', () => {
    expect(hidden('a *em* **strong** ~~del~~ `code`\n‸')).toEqual(['*', '*', '**', '**', '~~', '~~', '`', '`'])
    expect(hidden('a **str‸ong** *em*')).toEqual(['*', '*'])
    // A cursor right after the closing marker still counts as touching.
    expect(hidden('a **strong**‸ *em*')).toEqual(['*', '*'])
  })

  it('hides link brackets and the URL but keeps the label, carrying the href', () => {
    const state = markdownState('see [the docs](https://example.com "Title") now\n‸')
    const decorations = buildMarkerDecorations(state)
    expect(hiddenTexts(state, decorations)).toEqual(['[', '](https://example.com "Title")'])
    const link = decorations.find((range) => range.value.spec.class === 'cm-lp-link')
    expect(link && state.sliceDoc(link.from, link.to)).toBe('the docs')
    expect(link?.value.spec.attributes).toEqual({ 'data-href': 'https://example.com' })
    expect(hidden('see [the d‸ocs](https://example.com) now')).toEqual([])
  })

  it('hides blockquote markers on lines without the cursor', () => {
    expect(hidden('> one\n> two‸')).toEqual(['> '])
    expect(hidden('> one\n> two\n\n‸')).toEqual(['> ', '> '])
  })

  it('hides escapes and the bullet of task items', () => {
    expect(hidden('\\*not em\\*\n‸')).toEqual(['\\', '\\'])
    expect(hidden('- [ ] task\n\n‸')).toEqual(['- '])
  })

  it('hides fence lines of code blocks unless the cursor is inside', () => {
    expect(hidden('```js\nlet a\n```\n\n‸')).toEqual(['```js', '```'])
    expect(hidden('```js\nlet ‸a\n```')).toEqual([])
  })
})

describe('preview widgets', () => {
  it('renders mermaid fences as a block widget only while the cursor is outside', () => {
    const outside = widgets('```mermaid\ngraph TD\n  A --> B\n```\n\n‸')
    expect(outside).toHaveLength(1)
    expect(outside[0]?.block).toBe(true)
    expect(outside[0]?.widget).toBeInstanceOf(MermaidWidget)
    expect(outside[0]?.widget).toMatchObject({ source: 'graph TD\n  A --> B' })
    expect(widgets('```mermaid\ngraph ‸TD\n```\n')).toEqual([])
    // On the line right after the closing fence the block stays rendered.
    expect(widgets('```mermaid\ngraph TD\n```\n‸')).toHaveLength(1)
  })

  it('renders $$ blocks, ```math fences and inline $…$ with KaTeX widgets', () => {
    const [block] = widgets('$$\nE = mc^2\n$$\n\n‸')
    expect(block?.block).toBe(true)
    expect(block?.widget).toEqual(new MathWidget('E = mc^2', true))
    const [fence] = widgets('```math\n\\frac{1}{2}\n```\n\n‸')
    expect(fence?.widget).toEqual(new MathWidget('\\frac{1}{2}', true))
    const [inline] = widgets('Euler: $e^{i\\pi}$ ok\n‸')
    expect(inline).toMatchObject({ block: false, text: '$e^{i\\pi}$' })
    expect(inline?.widget).toEqual(new MathWidget('e^{i\\pi}', false))
    expect(widgets('$$\nE = ‸mc^2\n$$')).toEqual([])
    expect(widgets('Euler: $e^{i‸\\pi}$')).toEqual([])
    expect(widgets('costs $5 and $6\n‸')).toEqual([])
  })

  it('renders GFM tables as HTML with alignment and inline markdown', () => {
    const [table] = widgets('| a | b |\n| :-: | --: |\n| **x** | `y \\| z` |\n\n‸')
    expect(table?.block).toBe(true)
    const html = table?.widget instanceof TableWidget ? table.widget.html : ''
    expect(html).toContain('<th style="text-align:center">a</th>')
    expect(html).toContain('<td style="text-align:center"><strong>x</strong></td>')
    expect(html).toContain('<td style="text-align:right"><code>y | z</code></td>')
    expect(widgets('| a | b |\n| - | - |\n| 1 | ‸2 |')).toEqual([])
  })

  it('unwraps <...> image destinations in table cells before the relative-link check', () => {
    const resolved: string[] = []
    const host = editorHost.of({
      resolveAssetUrl: (relPath) => {
        resolved.push(relPath)
        return `asset:${relPath}`
      },
      saveAsset: async () => '',
      assetPlace: () => undefined,
      onOpenLink: () => {},
    })
    const [table] = widgets(
      '| a | b |\n| - | - |\n| ![a](<https://x/a.png>) | ![a](<my note.assets/1.png>) |\n\n‸',
      host,
    )
    const html = table?.widget instanceof TableWidget ? table.widget.html : ''
    expect(html).toContain('<td><img src="https://x/a.png" alt="a"></td>')
    expect(html).toContain('<td><img src="asset:my note.assets/1.png" alt="a"></td>')
    expect(resolved).toEqual(['my note.assets/1.png'])
  })

  it('renders images through resolveAssetUrl with alt text and size', () => {
    const host = editorHost.of({
      resolveAssetUrl: (relPath) => `boost://app/vault-asset/${relPath}`,
      saveAsset: async () => '',
      assetPlace: () => undefined,
      onOpenLink: () => {},
    })
    const [local] = widgets('![A cat|320x200](./note.assets/cat.png)\n‸', host)
    expect(local?.widget).toEqual(new ImageWidget('boost://app/vault-asset/./note.assets/cat.png', 'A cat', 320, 200))
    const [remote] = widgets('![logo](https://example.com/logo.svg)\n‸', host)
    expect(remote?.widget).toEqual(new ImageWidget('https://example.com/logo.svg', 'logo', undefined, undefined))
    expect(widgets('![logo](https://example.com/l‸ogo.svg)')).toEqual([])
    // Not relative under the shared isRelativeLink rule, so used as written.
    const [anchor] = widgets('![x](#top)\n‸', host)
    expect(anchor?.widget).toEqual(new ImageWidget('#top', 'x', undefined, undefined))
    const [bracketed] = widgets('![a](<my note.assets/1.png>)\n‸', host)
    expect(bracketed?.widget).toEqual(
      new ImageWidget('boost://app/vault-asset/my note.assets/1.png', 'a', undefined, undefined),
    )
    const [bracketedRemote] = widgets('![a](<https://x/a.png>)\n‸', host)
    expect(bracketedRemote?.widget).toEqual(new ImageWidget('https://x/a.png', 'a', undefined, undefined))
  })

  it('renders an empty image destination as an empty src and keeps reference images as text', () => {
    const resolved: string[] = []
    const host = editorHost.of({
      resolveAssetUrl: (relPath) => {
        resolved.push(relPath)
        return `asset:${relPath}`
      },
      saveAsset: async () => '',
      assetPlace: () => undefined,
      onOpenLink: () => {},
    })
    const [empty] = widgets('![a]()\n‸', host)
    expect(empty?.widget).toEqual(new ImageWidget('', 'a', undefined, undefined))
    expect(widgets('![a][ref]\n\n[ref]: x.png\n‸', host)).toEqual([])
    expect(widgets('![a]\n‸', host)).toEqual([])
    expect(resolved).toEqual([])
  })

  it('renders ![a]( "t") with the CommonMark destination "t", the same src as table cells', () => {
    const resolved: string[] = []
    const host = editorHost.of({
      resolveAssetUrl: (relPath) => {
        resolved.push(relPath)
        return `asset:${relPath}`
      },
      saveAsset: async () => '',
      assetPlace: () => undefined,
      onOpenLink: () => {},
    })
    // CommonMark: with no destination before it, ` "t"` is the destination, not a title,
    // so this path gives the same src as renderInlineMarkdown.
    const [titled] = widgets('![a]( "t")\n‸', host)
    expect(titled?.widget).toEqual(new ImageWidget('asset:"t"', 'a', undefined, undefined))
    expect(resolved).toEqual(['"t"'])
  })

  it('renders task markers as checkboxes unless the cursor touches the marker', () => {
    const items = widgets('- [ ] open\n- [x] done\n\n‸')
    const boxes = items.filter((item) => item.widget instanceof CheckboxWidget)
    expect(boxes.map((box) => (box.widget as CheckboxWidget).checked)).toEqual([false, true])
    expect(items.some((item) => item.text === ' done')).toBe(true)
    expect(widgets('- [‸x] done').filter((item) => item.widget instanceof CheckboxWidget)).toEqual([])
  })

  it('toggles task markers in the source', () => {
    const state = markdownState('- [ ] open\n- [X] done')
    const open = state.update(toggleTaskAt(state, 2) ?? {}).state
    expect(open.doc.toString()).toBe('- [x] open\n- [X] done')
    const done = open.update(toggleTaskAt(open, 13) ?? {}).state
    expect(done.doc.toString()).toBe('- [x] open\n- [ ] done')
    expect(toggleTaskAt(state, 0)).toBeNull()
  })
})

describe('details widgets', () => {
  const DETAILS = '<details>\n<summary>More</summary>\n\nA paragraph with **bold**.\n\n</details>'

  it('renders a top-level details construct as one block widget from the <details> line to the </details> line', () => {
    const found = widgets(`Intro\n\n${DETAILS}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: DETAILS })
    expect(found[0]?.widget).toBeInstanceOf(DetailsWidget)
    expect(found[0]?.widget).toMatchObject({ source: DETAILS })
  })

  it('shows the source while the cursor is on any line of the construct or a selection overlaps it', () => {
    const doc = `Intro\n\n${DETAILS}\n\nafter`
    const start = doc.indexOf('<details>')
    const lines = DETAILS.split('\n')
    let lineStart = start
    for (const line of lines) {
      const lineEnd = lineStart + line.length
      for (const pos of new Set([lineStart, lineEnd])) {
        expect(widgets(`${doc.slice(0, pos)}‸${doc.slice(pos)}`), `cursor at ${pos} on line ${line}`).toEqual([])
      }
      lineStart = lineEnd + 1
    }
    expect(widgets(`In«tro\n\n<det»ails>${doc.slice(start + '<details>'.length)}`)).toEqual([])
    // Both ends outside the construct, which lies inside the range.
    expect(widgets(`In«tro\n\n${DETAILS}\n\naf»ter`)).toEqual([])
  })

  it('keeps an unmatched <details>, one in a blockquote and one in a list item as source', () => {
    expect(widgets('<details>\n<summary>More</summary>\n\nbody\n\nafter‸')).toEqual([])
    expect(widgets('> <details>\n> <summary>More</summary>\n>\n> body\n>\n> </details>\n\nafter‸')).toEqual([])
    expect(widgets('- <details>\n  <summary>More</summary>\n\n  body\n\n  </details>\n\nafter‸')).toEqual([])
    // Only indentation precedes this one on its line: it stays source because it is not a top-level block.
    expect(widgets('- item\n\n  <details>\n  <summary>More</summary>\n\n  body\n\n  </details>\n\nafter‸')).toEqual([])
  })

  it('renders a nested details construct as part of the outer widget only', () => {
    const nested =
      '<details>\n<summary>Outer</summary>\n\n<details>\n<summary>Inner</summary>\n\ninner body\n\n</details>\n\nouter body\n\n</details>'
    const found = widgets(`${nested}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: nested })
    expect(found[0]?.widget).toMatchObject({ source: nested })
    // The cursor reveals the outer source; the inner details there stays source too.
    const revealed = widgets(nested.replace('outer body', 'outer ‸body'))
    expect(revealed.filter((item) => item.widget instanceof DetailsWidget)).toEqual([])
  })

  it('renders the widget under the cursor while the editor is unfocused', () => {
    const state = markdownState(`<details>\n<summary>Mo‸re</summary>\n\nbody\n\n</details>`, editorFocusTracking)
    const found = decorationList(buildPreviewWidgets(state))
    expect(found).toHaveLength(1)
    expect(found[0]?.value.spec.widget).toBeInstanceOf(DetailsWidget)
  })

  it('keeps an HTML comment block as source', () => {
    expect(widgets('<!-- note -->\n\nafter‸')).toEqual([])
  })

  /** A state for `prefix`, DETAILS and a paragraph, whose whole parse is in its field. */
  const parsedAfter = (prefix: string) =>
    // markdownState parses the whole doc; an empty transaction moves that tree into the state's field.
    markdownState(`${prefix}${DETAILS}\n\nafter`).update({}).state
  const widgetTexts = (state: EditorState) =>
    decorationList(buildPreviewWidgets(state)).map((range) => state.sliceDoc(range.from, range.to))
  /** Asserts that building widgets after `prefix(n)` finds DETAILS and grows linearly with `n`; parsing is untimed. */
  const expectLinearAfter = (prefix: (n: number) => string, n: number) => {
    const sizes: Record<number, string[]> = {}
    const ratio = growthRatio(
      (size) => ({ size, state: parsedAfter(prefix(size)) }),
      ({ size, state }) => {
        sizes[size] = widgetTexts(state)
      },
      n,
    )
    expect(sizes).toEqual({ [n]: [DETAILS], [4 * n]: [DETAILS] })
    // Linear growth gives about 4 for the 4x input, quadratic about 16.
    expect(ratio).toBeLessThan(8)
  }

  it('builds widgets for thousands of unmatched <details> blocks in linear time', () => {
    expectLinearAfter((n) => '<details>\n\n'.repeat(n), 1000)
  })

  it.each(['<div a\n\n', '<div><!--\n\n', '<iframe>\n\n', '<div><!X\n\n', '<div></ x\n\n'])(
    'builds widgets in linear time after thousands of HTML blocks that each leave %j open',
    (block) => {
      expectLinearAfter((n) => block.repeat(n), 2000)
    },
  )

  it('builds widgets after a blockquote nested thousands of levels deep', () => {
    const prefix = `${'> '.repeat(20000)}x\n\n`
    expect(widgetTexts(parsedAfter(prefix))).toEqual([DETAILS])
    expect(() => buildMarkerDecorations(markdownState(`${prefix}${DETAILS}`))).not.toThrow()
  })

  it('builds widgets in linear time for many closers in a deep blockquote', () => {
    // Depth and closers both grow with n, so work per closer that grows with the depth shows as quadratic.
    expectLinearAfter((n) => `${'> '.repeat(n / 4)}${'</details>'.repeat(n)}\n\n`, 8000)
  })

  it('renders back-to-back sections sharing an HTML block as one widget covering both', () => {
    const both =
      '<details>\n<summary>A</summary>\n\na body\n\n</details>\n<details>\n<summary>B</summary>\n\nb body\n\n</details>'
    const found = widgets(`${both}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: both })
  })

  it('closes a construct on an inline </details> at the end of a paragraph', () => {
    const inline = '<details>\n<summary>More</summary>\n\nbody</details>'
    expect(widgets(`${inline}\n\nafter‸`).map((item) => item.text)).toEqual([inline])
  })

  it('builds no inner widget and hides no marker in a construct the cursor touches', () => {
    const doc = '<details>‸\n<summary>More</summary>\n\n![a](a.png) **bold**\n\n## Head\n\n</details>'
    expect(widgets(doc)).toEqual([])
    expect(hidden(doc)).toEqual([])
  })

  it('ignores details tags inside comments, quoted attribute values and raw-text elements', () => {
    for (const doc of [
      '<details>\n<summary>More</summary>\n<!-- </details> -->\n\nbody\n\n</details>',
      '<details>\n<summary>More</summary>\n<!-- <details> -->\n\nbody\n\n</details>',
      '<details>\n<summary title="</details>">More</summary>\n\nbody\n\n</details>',
      "<details>\n<summary title='<details>'>More</summary>\n\nbody\n\n</details>",
      '<details>\n<summary>More</summary>\n\n<script>"</details>"</script>\n\nbody\n\n</details>',
      '<details>\n<summary>More</summary>\n\n<style>/* <details> */</style>\n\nbody\n\n</details>',
      '<details>\n<summary>More</summary>\n<textarea></details></textarea>\n\nbody\n\n</details>',
      '<details>\n<summary>More</summary>\n\n<script data-x="</script>"><details></script>\n\nbody\n\n</details>',
    ]) {
      expect(
        widgets(`${doc}\n\nafter‸`).map((item) => item.text),
        doc,
      ).toEqual([doc])
    }
  })

  it('counts details tags inside a <pre> block as markup', () => {
    const doc = '<details>\n<summary>More</summary>\n\n<pre></details></pre>'
    expect(widgets(`${doc}\n\nafter‸`).map((item) => item.text)).toEqual([doc])
  })

  it('keeps a closed section when the block holding its closer opens a section that is never closed', () => {
    const closed = '<details>\n<summary>A</summary>\n\na\n\n</details>\n<details>\n<summary>B</summary>'
    expect(widgets(`${closed}\n\nb‸`).map((item) => item.text)).toEqual([closed])
    const inline = '<details>\n<summary>A</summary>\n\nbody</details> <details>'
    expect(widgets(`${inline}\n\nb‸`).map((item) => item.text)).toEqual([inline])
  })

  const texts = (doc: string) => widgets(doc).map((item) => item.text)
  const sec = (name: string) => `<details>\n<summary>${name}</summary>\n\n${name} body\n\n</details>`
  /** Wraps `inner` in a details section with a body and a closer, so a swallowed closer leaves one widget over all. */
  const around = (inner: string) => `<details>\n<summary>S</summary>\n${inner}\n\nbody\n\n</details>`

  it('ends a run of closed back-to-back sections at the last block that closes them all when the next is never closed', () => {
    const run = `${sec('A')}\n${sec('B')}\n${sec('C')}\n<details>\n<summary>D</summary>`
    expect(texts(`${run}\n\nd‸`)).toEqual([run])
  })

  it('carries an open comment, raw-text element, attribute value or tag from one HTML block into the next', () => {
    for (const doc of [
      around('<!--\n\n</details> -->'),
      around('<script>\n\n</details></script>'),
      around('<style>\n\n</details></style>'),
      around('<textarea>\n\n</details></textarea>'),
      '<details>\n<summary title="a\n\n</details>">S</summary>\n\nbody\n\n</details>',
      around('<b\n\n</details>'),
    ]) {
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
  })

  it('ends a tag left open by an HTML block at the markup of a following Markdown block, not at a link reference', () => {
    const paragraph = '<details>\n<summary>S</summary>\n<b\n\ntext\n\n</details>'
    expect(texts(`${paragraph}\n\nafter‸`)).toEqual([paragraph])
    const reference = around('<b\n\n[x]: /url\n\n</details>')
    expect(texts(`${reference}\n\nafter‸`)).toEqual([reference])
  })

  it('closes a comment opened in an earlier block at a comment block or an inline comment', () => {
    for (const doc of [
      '<details>\n<summary>S</summary>\n<!--\n\n<!-- x -->\n\n</details>',
      '<details>\n<summary>S</summary>\n<!--\n\ntext <!-- x --> more\n\n</details>',
      // markdown-it writes processing instructions as written too.
      '<details>\n<summary>S</summary>\n<!--\n\n<?php --> ?>\n\n</details>',
      '<details>\n<summary>S</summary>\n<!--\n\ntext <?x --> ?> more\n\n</details>',
    ]) {
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
  })

  it('reads xmp, iframe, noembed, noframes and title content as raw text and plaintext to the end', () => {
    for (const name of ['xmp', 'iframe', 'noembed', 'noframes', 'title', 'TITLE']) {
      const doc = around(`<${name}></details></${name}>`)
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
    expect(texts(`${around('<plaintext></plaintext></details>')}\n\nafter‸`)).toEqual([])
  })

  it('reads noscript content as markup, as the widget parses it', () => {
    const doc = '<details>\n<summary>S</summary>\n<noscript></details>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it('ends raw text only at an end tag of the same name, attributes and a slash allowed', () => {
    for (const closer of ['</textarea foo="x">', '</textarea/>', '</TEXTAREA\n>']) {
      const doc = `<details>\n<summary>S</summary>\n<textarea>x${closer}</details>`
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
    const longer = around('<textarea></textareax></details></textarea>')
    expect(texts(`${longer}\n\nafter‸`)).toEqual([longer])
  })

  it('keeps a </details> inside a double-escaped script as script text', () => {
    const doc = around('<script><!--<script></script></details></script>')
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
    const escaped = '<details>\n<summary>S</summary>\n<script><!--</script></details>'
    expect(texts(`${escaped}\n\nafter‸`)).toEqual([escaped])
  })

  it('reads <!-->, <!---> and --!> as comment ends and bogus comments up to the first >', () => {
    for (const line of ['<!--> </details>', '<!---> </details>', '<!-- x --!> </details>', '<!-- x ---> </details>']) {
      const doc = `<details>\n<summary>S</summary>\n${line}`
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
    for (const bogus of ['<?php </details> ?>', '<![CDATA[ </details> ]]>', '<!X </details>', '</ x </details>']) {
      const doc = around(bogus)
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
  })

  it('reads tag names and attribute quotes as the browser does', () => {
    for (const doc of [around('</details.x>'), around('<b x"y </details>')]) {
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
    const unquoted = '<details>\n<summary>S</summary>\n<b title=x"y></b></details>\n<i title="z"></i>'
    expect(texts(`${unquoted}\n\nafter‸`)).toEqual([unquoted])
  })

  it('counts details tags inside inline markup of a paragraph', () => {
    const doc = '<details>\n<summary>S</summary>\n\n**body</details>**'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it('reads a tag named after an Object property as an ordinary tag', () => {
    const doc = '<details>\n<summary>S</summary>\n<constructor></details>'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })

  it('scans each HTML block outside every open details tag afresh, as the widget renders it alone', () => {
    for (const before of ['<xmp>', '<iframe>', '<div title="x']) {
      expect(texts(`${before}\n\n${DETAILS}\n\nafter‸`), before).toEqual([DETAILS])
    }
  })

  it('ends an attribute value an HTML block left open where the text or markup markdown-it writes ends it', () => {
    for (const [open, between] of [
      ["<b title='x", "it's fine"],
      ['<b title="x', 'see [a](u)'],
      ['<b title="x', '## Head'],
      ['<b title="x', '![a](u)'],
      ['<b title="x', '<https://e.com>'],
      ['<b title="x', 'Head\n===='],
      ['<b title="x', 'Head\n----'],
      ['<b title="x', '```js\nx\n```'],
      ['<b title="x', '- [ ] task'],
      ['<b title="x', '$x$'],
      ['<b title="x', '$$\nx\n$$'],
    ]) {
      const doc = `<details>\n<summary>S</summary>\n${open}\n\n${between}\n\n</details>`
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([doc])
    }
    // markdown-it writes a quote in text as &quot;, so the value runs on and swallows the closer.
    expect(texts('<details>\n<summary>S</summary>\n<b title="x\n\nsay "hi"\n\n</details>\n\nafter‸')).toEqual([])
  })

  it('ends a construct at a heading, blockquote or list item whose </details> closes it, as the browser does', () => {
    for (const block of [
      '## x</details>',
      'x</details>\n---',
      '> </details>',
      '- a\n  </details>',
      '1. a\n   </details>',
      '> - a\n>   </details>',
    ]) {
      const construct = `<details>\n<summary>S</summary>\n\n${block}`
      expect(texts(`${construct}\n\nbody\n\n</details>\n\nafter‸`), block).toEqual([construct])
    }
    const onlyCloser = '<details>\n<summary>S</summary>\n\n- item\n  </details>'
    expect(texts(`${onlyCloser}\n\nafter‸`)).toEqual([onlyCloser])
  })

  it('closes details opened in a heading, blockquote, list item or table at its end, leaving the outer construct', () => {
    for (const inner of [
      '- <details><summary>i</summary>x</details>',
      '## <details>',
      '> <details>',
      '- <details>',
      '> <details>\n>\n> - a\n>   </details>',
      '| a |\n| - |\n| </details> |',
      '| a |\n| - |\n| <details> |',
    ]) {
      const doc = `<details>\n<summary>S</summary>\n\n${inner}\n\nbody\n\n</details>`
      expect(texts(`${doc}\n\nafter‸`), inner).toEqual([doc])
    }
  })

  it('ends the elements inside the details a </details> closes, so later tags there count outside them', () => {
    // The list item's closer closes the quote's details and ends the list item: the next opener is the quote's.
    const quote =
      '<details>\n<summary>S</summary>\n\n> x <details>\n>\n> - a\n>   </details><details>\n>\n> y </details>'
    const doc = `${quote}\n\nbody\n\n</details>`
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
    // The quote's closer closes N and ends the quote, so the next opener stays open: the last closer is its, not
    // S's, and N runs on to it as back-to-back sections do, while S is never closed.
    const nested = '<details>\n<summary>N</summary>\n\n> </details><details>\n\n</details>'
    expect(texts(`<details>\n<summary>S</summary>\n\n${nested}\n\nafter‸`)).toEqual([nested])
  })

  it('skips the Markdown widgets inside a shown details widget', () => {
    const construct =
      '<details>\n<summary>More</summary>\n\n![a](a.png)\n\n- [ ] task\n\n| a |\n| - |\n| 1 |\n\n</details>'
    const found = widgets(`${construct}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: construct })
    expect(found[0]?.widget).toBeInstanceOf(DetailsWidget)
    // The cursor shows the construct's exact source: no image widget either.
    const revealed = widgets(construct.replace('![a](a.png)', '![a](a.png)‸'))
    expect(
      revealed.filter((item) => item.widget instanceof ImageWidget || item.widget instanceof DetailsWidget),
    ).toEqual([])
  })

  it('renders two separate constructs as two widgets and reveals only the one the cursor is in', () => {
    const second = DETAILS.replace('More', 'Less')
    const doc = `${DETAILS}\n\nmiddle\n\n${second}\n\nafter`
    const both = widgets(`${doc}‸`)
    expect(both.map((item) => item.text)).toEqual([DETAILS, second])
    expect(both.every((item) => item.widget instanceof DetailsWidget)).toBe(true)
    const cursor = `${doc.replace('Less', 'Less‸')}`
    expect(widgets(cursor).map((item) => item.text)).toEqual([DETAILS])
    const state = markdownState(cursor)
    const secondFrom = doc.lastIndexOf('<details>')
    const hiddenIn = buildMarkerDecorations(state).filter(
      (range) => range.value.point && !range.value.spec.widget && range.from >= secondFrom,
    )
    expect(hiddenIn).toEqual([])
    expect(hidden(cursor)).toEqual(['**', '**'])
  })

  it('does not close a construct on a </details> in fenced or inline code', () => {
    const construct =
      '<details>\n<summary>More</summary>\n\n```html\n</details>\n```\n\nUse `</details>` to close.\n\n</details>'
    expect(texts(`${construct}\n\nafter‸`)).toEqual([construct])
  })

  it('reads a </details> after an unclosed comment or script as comment or script text', () => {
    for (const doc of [
      '<details>\n<summary>More</summary>\n<!-- </details>\n\nbody\n\n</details>',
      '<details>\n<summary>More</summary>\n<script></details>\n\nbody\n\n</details>',
    ]) {
      expect(texts(`${doc}\n\nafter‸`), doc).toEqual([])
    }
  })

  it('counts a details tag whose > comes in a later block in the block that holds the >', () => {
    const doc = '<details>\n<summary>S</summary>\n\nbody\n\n</details\n\ntext'
    expect(texts(`${doc}\n\nafter‸`)).toEqual([doc])
  })
})

describe('unfocused editor', () => {
  // With focus tracking installed, a state starts unfocused, like a freshly created view.
  const unfocused = (doc: string) => markdownState(doc, editorFocusTracking)
  const focus = (state: EditorState) => state.update({ effects: setEditorFocused.of(true) }).state

  it('hides markers on the cursor line until the view is focused', () => {
    const heading = unfocused('# Ti‸tle')
    expect(hiddenTexts(heading, buildMarkerDecorations(heading))).toEqual(['# '])
    const bold = unfocused('a **str‸ong**')
    expect(hiddenTexts(bold, buildMarkerDecorations(bold))).toEqual(['**', '**'])
    const focused = focus(bold)
    expect(hiddenTexts(focused, buildMarkerDecorations(focused))).toEqual([])
  })

  it('renders block widgets under the cursor until the view is focused, recomputing on focus change', () => {
    const math = unfocused('$$\nE = ‸mc^2\n$$')
    expect(decorationList(buildPreviewWidgets(math)).map((range) => range.value.spec.widget)).toEqual([
      new MathWidget('E = mc^2', true),
    ])
    const table = markdownState('| a | b |\n| - | - |\n| 1 | ‸2 |', [editorFocusTracking, previewWidgets])
    const tableWidgets = (state: EditorState) => decorationList(state.field(previewWidgets))
    expect(tableWidgets(table)).toHaveLength(1)
    const focused = focus(table)
    expect(tableWidgets(focused)).toEqual([])
    expect(tableWidgets(focused.update({ effects: setEditorFocused.of(false) }).state)).toHaveLength(1)
  })

  it('rebuilds a mounted view’s markers when focus arrives and leaves', () => {
    const parent = document.createElement('div')
    document.body.append(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '# Title **bold**',
        selection: { anchor: 11 },
        extensions: [markdownSupport(), editorFocusTracking, livePreviewMarkers],
      }),
    })
    try {
      expect(view.hasFocus).toBe(false)
      expect(view.contentDOM.textContent).toBe('Title bold')
      // The effect EditorView.focusChangeEffect produces; real DOM focus in happy-dom re-enters CodeMirror updates.
      view.dispatch({ effects: setEditorFocused.of(true) })
      expect(view.contentDOM.textContent).toBe('# Title **bold**')
      view.dispatch({ effects: setEditorFocused.of(false) })
      expect(view.contentDOM.textContent).toBe('Title bold')
    } finally {
      view.destroy()
      parent.remove()
    }
  })

  it('renders a mounted view’s image src through resolveAssetUrl only for relative links', () => {
    const parent = document.createElement('div')
    document.body.append(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '![cat](./note.assets/cat.png)\n\n![top](#top)\n\ntext',
        extensions: [
          markdownSupport(),
          editorFocusTracking,
          previewWidgets,
          editorHost.of({
            resolveAssetUrl: (relPath) => `boost://app/vault-asset/${relPath}`,
            saveAsset: async () => '',
            assetPlace: () => undefined,
            onOpenLink: () => {},
          }),
        ],
      }),
    })
    try {
      const srcs = [...view.dom.querySelectorAll('img.cm-lp-image')].map((img) => img.getAttribute('src'))
      expect(srcs).toEqual(['boost://app/vault-asset/./note.assets/cat.png', '#top'])
    } finally {
      view.destroy()
      parent.remove()
    }
  })
})

describe('inline HTML widgets', () => {
  const inline = (doc: string, extensions: Extension = []) =>
    widgets(doc, extensions).map(({ widget, block, text }) => ({
      inline: widget instanceof InlineHtmlWidget,
      block,
      text,
    }))

  it('renders an allow-listed tag pair in a paragraph as one inline widget over exactly the tags', () => {
    expect(inline('Press <kbd>Ctrl</kbd> now\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>Ctrl</kbd>' }])
    expect(inline('H<sub>2</sub>O\n\n‸')).toEqual([{ inline: true, block: false, text: '<sub>2</sub>' }])
    expect(inline('a<br>b\n\n‸')).toEqual([{ inline: true, block: false, text: '<br>' }])
    expect(inline('# A <kbd>K</kbd>\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>K</kbd>' }])
    expect(inline('A <kbd>K</kbd>\n===\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>K</kbd>' }])
    expect(inline('A <kbd>K</kbd>\n---\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>K</kbd>' }])
    expect(inline('Intro text\n  Press <kbd>Ctrl</kbd> now\n\n‸')).toEqual([
      { inline: true, block: false, text: '<kbd>Ctrl</kbd>' },
    ])
    expect(inline('Text <span>![a](b.png)</span> more\n\n‸')).toEqual([
      { inline: true, block: false, text: '<span>![a](b.png)</span>' },
    ])
  })

  it('renders every allow-listed phrasing void tag as a span on its own', () => {
    expect(inline('a <input type="checkbox" checked> b\n\n‸')).toEqual([
      { inline: true, block: false, text: '<input type="checkbox" checked>' },
    ])
    expect(inline('a<wbr>b\n\n‸')).toEqual([{ inline: true, block: false, text: '<wbr>' }])
  })

  it('keeps block-level tags in a paragraph as source: only phrasing tags pair inline', () => {
    for (const doc of [
      'See <div>a</div> here',
      'See <details><summary>s</summary>b</details> here',
      'Text <table><tr><td>x</td></tr></table> more',
      'x <hr> y',
      'See <span><p>a</p></span> here',
    ]) {
      expect(inline(`${doc}\n\n‸`), doc).toEqual([])
    }
  })

  it('reports each line break a rendered span introduces', () => {
    const breaks = (doc: string) =>
      decorationList(buildPreviewWidgets(markdownState(`${doc}\n\n‸`))).map(
        (range) => (range.value.spec.widget as InlineHtmlWidget).lineBreaks,
      )
    expect(breaks('a<br>b')).toEqual([1])
    expect(breaks('H<sub>2</sub>O')).toEqual([0])
    expect(breaks('x <span>a<br>b<br/>c  \nd `<br>`</span> y')).toEqual([3])
  })

  it('keeps the outermost span when allow-listed tags nest', () => {
    expect(inline('x <b>a <i>b</i> c</b> y\n\n‸')).toEqual([
      { inline: true, block: false, text: '<b>a <i>b</i> c</b>' },
    ])
    // An outer pair that stays source for a comment in it leaves the pair inside to render on its own.
    expect(inline('x <b>a <i>b</i> <!--c--></b> y\n\n‸')).toEqual([{ inline: true, block: false, text: '<i>b</i>' }])
  })

  it('keeps mis-nested tags as source and still renders a valid span after them', () => {
    expect(inline('x <b>a <i>b</b> c</i> y\n\n‸')).toEqual([])
    expect(inline('x <b>a <i>b</b> <kbd>K</kbd> c</i> y\n\n‸')).toEqual([
      { inline: true, block: false, text: '<kbd>K</kbd>' },
    ])
  })

  it('pairs tags inside bold, italic, strikethrough or link text, within the same inline parent only', () => {
    expect(inline('**Press <kbd>Ctrl</kbd>** now\n\n‸')).toEqual([
      { inline: true, block: false, text: '<kbd>Ctrl</kbd>' },
    ])
    expect(inline('[<kbd>K</kbd>](https://x)\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>K</kbd>' }])
    expect(inline('[<img src="badge.svg">](https://x)\n\n‸')).toEqual([
      { inline: true, block: false, text: '<img src="badge.svg">' },
    ])
    expect(inline('a ~~*<sub>2</sub>*~~ b\n\n‸')).toEqual([{ inline: true, block: false, text: '<sub>2</sub>' }])
    expect(inline('**<span>$x$</span>** now\n\n‸')).toEqual([{ inline: true, block: false, text: '<span>$x$</span>' }])
    expect(inline('*a <kbd>K* </kbd>\n\n‸')).toEqual([])
  })

  it('pairs a closing tag with the innermost open tag of its name', () => {
    expect(inline('x <span>a <span>b</span> c</span> y\n\n‸')).toEqual([
      { inline: true, block: false, text: '<span>a <span>b</span> c</span>' },
    ])
    expect(inline('<b>x <b>y</b>\n\n‸')).toEqual([{ inline: true, block: false, text: '<b>y</b>' }])
    expect(inline('x <b>a <b>b</b> y\n\n‸')).toEqual([{ inline: true, block: false, text: '<b>b</b>' }])
  })

  it('keeps a pair as source when it holds a comment, a tag off the allow-list or an unmatched tag', () => {
    for (const doc of [
      '<span>x<!-- c -->y</span>',
      '<span><blink>x</blink></span>',
      '<span><script>x</script></span>',
      '<span><kbd>x</span>',
      '<span>x</kbd></span>',
      '<span>a</br></span>',
      '<span>*a<!-- c -->*</span>',
      '<span>*<kbd>a*</span>',
      '<b>a <i>b <!-- c --></i></b>',
      '<b>1<i>2</b>3</i>',
      // Superscript and subscript runs are opaque in lezer's tree, but markdown-it reads HTML in them.
      '<span>^a<!--c-->b^</span>',
      '<span>~<script>x</script>~</span>',
      '<span>^<kbd>a^</span>',
      '<span>*~a<!--c-->b~*</span>',
      // lezer's Autolink takes the `<` of the comment; markdown-it reads the comment as HTML.
      '<span><ab:x<!--c--></span>',
      // lezer reads a declaration only in upper case, markdown-it in either case.
      '<span>a <!doctype x> b</span>',
      '<span>a<?x?>b</span>',
      // lezer's tag name holds `_`; markdown-it reads `<b_x>` as text.
      '<b_x>y</b>',
    ]) {
      expect(inline(`Text ${doc} more\n\n‸`), doc).toEqual([])
    }
    // The image itself still renders as an image widget; only its HTML span stays source.
    expect(inline('Text <span>![a<!-- c -->b](x.png)</span> more\n\n‸')).toEqual([
      { inline: false, block: false, text: '![a<!-- c -->b](x.png)' },
    ])
    expect(inline('Text <span>*![<script>x</script>](x.png)*</span> more\n\n‸')).toEqual([
      { inline: false, block: false, text: '![<script>x</script>](x.png)' },
    ])
    expect(inline('Text <span>![^a<!--c-->b^](x.png)</span> more\n\n‸')).toEqual([
      { inline: false, block: false, text: '![^a<!--c-->b^](x.png)' },
    ])
    // lezer reads the lowercase declaration in the label as text; markdown-it reads it as HTML.
    expect(inline('Text <span>![a<!doctype x>b](x.png)</span> more\n\n‸')).toEqual([
      { inline: false, block: false, text: '![a<!doctype x>b](x.png)' },
    ])
  })

  it('still renders a pair that holds a `<` in a code span or a backslash escape', () => {
    expect(inline('Text <span>`<b>`</span> more\n\n‸')).toEqual([
      { inline: true, block: false, text: '<span>`<b>`</span>' },
    ])
    expect(inline('Press <kbd>\\<</kbd> now\n\n‸')).toEqual([{ inline: true, block: false, text: '<kbd>\\<</kbd>' }])
    expect(inline('Text <span>![`<b>`](x.png)</span> more\n\n‸')).toEqual([
      { inline: true, block: false, text: '<span>![`<b>`](x.png)</span>' },
    ])
    expect(inline('Text <span>![a\\<b](x.png)</span> more\n\n‸')).toEqual([
      { inline: true, block: false, text: '<span>![a\\<b](x.png)</span>' },
    ])
  })

  it('keeps a pair as source inside a footnote reference, as markdown-it reads no HTML there', () => {
    expect(inline('Text [^<b>n</b>] more\n\n[^<b>n</b>]: note\n\n‸')).toEqual([])
    // With no definition, markdown-it reads the brackets as text and the tags as HTML.
    expect(inline('Text [^<b>n</b>] more\n\n‸')).toEqual([{ inline: true, block: false, text: '<b>n</b>' }])
  })

  it('keeps a pair as source when it holds a reference link or footnote reference, which need the note’s definitions', () => {
    expect(inline('Text <b>[x][r]</b> more\n\n[r]: https://q\n\n‸')).toEqual([])
    expect(inline('Text <b>[x][]</b> and <i>[y]</i>\n\n[x]: https://q\n[y]: https://q\n\n‸')).toEqual([])
    expect(inline('Text <b>[^n]</b> more\n\n[^n]: note\n\n‸')).toEqual([])
    // With no definitions, markdown-it reads the brackets as text, as the span alone does.
    expect(inline('Text <b>[x][r]</b> more\n\n‸')).toEqual([{ inline: true, block: false, text: '<b>[x][r]</b>' }])
    expect(inline('Text <b>[^n]</b> more\n\n‸')).toEqual([{ inline: true, block: false, text: '<b>[^n]</b>' }])
  })

  it('keeps a pair as source when it holds an inline footnote, which markdown-it numbers among the block’s footnotes', () => {
    expect(inline('Text ^[first] <b>^[second]</b>\n\n‸')).toEqual([])
    expect(inline('Text <b>^[note]</b>\n\n‸')).toEqual([])
    // markdown-it reads an image label as inline content, so a footnote in it counts too.
    expect(inline('Text <b>![^[note]](x.png)</b>\n\n‸').filter((w) => w.inline)).toEqual([])
  })

  it('reads an unchanged block again when an edit elsewhere changes the note’s definitions', () => {
    const spans = (state: EditorState) => {
      ensureSyntaxTree(state, state.doc.length, 5000)
      return decorationList(buildPreviewWidgets(state)).map((range) => state.sliceDoc(range.from, range.to))
    }
    const state = markdownState('Text <b>[x][r]</b> more\n\n‸')
    expect(spans(state)).toEqual(['<b>[x][r]</b>'])
    const defined = state.update({ changes: { from: state.doc.length, insert: '[r]: https://q' } }).state
    expect(spans(defined)).toEqual([])
    const removed = defined.update({ changes: { from: state.doc.length, to: defined.doc.length } }).state
    expect(spans(removed)).toEqual(['<b>[x][r]</b>'])
  })

  it('holds block readings only for the blocks of the last note read, so typing in a paragraph keeps no old versions', () => {
    let state = markdownState('intro\n\nPress <kbd>Ctrl</kbd> now\n\nH<sub>2</sub>O\n\n‸')
    const at = state.doc.toString().indexOf(' now')
    for (let typed = 0; typed < 50; typed++) {
      state = state.update({ changes: { from: at + typed, insert: 'x' } }).state
      ensureSyntaxTree(state, state.doc.length, 5000)
      buildPreviewWidgets(state)
    }
    expect(state.sliceDoc(0, state.doc.line(3).to)).toBe(`intro\n\nPress <kbd>Ctrl</kbd>${'x'.repeat(50)} now`)
    // Two blocks hold a tag pair: the kbd paragraph and the sub paragraph.
    expect(heldBlockReadings()).toBe(2)
  })

  it('keeps tags in an image label as source when the label holds a linked or emphasized image', () => {
    for (const doc of [
      '![[![a](b.png)](c) <kbd>K</kbd>](d.png)',
      '![*![a](b.png)* <kbd>K</kbd>](d.png)',
      '![**![a](b.png)** <kbd>K</kbd>](d.png)',
      '[![**![](x.png)**]**',
      '![x ![y](a.png) <kbd>K</kbd>](b.png)',
      '<span>![x ![y](a.png) <kbd>K</kbd>](b.png) q</span>',
    ]) {
      expect(() => buildPreviewWidgets(markdownState(`intro\n\n${doc} <kbd>J</kbd>\n\n‸`)), doc).not.toThrow()
      expect(
        inline(`intro\n\n${doc} <kbd>J</kbd>\n\n‸`).filter((w) => w.inline),
        doc,
      ).toEqual([{ inline: true, block: false, text: '<kbd>J</kbd>' }])
    }
  })

  it('never throws on odd nestings of images, links and emphasis', () => {
    const parts = ['![', '[', '](x.png)', '](c)', '*', '**', '~~', '<kbd>', '</kbd>', ']', ' ']
    let seed = 1
    const next = () => {
      seed = (seed * 48271) % 2147483647
      return seed
    }
    for (let i = 0; i < 400; i++) {
      let doc = ''
      for (let j = 0; j < 14; j++) doc += parts[next() % parts.length]
      expect(() => buildPreviewWidgets(markdownState(`intro\n\n${doc}\n\n‸`)), doc).not.toThrow()
    }
  })

  it('shows the source while the selection touches the span', () => {
    const doc = 'Press <kbd>Ctrl</kbd> now'
    const from = doc.indexOf('<kbd>')
    const to = doc.indexOf(' now')
    for (const pos of [from, from + 3, to]) {
      expect(inline(`${doc.slice(0, pos)}‸${doc.slice(pos)}`), `cursor at ${pos}`).toEqual([])
    }
    expect(inline('Pr«ess <kb»d>Ctrl</kbd> now')).toEqual([])
    expect(inline('Pr«ess <kbd>Ctrl</kbd> n»ow')).toEqual([])
  })

  it('renders a span while the cursor is in its paragraph but outside it', () => {
    expect(inline('Pre‸ss <kbd>Ctrl</kbd> now')).toEqual([{ inline: true, block: false, text: '<kbd>Ctrl</kbd>' }])
    expect(inline('Press <kbd>Ctrl</kbd> n‸ow')).toEqual([{ inline: true, block: false, text: '<kbd>Ctrl</kbd>' }])
    expect(inline('<kbd>A‸</kbd> and <kbd>B</kbd>')).toEqual([{ inline: true, block: false, text: '<kbd>B</kbd>' }])
  })

  it('keeps disallowed, unmatched and comment HTML as source', () => {
    for (const doc of ['<script>x</script>', '<blink>x</blink>', '<kbd>Ctrl', '<!-- c -->']) {
      expect(inline(`Text ${doc} more\n\n‸`), doc).toEqual([])
    }
  })

  it('keeps inline HTML in a blockquote or list item as source', () => {
    expect(inline('> a <kbd>K</kbd>\n\n‸')).toEqual([])
    expect(inline('- a <kbd>K</kbd>\n\n‸')).toEqual([])
  })

  it('renders the span under the cursor while the editor is unfocused', () => {
    expect(inline('Press <kbd>Ct‸rl</kbd> now', editorFocusTracking)).toEqual([
      { inline: true, block: false, text: '<kbd>Ctrl</kbd>' },
    ])
  })

  // Each run reads a paragraph no earlier run read (`r<run>`), so markdown-it's reading of it is timed too.
  it('finds inline HTML spans in linear time', () => {
    let run = 0
    const ratio = growthRatio(
      (n) => markdownState(`r${run++} ${'a <b>x</b> <i>y '.repeat(n)}\n\n‸`),
      (state) => buildPreviewWidgets(state),
      500,
    )
    expect(ratio).toBeLessThan(8)
  })

  it('pairs tags in linear time with many unmatched openers and nested inline parents', () => {
    let run = 0
    const ratio = growthRatio(
      (n) => markdownState(`r${run++} ${'<i>u <b>x</b> **<kbd>k</kbd>** <span>s '.repeat(n)}\n\n‸`),
      (state) => buildPreviewWidgets(state),
      500,
    )
    expect(ratio).toBeLessThan(8)
  })

  it('rebuilds after a selection-only change without scanning the note’s inline HTML again', () => {
    const block = 'Text <b>x</b> and <i>y <kbd>K</kbd></i> then <span>s</span> <sub>2</sub> end'
    const doc = `${Array.from({ length: 2000 }, (_, i) => `${block} ${i}`).join('\n\n')}\n\n‸`
    let first = Number.POSITIVE_INFINITY
    let moved = Number.POSITIVE_INFINITY
    for (let run = 0; run < 4; run++) {
      // markdownState parses the whole note; the next state's syntax tree holds that parse.
      const state = markdownState(doc).update({}).state
      let start = performance.now()
      buildPreviewWidgets(state)
      first = Math.min(first, performance.now() - start)
      const next = state.update({ selection: { anchor: 5 } }).state
      start = performance.now()
      buildPreviewWidgets(next)
      moved = Math.min(moved, performance.now() - start)
    }
    expect(moved / first).toBeLessThan(0.35)
  })

  describe('marker rebuild of a viewport that inline widgets split', () => {
    const unit = '<span>abcdefghijk</span> '
    const paragraph = (n: number) => {
      // markdownState parses the whole note; the next state's syntax tree holds that parse.
      const state = markdownState(`${unit.repeat(n)}\n\n‸`).update({}).state
      // The state field builds the widgets before the marker plugin runs, as in the app.
      buildPreviewWidgets(state)
      return state
    }
    /**
     * Runs `build` once per visible range of a 3000-character viewport: CodeMirror splits the visible ranges at each
     * widget of 20 or more characters, so there is one range per gap between the spans.
     */
    const eachGap = (build: (from: number, to: number) => void) => {
      for (let from = unit.length - 1; from < 3000; from += unit.length) build(from, from + 1)
    }

    it('grows linearly with the paragraph', () => {
      const ratio = growthRatio(
        paragraph,
        (state) => eachGap((from, to) => buildMarkerDecorations(state, from, to)),
        1000,
      )
      expect(ratio).toBeLessThan(8)
    })

    it('costs about what the syntax tree walk of its ranges costs, as it finds the revealed spans once', () => {
      const state = paragraph(2000)
      const best = (run: () => void) => {
        let min = Number.POSITIVE_INFINITY
        for (let i = 0; i < 4; i++) {
          const start = performance.now()
          run()
          min = Math.min(min, performance.now() - start)
        }
        return min
      }
      const walk = best(() => eachGap((from, to) => syntaxTree(state).iterate({ from, to, enter: () => undefined })))
      const markers = best(() => eachGap((from, to) => buildMarkerDecorations(state, from, to)))
      expect(markers / walk).toBeLessThan(3)
    })
  })
})

describe('revealed inline HTML spans', () => {
  it('hides no marker and builds no widget inside a span the cursor touches', () => {
    expect(hidden('‸<kbd>**Ctrl**</kbd> now')).toEqual([])
    expect(hidden('<kbd>**Ctrl**</kbd>‸ now')).toEqual([])
    // Only the span the cursor touches is revealed: markers outside it, in the other span too, stay hidden.
    expect(hidden('<kbd>**A‸**</kbd> *x* <kbd>**B**</kbd>')).toEqual(['*', '*', '**', '**'])
    expect(widgets('‸<span>$x$ ![a](b.png)</span> now')).toEqual([])
  })

  it('reveals a span inside bold text that the cursor touches', () => {
    expect(hidden('**‸<kbd>*Ctrl*</kbd>** now')).toEqual([])
    expect(widgets('**‸<span>$x$</span>** now')).toEqual([])
  })
})
