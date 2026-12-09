// @vitest-environment happy-dom
import { ensureSyntaxTree } from '@codemirror/language'
import type { EditorState, Extension } from '@codemirror/state'
import { describe, expect, it } from 'vitest'

import { buildPreviewWidgets } from '../../src/editor/live-preview/blocks.ts'
import { freshBlockReadings, heldBlockReadings, walkedBlocks } from '../../src/editor/live-preview/inline-html.ts'
import { buildMarkerDecorations } from '../../src/editor/live-preview/markers.ts'
import { editorFocusTracking } from '../../src/editor/live-preview/selection.ts'
import { InlineHtmlWidget } from '../../src/editor/live-preview/widgets.ts'
import { decorationList, growthRatio, hidden, lowestRatio, markdownState, widgets } from './helpers.ts'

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

  it('leaves out a last line break that ends its source line, as the source line break already ends the line', () => {
    const rendered = (doc: string) =>
      decorationList(buildPreviewWidgets(markdownState(`${doc}\n\n‸`))).map((range) => {
        const widget = range.value.spec.widget as InlineHtmlWidget
        return { text: doc.slice(range.from, range.to), lineBreaks: widget.lineBreaks, trailing: widget.trailingBreak }
      })
    expect(rendered('line one<br>\nline two')).toEqual([{ text: '<br>', lineBreaks: 0, trailing: true }])
    expect(rendered('last line<br>')).toEqual([{ text: '<br>', lineBreaks: 0, trailing: true }])
    expect(rendered('x <b>a<br></b>\nnext')).toEqual([{ text: '<b>a<br></b>', lineBreaks: 0, trailing: true }])
    expect(rendered('x <b>*a<br>*</b>\nnext')).toEqual([{ text: '<b>*a<br>*</b>', lineBreaks: 0, trailing: true }])
    expect(rendered('x <b>a<br>b<br></b>\nnext')).toEqual([
      { text: '<b>a<br>b<br></b>', lineBreaks: 1, trailing: true },
    ])
    expect(rendered('a<br>b')).toEqual([{ text: '<br>', lineBreaks: 1, trailing: false }])
    expect(rendered('x <b>a<br>b</b>\nnext')).toEqual([{ text: '<b>a<br>b</b>', lineBreaks: 1, trailing: false }])
    expect(rendered('x <b>a<br></b> y')).toEqual([{ text: '<b>a<br></b>', lineBreaks: 1, trailing: false }])
    for (const doc of [
      'line one<br> \nline two',
      'line one<br>\t\nline two',
      '*a<br>*\nb',
      '**a<br>**\nb',
      '[a<br>](x)\nb',
    ]) {
      expect(rendered(doc), doc).toEqual([{ text: '<br>', lineBreaks: 0, trailing: true }])
    }
    expect(rendered('<b>a<br>\n</b>\nb')).toEqual([{ text: '<b>a<br>\n</b>', lineBreaks: 0, trailing: true }])
    // Two spaces make a hard break, which the export shows as a second line break too.
    expect(rendered('line one<br>  \nline two')).toEqual([{ text: '<br>', lineBreaks: 1, trailing: false }])
    // A stray closing tag and an entity after the break stay source text on its line.
    expect(rendered('a<br></kbd>\nb')).toEqual([{ text: '<br>', lineBreaks: 1, trailing: false }])
    expect(rendered('a<br>&nbsp;\nb')).toEqual([{ text: '<br>', lineBreaks: 1, trailing: false }])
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

  it('renders a pair holding inline math, an autolink or a link destination or title with a `<`', () => {
    for (const span of [
      '<mark>$x < y$</mark>',
      '<span>$a<b$</span>',
      '<span><https://x></span>',
      '<b>[a](<x y>)</b>',
      '<b>[a](x "1 < 2")</b>',
    ]) {
      expect(
        inline(`Text ${span} more\n\n‸`).filter((w) => w.inline),
        span,
      ).toEqual([{ inline: true, block: false, text: span }])
    }
    expect(inline('Text <span><ab:x<!--c--></span> more\n\n‸')).toEqual([])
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
    // Two blocks hold a `<`, the kbd paragraph and the sub paragraph: the last pass keeps the spans of both and the
    // reading of the kbd paragraph alone, the one block it walked.
    expect(heldBlockReadings()).toBe(3)
  })

  it('reads only the edited block again after an edit to a note of more than 4000 blocks with a tag pair', () => {
    // markdownState parses the whole note; an empty transaction moves that parse into the state's field.
    const parsed = (state: EditorState) => {
      ensureSyntaxTree(state, state.doc.length, 5000)
      return state.update({}).state
    }
    const blocks = Array.from({ length: 4100 }, (_, i) => `Press <kbd>K${i}</kbd> now`)
    const state = parsed(markdownState(`${blocks.join('\n\n')}\n\n‸`))
    buildPreviewWidgets(state)

    const edited = parsed(state.update({ changes: { from: 1, insert: 'x' } }).state)
    const spans = decorationList(buildPreviewWidgets(edited))

    expect(spans).toHaveLength(4100)
    expect(freshBlockReadings()).toBe(1)
  })

  it('walks only the edited block again after an edit to a note of many blocks with tag pairs', () => {
    const parsed = (state: EditorState) => {
      ensureSyntaxTree(state, state.doc.length, 5000)
      return state.update({}).state
    }
    const blocks = Array.from({ length: 300 }, (_, i) => `Press <kbd>K${i}</kbd> and <b>b</b> now`)
    const state = parsed(markdownState(`${blocks.join('\n\n')}\n\n‸`))
    buildPreviewWidgets(state)

    const edited = parsed(state.update({ changes: { from: 1, insert: 'x' } }).state)
    const spans = decorationList(buildPreviewWidgets(edited)).map((range) => edited.sliceDoc(range.from, range.to))

    expect(walkedBlocks()).toBe(1)
    expect(spans).toEqual(blocks.flatMap((_, i) => [`<kbd>K${i}</kbd>`, '<b>b</b>']))
  })

  it('takes a walked block’s reading from the pass before when only its heading marks changed', () => {
    const parsed = (state: EditorState) => {
      ensureSyntaxTree(state, state.doc.length, 5000)
      return state.update({}).state
    }
    const state = parsed(markdownState('# A <kbd>K</kbd>\n\nPress <b>b</b> now\n\n‸'))
    buildPreviewWidgets(state)
    const edited = parsed(state.update({ changes: { from: 0, insert: '#' } }).state)
    const spans = decorationList(buildPreviewWidgets(edited)).map((range) => edited.sliceDoc(range.from, range.to))
    expect(walkedBlocks()).toBe(1)
    expect(freshBlockReadings()).toBe(0)
    expect(spans).toEqual(['<kbd>K</kbd>', '<b>b</b>'])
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
  }, 20_000)

  it('pairs tags in linear time with many unmatched openers and nested inline parents', () => {
    let run = 0
    const ratio = growthRatio(
      (n) => markdownState(`r${run++} ${'<i>u <b>x</b> **<kbd>k</kbd>** <span>s '.repeat(n)}\n\n‸`),
      (state) => buildPreviewWidgets(state),
      500,
    )
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it('keeps each inline HTML widget it built on a selection-only change, and leaves out the one the cursor enters', () => {
    const state = markdownState('Press <kbd>K</kbd> and <b>b</b> now\n\nnext‸').update({}).state
    const spanWidgets = (current: EditorState) =>
      decorationList(buildPreviewWidgets(current)).map((range) => ({
        text: current.sliceDoc(range.from, range.to),
        widget: range.value.spec.widget as unknown,
      }))
    const [kbd, bold] = spanWidgets(state)
    expect([kbd?.text, bold?.text]).toEqual(['<kbd>K</kbd>', '<b>b</b>'])
    const moved = state.update({ selection: { anchor: 'Press <kbd>K</kbd> and <b'.length } }).state
    expect(spanWidgets(moved)).toEqual([kbd])
    expect(spanWidgets(moved)[0]?.widget).toBe(kbd?.widget)
  })

  it('rebuilds after a selection-only change at about the cost of as many math widgets, as it scans no block again', () => {
    const block = 'Text <b>x</b> and <i>y <kbd>K</kbd></i> then <span>s</span> <sub>2</sub> end'
    const note = (text: string) => `${Array.from({ length: 2000 }, (_, i) => `${text} ${i}`).join('\n\n')}\n\n‸`
    /** The best time of a rebuild of `doc` after a selection-only change, which follows a first build. */
    const moved = (doc: string) => {
      let best = Number.POSITIVE_INFINITY
      for (let run = 0; run < 4; run++) {
        // markdownState parses the whole note; the next state's syntax tree holds that parse.
        const state = markdownState(doc).update({}).state
        buildPreviewWidgets(state)
        const next = state.update({ selection: { anchor: 5 } }).state
        const start = performance.now()
        buildPreviewWidgets(next)
        best = Math.min(best, performance.now() - start)
      }
      return best
    }
    // A note of as many blocks and widgets with no inline HTML: each span is an inline math widget instead.
    const ratio = lowestRatio(() => moved(note(block)) / moved(note('Text $x$ and $y K$ then $s$ $2$ end')), 3)
    // About 1.3; scanning every block's inline HTML again gives about 7.
    expect(ratio).toBeLessThan(3)
  }, 20_000)

  it('rebuilds the markers of a viewport that inline widgets split at about the cost of one with no inline HTML', () => {
    const unit = '<span>abcdefghijk</span> '
    /** A note of one paragraph of 2000 `piece`s, whose widgets are built before the markers, as in the app. */
    const paragraph = (piece: string) => {
      // markdownState parses the whole note; the next state's syntax tree holds that parse.
      const state = markdownState(`${piece.repeat(2000)}\n\n‸`).update({}).state
      buildPreviewWidgets(state)
      return state
    }
    /**
     * The best time of the markers of a 3000-character viewport, built once per visible range: CodeMirror splits the
     * visible ranges at each widget of 20 or more characters, so there is one range per gap between the spans.
     */
    const viewport = (state: EditorState) => {
      let best = Number.POSITIVE_INFINITY
      for (let run = 0; run < 4; run++) {
        const start = performance.now()
        for (let from = unit.length - 1; from < 3000; from += unit.length) buildMarkerDecorations(state, from, from + 1)
        best = Math.min(best, performance.now() - start)
      }
      return best
    }
    // The same tree, as each tag is still an `HTMLTag` of the same length, and no span to find: `blnk` is off the
    // allow-list.
    const ratio = lowestRatio(() => viewport(paragraph(unit)) / viewport(paragraph(unit.replaceAll('span', 'blnk'))), 3)
    // About 1.2; finding the revealed spans again for each range gives about 8.
    expect(ratio).toBeLessThan(3)
  }, 20_000)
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
