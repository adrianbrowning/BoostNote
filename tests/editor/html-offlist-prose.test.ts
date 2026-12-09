// @vitest-environment happy-dom
import { forceParsing } from '@codemirror/language'
import { afterEach, describe, expect, it } from 'vitest'

import type { LivePreviewEditor } from '../../src/editor/index.ts'
import { buildPreviewWidgets, previewWidgets } from '../../src/editor/live-preview/blocks.ts'
import { decorationList, growthRatio, markdownState, mountEditor, widgets } from './helpers.ts'

const details = (summary: string, body: string) => `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`
const SIMPLE = details('a', 'A prose line with <x-tag /> in it.')

describe('off-list inline tags in the prose of an HTML block widget', () => {
  let editor: LivePreviewEditor | undefined
  afterEach(() => {
    editor?.destroy()
    editor = undefined
  })

  it('renders a details whose prose holds <x-tag /> as a widget', () => {
    const found = widgets(`Intro\n\n${SIMPLE}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: SIMPLE })
  })

  const expectWidgetOver = (section: string) => {
    const found = widgets(`${section}\n\nafter‸`)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ block: true, text: section })
  }

  it.each([
    ['a paragraph', 'Text <x-tag>placeholder</x-tag> more.'],
    ['a list item', '- item <x-tag /> here'],
    ['a table cell', '| h |\n| - |\n| <x-tag /> |'],
    ['a closing tag alone', 'Text </x-tag> more.'],
    ['a paragraph that starts with an off-list tag and has text after it', '<x-tag /> renders the form.'],
    ['a later paragraph line that starts with an off-list tag and has text after it', 'Text\n<x-tag /> more'],
    ['an upper-case tag with a quoted attribute holding >', 'Text <AuthCard title="a > b" /> more.'],
    ['emphasis', '**bold <x-tag /> text**'],
    ['link text', '[link <x-tag />](https://e.com)'],
  ])('renders a details whose %s holds an off-list tag', (_name, body) => {
    expectWidgetOver(details('a', body))
  })

  it.each([
    ['a div', '<div>\n\nText <x-tag /> more.\n\n</div>'],
    ['a section', '<section>\n\nText <x-tag /> more.\n\n</section>'],
    ['a table', '<table>\n<tr>\n<td>\n\nText <x-tag /> more.\n\n</td>\n</tr>\n</table>'],
  ])('renders %s whose prose holds an off-list tag', (_name, section) => {
    expectWidgetOver(section)
  })

  it('keeps a div that holds an off-list tag in its HTML block lines as source', () => {
    expect(widgets('<div>\n<x-tag />\n</div>\n\nafter‸')).toEqual([])
  })

  it('writes an upper-case off-list tag with attributes as a text node', () => {
    const mounted = mountEditor(`${details('a', 'Text <AuthCard title="a > b" /> more.')}\n\nafter`)
    editor = mounted.editor
    const block = mounted.parent.querySelector('.cm-lp-html-block')
    expect(block?.querySelector('authcard')).toBeNull()
    const walker = document.createTreeWalker(block as Node, NodeFilter.SHOW_TEXT)
    const texts: string[] = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node.textContent ?? '')
    expect(texts.join('')).toContain('<AuthCard title="a > b" />')
  })
  it.each([
    ['a paragraph continuation line', 'Text\n<x-tag />\nmore'],
    ['a closing tag on a continuation line', 'Text\n</x-tag>'],
    ['a list item continuation line', '- item\n  <x-tag />'],
    ['a quote continuation line', '> a\n> <x-tag />'],
    ['a lazy quote continuation line', '> a\n<x-tag />'],
    ['an indented continuation line', 'Text\n    <x-tag />'],
    ['a block-name tag indented four columns after a paragraph line', 'Text\n    <search />'],
    ['a block-name tag indented four columns past a list item content', '- item\n      <search />'],
    ['a block-name tag after a tab after a paragraph line', 'Text\n\t<search />'],
    ['a block-name tag seven spaces under an ordered item', '1. item\n       <search />'],
  ])('renders a details whose %s holds an off-list tag alone', (_name, body) => {
    expectWidgetOver(details('a', body))
  })

  it.each([
    ['a block-name tag after a tab after a list item', '- item\n\t<search />'],
    ['a block-name tag after a tab after an ordered item', '1. item\n\t<search />'],
    ['a block-name tag six spaces under an ordered item', '1. item\n      <search />'],
    ['a tag alone after an ordered marker other than 1 in a list item', '- a\n2. <x-tag />'],
    ['a tag alone after an ordered marker other than 1 in a quote', '> a\n2. <x-tag />'],
  ])('keeps %s as source', (_name, body) => {
    expect(widgets(`${details('a', body)}\n\nafter‸`)).toEqual([])
  })

  it('keeps a block-name tag indented under four columns past a list item content as source', () => {
    expect(widgets(`${details('a', '- item\n     <search />')}\n\nafter‸`)).toEqual([])
  })

  it('keeps a block-name tag indented under four columns after a paragraph line as source', () => {
    expect(widgets(`${details('a', 'Text\n   <search />')}\n\nafter‸`)).toEqual([])
  })

  it('shows the tag as a text node and creates no element of that name', () => {
    const mounted = mountEditor(`${SIMPLE}\n\nafter`)
    editor = mounted.editor
    const block = mounted.parent.querySelector('.cm-lp-html-block')
    expect(block?.textContent).toContain('A prose line with <x-tag /> in it.')
    expect(block?.querySelector('x-tag')).toBeNull()
    const walker = document.createTreeWalker(block as Node, NodeFilter.SHOW_TEXT)
    const texts: string[] = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node.textContent ?? '')
    expect(texts.join('')).toContain('<x-tag />')
  })

  it('renders an outer details and the inner one that hold an off-list tag', () => {
    const inner = details('inner', 'Inner <x-tag /> prose.')
    const outer = `<details>\n<summary>outer</summary>\n\n${inner}\n\n</details>`
    const mounted = mountEditor(`${outer}\n\nafter`)
    editor = mounted.editor
    expect(mounted.parent.querySelectorAll('.cm-lp-html-block')).toHaveLength(1)
    expect(mounted.parent.querySelectorAll('.cm-lp-html-block details')).toHaveLength(2)
    expect(mounted.parent.querySelector('.cm-lp-html-block')?.textContent).toContain('Inner <x-tag /> prose.')
  })

  it('leaves no details as source in a note of about 90000 characters', () => {
    const blocks = Array.from({ length: 600 }, (_, i) =>
      details(
        `s${i}`,
        i === 100 || i === 400
          ? `Prose with <x-tag /> number ${i} and filler text here.`
          : `Plain ${i} ${'x'.repeat(100)}`,
      ),
    )
    const doc = blocks.join('\n\n')
    expect(doc.length).toBeGreaterThan(80_000)
    const mounted = mountEditor(doc)
    editor = mounted.editor
    forceParsing(mounted.editor.view, mounted.editor.view.state.doc.length, 1e9)
    const state = mounted.editor.view.state
    const sources = decorationList(state.field(previewWidgets)).map((range) => state.sliceDoc(range.from, range.to))
    expect(sources).toEqual(blocks)
  }, 25_000)

  it.each([
    ['an off-list tag that starts an HTML block', '<details>\n\n<x-tag />\n\n</details>'],
    ['a comment', details('a', 'Text <!-- note --> more')],
    ['a stray allow-listed tag', details('a', 'Text </b> and <x-tag /> more')],
    ['a misnested allow-listed tag', details('a', '<b>one <i>two</b> three</i> <x-tag />')],
    ['an unmatched allow-listed tag', details('a', 'Text <b>bold and <x-tag /> more')],
    ['an underscore name whose attribute value holds a tag', details('a', 'Text <foo_bar title="<b>"> more')],
    ['an open attribute value', details('a', '<a title="x <x-tag />\n\nmore">y</a>')],
    ['an off-list tag alone in a list item', details('a', '- <x-tag />')],
    ['an off-list tag alone in an ordered list item', details('a', '1. <x-tag />')],
    ['an off-list tag alone in a quote line', details('a', '> <x-tag />')],
    ['an off-list block-name tag that starts a list item with text after it', details('a', '- <search>hi</search>')],
    ['an off-list block-name tag that starts a quote line with text after it', details('a', '> <search>hi</search>')],
  ])('keeps %s as source', (_name, block) => {
    expect(widgets(`${block}\n\nafter‸`)).toEqual([])
  })

  it('leaves a tag in a code span or fenced code as code text', () => {
    const doc = details('a', 'Use `<x-tag />` here.\n\n```\n<x-tag />\n```')
    const mounted = mountEditor(`${doc}\n\nafter`)
    editor = mounted.editor
    const block = mounted.parent.querySelector('.cm-lp-html-block')
    expect(block?.querySelector('code')?.textContent).toBe('<x-tag />')
    expect(block?.querySelector('pre code')?.textContent).toBe('<x-tag />\n')
  })

  it('builds widgets for a section with many off-list tags in linear time', () => {
    const counts: Record<number, number> = {}
    const ratio = growthRatio(
      (size) => ({
        state: markdownState(`${details('a', 'Prose <x-tag /> and <y-tag>z</y-tag>. '.repeat(size))}\n\nafter‸`).update(
          {},
        ).state,
        size,
      }),
      ({ size, state }) => {
        counts[size] = decorationList(buildPreviewWidgets(state)).length
      },
      1000,
    )
    expect(counts).toEqual({ 1000: 1, 4000: 1 })
    expect(ratio).toBeLessThan(8)
  }, 20_000)

  it.each([
    ['a long whitespace run before one tag', (size: number) => `text\n${' '.repeat(size * 4)}> <x-tag />`],
    [
      'a long whitespace run before a text mark and a tag',
      (size: number) => `text\n${' '.repeat(size * 4)}x <x-tag />`,
    ],
    [
      'many tags after a quote mark on a continuation line',
      (size: number) => `text\n${' '.repeat(size * 4)}> ${'<x-tag /> '.repeat(size)}`,
    ],
  ])(
    'builds widgets for %s on a paragraph continuation line in linear time',
    (_name, body) => {
      const ratio = growthRatio(
        (size) => markdownState(`${details('a', body(size))}\n\nafter‸`).update({}).state,
        (state) => {
          decorationList(buildPreviewWidgets(state))
        },
        500,
      )
      expect(ratio).toBeLessThan(8)
    },
    25_000,
  )

  it.each([['a nested quote', (size: number) => '> '.repeat(size)]])(
    'builds widgets for many lazy continuation lines of %s with off-list tags in linear time',
    (_name, marker) => {
      const counts: Record<number, number> = {}
      const ratio = growthRatio(
        (size) => ({
          state: markdownState(
            `${details('a', `${marker(size)}text\n${'<x-tag /> more\n'.repeat(size)}`)}\n\nafter‸`,
          ).update({}).state,
          size,
        }),
        ({ size, state }) => {
          counts[size] = decorationList(buildPreviewWidgets(state)).length
        },
        500,
      )
      expect(Object.values(counts)).toEqual([1, 1])
      expect(ratio).toBeLessThan(8)
    },
    25_000,
  )
})

describe('off-list tag alone after a list marker then a quote mark', () => {
  it.each(['- > <x-tag />', '> - <x-tag />', '- - <x-tag />'])('keeps %s as source', (body) => {
    expect(widgets(`${details('a', body)}\n\nafter‸`)).toEqual([])
  })
})
