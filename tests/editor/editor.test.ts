// @vitest-environment happy-dom
import { CompletionContext } from '@codemirror/autocomplete'
import { undo } from '@codemirror/commands'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string, source: string) => {
    if (source.includes('broken')) throw new Error('Parse error on line 1')
    return { svg: `<svg id="${id}" data-source="${source}"></svg>` }
  }),
}))
vi.mock('mermaid/dist/mermaid.esm.min.mjs', () => ({ default: mermaidMock }))

import type { LivePreviewEditor } from '../../src/editor/index.ts'
import { continueMarkup } from '../../src/editor/language.ts'
import { linkAt } from '../../src/editor/links.ts'
import { setEditorFocused } from '../../src/editor/live-preview/selection.ts'
import { renderMermaid } from '../../src/editor/render/mermaid.ts'
import { slashCompletionSource } from '../../src/editor/slash.ts'
import { docWithSelection, markdownState, mountEditor, runCommand } from './helpers.ts'

let editor: LivePreviewEditor | undefined

/** `mountEditor`, keeping the editor in `editor` so that it is destroyed after the test. */
function mount(...args: Parameters<typeof mountEditor>) {
  const mounted = mountEditor(...args)
  editor = mounted.editor
  return mounted
}

/** Dispatches a paste of `text` (and optional HTML); jsdom has no default paste, so the fallback inserts it. */
function pasteText(editor: LivePreviewEditor, text: string, html?: string) {
  const data = new DataTransfer()
  data.setData('text/plain', text)
  if (html) data.setData('text/html', html)
  const event = new ClipboardEvent('paste', { clipboardData: data, cancelable: true })
  editor.view.contentDOM.dispatchEvent(event)
  if (!event.defaultPrevented) editor.view.dispatch(editor.view.state.replaceSelection(text))
}

/** Fakes the `/image` command's file picker: `run` opens it at the end of the document, `pick` answers it. */
function imagePicker() {
  const pickers: HTMLInputElement[] = []
  vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
    pickers.push(this)
  })
  return {
    /** Runs `/image` at the end of the document, opening the (fake) file picker. */
    run(editor: LivePreviewEditor) {
      const { state } = editor.view
      editor.view.dispatch({ selection: { anchor: state.doc.length } })
      const result = slashCompletionSource(new CompletionContext(editor.view.state, state.doc.length, false))
      const option = result?.options.find((candidate) => candidate.label === '/image')
      if (typeof option?.apply !== 'function') throw new Error('no /image command')
      option.apply(editor.view, option, result?.from ?? 0, state.doc.length)
    },
    /**
     * The user picks `name` in the last opened picker; resolves once the command's reaction to it (a chain of
     * promise continuations, no timers) has run.
     */
    async pick(name: string) {
      const input = pickers.at(-1)
      if (!input) throw new Error('no picker opened')
      Object.defineProperty(input, 'files', { value: [new File(['png'], name, { type: 'image/png' })] })
      input.dispatchEvent(new Event('change'))
      // A macrotask runs only after every queued microtask, so the command has checked and saved (or not) by then.
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, 0)
      await promise
    },
  }
}

afterEach(() => {
  editor?.destroy()
  editor = undefined
  document.body.replaceChildren()
  mermaidMock.render.mockClear()
  mermaidMock.initialize.mockClear()
  vi.restoreAllMocks()
})

describe('createLivePreviewEditor', () => {
  it.each([
    ['/date', 'At 2026-11-05'],
    ['/time', 'At 14:45'],
    ['/datetime', 'At 2026-11-05 14:45'],
  ])('picking %s inserts the time at run time, and one undo restores the /query', (label, expected) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 4, 14, 32))
    try {
      const { editor } = mount(`At ${label}`)
      const { state } = editor.view
      editor.view.dispatch({ selection: { anchor: state.doc.length } })
      const result = slashCompletionSource(new CompletionContext(editor.view.state, state.doc.length, false))
      const option = result?.options.find((candidate) => candidate.label === label)
      if (typeof option?.apply !== 'function') throw new Error(`no ${label} command`)
      // The menu stayed open: the command runs on a later day and minute than when the options were built.
      vi.setSystemTime(new Date(2026, 10, 5, 14, 45))
      option.apply(editor.view, option, result?.from ?? 0, state.doc.length)
      expect(editor.view.state.doc.toString()).toBe(expected)
      expect(editor.view.state.selection.main.head).toBe(expected.length)
      undo(editor.view)
      expect(editor.view.state.doc.toString()).toBe(`At ${label}`)
    } finally {
      vi.useRealTimers()
    }
  })

  it('picking /table opens the size grid; a table picked after the document changed lands where the /query maps to', async () => {
    const { editor } = mount('Intro\n\n/table')
    const { state } = editor.view
    const result = slashCompletionSource(new CompletionContext(state, state.doc.length, false))
    const option = result?.options.find((candidate) => candidate.label === '/table')
    if (typeof option?.apply !== 'function') throw new Error('no /table command')
    option.apply(editor.view, option, result?.from ?? 0, state.doc.length)
    const grid = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Table size"]')
    expect(grid).not.toBeNull()
    expect(editor.view.state.doc.toString()).toBe('Intro\n\n')
    // A live reload adds a title above while the grid is open.
    editor.setDoc('# Title\n\nIntro\n\n', { preserveSelection: true })
    grid?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    // The command exposes no promise; a macrotask runs only after every queued microtask, so the insert has run by then.
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 0)
    await promise
    expect(docWithSelection(editor.view.state)).toBe(
      '# Title\n\nIntro\n\n| ‸Column 1 | Column 2 |\n| --- | --- |\n|  |  |',
    )
    expect(document.querySelector('[aria-label="Table size"]')).toBeNull()
  })

  it('reports user edits through onChange but not setDoc', () => {
    const { editor, onChange } = mount('# Hello')
    editor.view.dispatch({ changes: { from: 7, insert: ' world' } })
    expect(onChange).toHaveBeenCalledWith('# Hello world')
    onChange.mockClear()
    editor.setDoc('# Replaced', { preserveSelection: true })
    editor.setDoc('# Fresh')
    expect(onChange).not.toHaveBeenCalled()
    expect(editor.view.state.doc.toString()).toBe('# Fresh')
  })

  it('takes no changes while read-only: pastes (HTML, URL, image), drops, a late image save and dispatched edits', async () => {
    const saved = Promise.withResolvers<string>()
    const saveAsset = vi.fn(() => saved.promise)
    const { editor, onChange } = mount('see ', { saveAsset })
    editor.view.dispatch({ selection: { anchor: 4 } })
    const image = () => {
      const data = new DataTransfer()
      data.items.add(new File(['png'], 'shot.png', { type: 'image/png' }))
      return data
    }
    // An image save that started before the editor went read-only finishes while it is.
    editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: image(), cancelable: true }))
    expect(saveAsset).toHaveBeenCalledOnce()
    editor.setReadOnly(true)

    const html = new DataTransfer()
    html.setData('text/html', '<p>Hello <strong>world</strong></p>')
    html.setData('text/plain', 'Hello world')
    editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: html, cancelable: true }))
    pasteText(editor, 'https://example.com/cat.png')
    editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: image(), cancelable: true }))
    editor.view.contentDOM.dispatchEvent(new DragEvent('drop', { dataTransfer: image(), cancelable: true }))
    // No image save starts while read-only (it would go to whichever vault the page names by then).
    expect(saveAsset).toHaveBeenCalledOnce()
    // The early save finishes while read-only: its insert waits for the editor to be editable again.
    saved.resolve('./note.assets/shot.png')
    await saved.promise
    editor.view.dispatch({ changes: { from: 4, insert: 'typed' } })
    expect(editor.view.state.doc.toString()).toBe('see ')
    expect(onChange).not.toHaveBeenCalled()

    // The app's own updates still show while read-only, and a full reset (another note) stays read-only and
    // drops the waiting insert.
    editor.setDoc('see', { preserveSelection: true })
    expect(editor.view.state.doc.toString()).toBe('see')
    editor.setDoc('see you')
    editor.view.dispatch({ changes: { from: 7, insert: '?' } })
    expect(editor.view.state.doc.toString()).toBe('see you')
    editor.setReadOnly(false)
    editor.view.dispatch({ changes: { from: 7, insert: '!' } })
    // Editable again, the waiting insert wakes in a later microtask. It must insert nothing, so there is no
    // signal to await: one zero-delay macrotask lets it run before the document is checked.
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 0)
    await promise
    expect(editor.view.state.doc.toString()).toBe('see you!')
    expect(onChange).toHaveBeenLastCalledWith('see you!')
  })

  it('inserts an image whose save finished while the editor was read-only once it is editable again', async () => {
    const saved = Promise.withResolvers<string>()
    const { editor } = mount('see ', { saveAsset: vi.fn(() => saved.promise) })
    editor.view.dispatch({ selection: { anchor: 4 } })
    const data = new DataTransfer()
    data.items.add(new File(['png'], 'shot.png', { type: 'image/png' }))
    editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }))
    // A transition holds the note (another note is deleted, say) while the save is out; the note stays.
    editor.setReadOnly(true)
    saved.resolve('./note.assets/shot.png')
    await saved.promise
    expect(editor.view.state.doc.toString()).toBe('see ')
    editor.setReadOnly(false)
    await vi.waitFor(() => expect(editor.view.state.doc.toString()).toBe('see ![shot](./note.assets/shot.png)'))
  })

  it('inserts nothing from an image picked after the note was replaced, and saves one picked while locked once unlocked', async () => {
    const saveAsset = vi.fn(async (file: File) => `./note.assets/${file.name}`)
    const { editor } = mount('/image', { saveAsset })
    const picker = imagePicker()

    picker.run(editor)
    editor.setDoc('Another note')
    await picker.pick('late.png')
    expect(saveAsset).not.toHaveBeenCalled()
    editor.setDoc('/image')
    picker.run(editor)
    editor.setReadOnly(true)
    await picker.pick('locked.png')
    // Picked while a transition holds the note: nothing is saved until the editor takes edits again.
    expect(saveAsset).not.toHaveBeenCalled()
    editor.setReadOnly(false)
    await vi.waitFor(() => expect(editor.view.state.doc.toString()).toBe('![locked](./note.assets/locked.png)'))
    expect(saveAsset.mock.calls.map(([file]) => file.name)).toEqual(['locked.png'])
  })

  it('inserts a picked /image where its position moved to through text typed while the picker is open', async () => {
    const { editor } = mount('ab\n/image')
    const picker = imagePicker()
    picker.run(editor)
    editor.view.dispatch({ changes: { from: 0, insert: 'XYZ\n\n' } })
    await picker.pick('kept.png')
    await vi.waitFor(() => expect(editor.view.state.doc.toString()).toContain('kept.png'))
    expect(editor.view.state.doc.toString()).toMatch(/^XYZ\n\nab\n+!\[kept\]\(\.\/note\.assets\/kept\.png\)\n*$/)
  })

  it('setDoc with preserveSelection keeps the cursor on unchanged text', () => {
    const { editor } = mount('alpha\nbeta\ngamma')
    editor.view.dispatch({ selection: { anchor: 13 } }) // inside "gamma"
    editor.setDoc('alpha\nBETA!\ngamma', { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe(14)
    editor.setDoc('other')
    expect(editor.view.state.selection.main.head).toBe(0)
  })

  it('setDoc with preserveSelection changes only what differs: the cursor and undo between two changed links stay', () => {
    const { editor } = mount('[a](./a.md) middle [b](./b.md)\n')
    const at = '[a](./a.md) mid'.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    editor.setDoc('[a](../a.md) midXdle [b](../b.md)\n', { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe('[a](../a.md) midX'.length)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe('[a](../a.md) middle [b](../b.md)\n')
  })

  it('setDoc with preserveSelection keeps the cursor and undo between two changed links of a long note', () => {
    const filler = 'Some text that stays as it is.\n'.repeat(200)
    const note = (dir: string, middle: string) => `[a](${dir}a.md)\n${filler}${middle}\n${filler}[b](${dir}b.md)\n`
    const { editor } = mount(note('./', 'middle'))
    const at = `[a](./a.md)\n${filler}mid`.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    editor.setDoc(note('../', 'midXdle'), { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe(at + 2)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe(note('../', 'middle'))
  })

  it('setDoc with preserveSelection keeps the cursor and undo between two changed links far apart on one line', () => {
    const filler = 'Some text that stays as it is. '.repeat(40)
    const note = (dir: string, middle: string) => `[a](${dir}a.md) ${filler}${middle} ${filler}[b](${dir}b.md)\n`
    const { editor } = mount(note('./', 'middle'))
    const at = `[a](./a.md) ${filler}mid`.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    editor.setDoc(note('../', 'midXdle'), { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe(at + 2)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe(note('../', 'middle'))
  })

  it('setDoc with preserveSelection keeps the cursor and undo between links of a line with more than a thousand rebased characters', () => {
    // 400 links moved three folders deeper: 2400 characters inserted on one line, more than one diff pass takes.
    const links = (dir: string, from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `[n${from + i}](${dir}n${from + i}.md)`).join(' · ')
    const note = (dir: string, middle: string) => `${links(dir, 0, 200)} ${middle} ${links(dir, 200, 400)}\n`
    const { editor } = mount(note('./', 'middle'))
    const at = `${links('./', 0, 200)} mid`.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    editor.setDoc(note('../../../', 'midXdle'), { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe(`${links('../../../', 0, 200)} midX`.length)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe(note('../../../', 'middle'))
  })

  it('setDoc with preserveSelection of an outside edit that shifts lines keeps undo to the typed text', () => {
    const { editor } = mount('one\ntwo\nthree\nfour\nfive\n')
    const at = 'one\ntwo\nth'.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    // Another editor inserted a line at the top and deleted "five": as many lines, each shifted down one.
    editor.setDoc('zero\none\ntwo\nthXree\nfour\n', { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe('zero\none\ntwo\nthX'.length)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe('zero\none\ntwo\nthree\nfour\n')
  })

  it('setDoc with preserveSelection keeps undo to the typed text when the outside edit shifts lines by more than one line diff pass takes', () => {
    const lines = (prefix: string, from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `${prefix} ${from + i}\n`).join('')
    const typed = (prefix: string, line: string) =>
      `${prefix}${lines('line', 0, 500)}${line}\n${lines('line', 501, 900)}`
    const { editor } = mount(`${typed('', 'line 500')}${lines('line', 900, 2000)}`)
    const at = `${lines('line', 0, 500)}line`.length
    editor.view.dispatch({ changes: { from: at, insert: 'X' }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    // Another editor added 1100 lines at the top and removed the last 1100: 2200 line edits shifting every line.
    editor.setDoc(typed(lines('new', 0, 1100), 'lineX 500'), { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe(`${lines('new', 0, 1100)}${lines('line', 0, 500)}lineX`.length)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe(typed(lines('new', 0, 1100), 'line 500'))
  })

  it('setDoc with preserveSelection takes a CRLF note’s text with the editor’s line breaks, adding no blank lines', () => {
    const { editor, onChange } = mount('a\r\n[b](./b.md)\r\nc')
    editor.view.dispatch({ selection: { anchor: 'a\n[b](./b.md)\nc'.length } })
    editor.setDoc('a\r\n[b](../b.md)\r\nc', { preserveSelection: true })
    expect(editor.view.state.selection.main.head).toBe('a\n[b](../b.md)\nc'.length)
    expect(editor.view.state.doc.toString()).toBe('a\n[b](../b.md)\nc')
    expect(editor.view.state.doc.lines).toBe(3)
    editor.view.dispatch({ changes: { from: 0, insert: 'X' }, userEvent: 'input.type' })
    expect(onChange).toHaveBeenLastCalledWith('Xa\n[b](../b.md)\nc')
  })

  it('toggles a task when its checkbox is clicked', () => {
    const { editor, parent, onChange } = mount('- [ ] buy milk\n\nend')
    editor.view.dispatch({ selection: { anchor: editor.view.state.doc.length } })
    const box = parent.querySelector<HTMLInputElement>('input.cm-lp-checkbox')
    expect(box?.checked).toBe(false)
    box?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(editor.view.state.doc.toString()).toBe('- [x] buy milk\n\nend')
    expect(onChange).toHaveBeenCalledWith('- [x] buy milk\n\nend')
    expect(parent.querySelector<HTMLInputElement>('input.cm-lp-checkbox')?.checked).toBe(true)
  })

  it('renders mermaid lazily with strict security, follows the theme and shows errors inline', async () => {
    const { editor, parent } = mount('```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\nbroken\n```\n\nend')
    editor.view.dispatch({ selection: { anchor: editor.view.state.doc.length } })
    // The widgets' renders are the same cached promises.
    await Promise.all([renderMermaid('graph TD\n  A --> B', 'light'), renderMermaid('broken', 'light')])
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ securityLevel: 'strict', theme: 'default', startOnLoad: false }),
    )
    const blocks = parent.querySelectorAll('.cm-lp-mermaid')
    expect(blocks).toHaveLength(2)
    expect(blocks[0]?.querySelector('svg')?.getAttribute('data-source')).toBe('graph TD\n  A --> B')
    expect(blocks[1]?.classList.contains('cm-lp-mermaid-error')).toBe(true)
    expect(blocks[1]?.textContent).toContain('Parse error on line 1')
    const ids = mermaidMock.render.mock.calls.map(([id]) => id)
    expect(new Set(ids).size).toBe(ids.length)

    // Cursor inside the diagram of a focused editor: the source is editable again, no widget.
    editor.view.dispatch({ selection: { anchor: 15 }, effects: setEditorFocused.of(true) })
    expect(parent.querySelectorAll('.cm-lp-mermaid')).toHaveLength(1)
    expect(parent.textContent).toContain('A --> B')

    // Dark theme re-renders with mermaid's dark theme; cached results are reused.
    editor.view.dispatch({ selection: { anchor: editor.view.state.doc.length } })
    editor.setTheme('dark')
    await Promise.all([renderMermaid('graph TD\n  A --> B', 'dark'), renderMermaid('broken', 'dark')])
    expect(mermaidMock.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' }))
    const renders = mermaidMock.render.mock.calls.length
    editor.setTheme('light')
    expect(mermaidMock.render.mock.calls.length).toBe(renders)
  })

  it('renders KaTeX and hides heading markers away from the cursor', () => {
    const { editor, parent } = mount('# Title\n\n$$\nx^2\n$$\n\nend')
    editor.view.dispatch({ selection: { anchor: editor.view.state.doc.length } })
    expect(parent.querySelector('.cm-lp-math-block .katex')).not.toBeNull()
    expect(parent.querySelector('.cm-lp-h1')?.textContent).toBe('Title')
    editor.view.dispatch({ selection: { anchor: 3 }, effects: setEditorFocused.of(true) })
    expect(parent.querySelector('.cm-lp-h1')?.textContent).toBe('# Title')
  })

  it('finds the link target under the pointer for Mod-click', () => {
    const onOpenLink = vi.fn()
    const { editor } = mount('see [docs](https://example.com) and https://bare.dev', { onOpenLink })
    expect(linkAt(editor.view.state, 6)).toBe('https://example.com')
    expect(linkAt(editor.view.state, 40)).toBe('https://bare.dev')
    expect(linkAt(editor.view.state, 1)).toBeUndefined()
  })

  it.each([
    ['a top-level table', '| a |\n| - |\n| [other](../other.md) |\n\nend', '.cm-lp-table:not(.cm-lp-table-nested)'],
    ['a table in a list item', '- item\n\n  | a |\n  | - |\n  | [other](../other.md) |\n\nend', '.cm-lp-table-nested'],
  ])('keeps a plain click on a link in %s from navigating', (_, doc, table) => {
    const { parent } = mount(doc)
    const link = parent.querySelector(`${table} a[href]`)
    if (!link) throw new Error('no link in the table')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    link.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
  })

  it('inserts pasted images through saveAsset', async () => {
    const saveAsset = vi.fn(async (file: File) => `./note.assets/${file.name}`)
    const { editor } = mount('before ', { saveAsset })
    editor.view.dispatch({ selection: { anchor: 7 } })
    const data = new DataTransfer()
    data.items.add(new File(['png'], 'shot.png', { type: 'image/png' }))
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    editor.view.contentDOM.dispatchEvent(event)
    await vi.waitFor(() => expect(editor.view.state.doc.toString()).toBe('before ![shot](./note.assets/shot.png)'))
    expect(saveAsset).toHaveBeenCalledOnce()
  })

  it('replaces the selected text of a note with a pasted image', async () => {
    const saveAsset = vi.fn(async (file: File) => `./note.assets/${file.name}`)
    const { editor } = mount('a cat here', { saveAsset })
    editor.view.dispatch({ selection: { anchor: 2, head: 5 } })
    const data = new DataTransfer()
    data.items.add(new File(['png'], 'shot.png', { type: 'image/png' }))
    editor.view.contentDOM.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
    await vi.waitFor(() => expect(editor.view.state.doc.toString()).toBe('a ![shot](./note.assets/shot.png) here'))
  })

  it('converts pasted HTML to markdown', () => {
    const { editor } = mount('')
    const data = new DataTransfer()
    data.setData('text/html', '<p>Hello <strong>world</strong></p>')
    data.setData('text/plain', 'Hello world')
    editor.view.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }))
    expect(editor.view.state.doc.toString()).toBe('Hello **world**')
  })

  it('pastes a URL as image markdown with the cursor in the alt text', () => {
    const { editor } = mount('see ')
    editor.view.dispatch({ selection: { anchor: 4 } })
    pasteText(editor, 'https://example.com/cat.png')
    expect(editor.view.state.doc.toString()).toBe('see ![](https://example.com/cat.png)')
    expect(editor.view.state.selection.main.head).toBe(6)
  })

  it('uses the selected text as alt text when a URL is pasted over it', () => {
    const { editor } = mount('a [cat] here')
    editor.view.dispatch({ selection: { anchor: 2, head: 7 } })
    pasteText(editor, ' https://example.com/a_(b)\n', '<a href="https://example.com/a_(b)">x</a>')
    const expected = 'a ![\\[cat\\]](<https://example.com/a_(b)>) here'
    expect(editor.view.state.doc.toString()).toBe(expected)
    expect(editor.view.state.selection.main.head).toBe(expected.length - ' here'.length)
  })

  it('keeps a pasted URL plain in a link destination, in code and next to other text', () => {
    const { editor } = mount('`x`\n\n[a]()')
    // From the end of the doc backwards, so each paste leaves the earlier positions in place.
    for (const [anchor, text] of [
      [9, 'https://example.com'],
      [2, 'https://example.com'],
      [0, 'see https://example.com'],
    ] as const) {
      editor.view.dispatch({ selection: { anchor } })
      pasteText(editor, text)
    }
    expect(editor.view.state.doc.toString()).toBe(
      'see https://example.com`xhttps://example.com`\n\n[a](https://example.com)',
    )
  })

  it('removes its DOM on destroy', () => {
    const { editor, parent } = mount('x')
    editor.destroy()
    expect(parent.querySelector('.cm-editor')).toBeNull()
  })
})

describe('details widget', () => {
  const DETAILS = '<details>\n<summary>More</summary>\n\nA paragraph with **bold**.\n\n</details>'
  const DOC = `Intro\n\n${DETAILS}\n\nend`

  /**
   * Mounts `doc` in a focused editor with the cursor at its end, outside any construct. `focus` stubs the view's
   * focus(): real DOM focus in happy-dom re-enters CodeMirror updates (a synchronous selectionchange).
   */
  function mountFocused(doc: string, overrides: Parameters<typeof mount>[1] = {}) {
    const mounted = mount(doc, overrides)
    mounted.editor.view.dispatch({ selection: { anchor: doc.length }, effects: setEditorFocused.of(true) })
    const focus = vi.spyOn(mounted.editor.view, 'focus').mockImplementation(() => {})
    return { ...mounted, focus }
  }

  const press = (target: Element, key: string) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  /** A main-button press and click on `target`, as a mouse click gives. */
  const clickAt = (target: Element, init: MouseEventInit = {}) => {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init }))
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }))
  }

  it('renders a closed disclosure with the rendered Markdown, open when the source has open', () => {
    const { editor, parent } = mount(DOC)
    const details = parent.querySelector('.cm-lp-html-block details')
    expect(details?.querySelector('summary')?.textContent).toBe('More')
    expect(details?.querySelector('strong')?.textContent).toBe('bold')
    expect(details?.hasAttribute('open')).toBe(false)
    editor.setDoc(DOC.replace('<details>', '<details open>'))
    expect(parent.querySelector('.cm-lp-html-block details')?.hasAttribute('open')).toBe(true)
  })

  it('toggles on a summary click without changing the document or moving the cursor', () => {
    const { editor, parent, onChange } = mountFocused(DOC)
    const summary = parent.querySelector<HTMLElement>('.cm-lp-html-block summary')
    const details = summary?.parentElement
    if (!summary || !details) throw new Error('no details widget')
    for (const open of [true, false]) {
      clickAt(summary)
      expect(details.hasAttribute('open')).toBe(open)
    }
    expect(editor.view.state.doc.toString()).toBe(DOC)
    expect(editor.view.state.selection.main.head).toBe(DOC.length)
    expect(parent.querySelector('.cm-lp-html-block')).not.toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('gives a details with no summary a Details summary that toggles on a click', () => {
    const doc = 'Intro\n\n<details>\n\nbody\n\n</details>\n\nend'
    const { editor, parent, onChange } = mountFocused(doc)
    const summary = parent.querySelector<HTMLElement>('.cm-lp-html-block details > summary')
    const details = summary?.parentElement
    if (!summary || !details) throw new Error('no summary in the details widget')
    expect(summary.textContent).toBe('Details')
    expect(summary.tabIndex).toBe(0)
    for (const open of [true, false]) {
      clickAt(summary)
      expect(details.hasAttribute('open')).toBe(open)
    }
    expect(editor.view.state.doc.toString()).toBe(doc)
    expect(editor.view.state.selection.main.head).toBe(doc.length)
    expect(parent.querySelector('.cm-lp-html-block')).not.toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('moves the cursor into the construct on a click outside the summary; an edit undoes to the original', () => {
    const { editor, parent, focus } = mountFocused(DOC)
    const body = parent.querySelector('.cm-lp-html-block strong')
    body?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    expect(focus).toHaveBeenCalled()
    expect(editor.view.state.selection.main.head).toBe(DOC.indexOf('<details>'))
    expect(parent.querySelector('.cm-lp-html-block')).toBeNull()
    const lines = [...parent.querySelectorAll('.cm-line')].map((line) => line.textContent)
    const first = lines.indexOf('<details>')
    expect(lines.slice(first, first + DETAILS.split('\n').length)).toEqual(DETAILS.split('\n'))
    editor.view.dispatch(editor.view.state.update(editor.view.state.replaceSelection('x'), { userEvent: 'input.type' }))
    expect(editor.view.state.doc.toString()).not.toBe(DOC)
    undo(editor.view)
    expect(editor.view.state.doc.toString()).toBe(DOC)
  })

  it('makes the summary focusable; Enter and Space on it toggle without changing the document', () => {
    const { editor, parent } = mountFocused(DOC)
    const summary = parent.querySelector<HTMLElement>('.cm-lp-html-block summary')
    const details = summary?.parentElement
    if (!summary || !details) throw new Error('no details widget')
    expect(summary.tabIndex).toBe(0)
    summary.focus()
    expect(document.activeElement).toBe(summary)
    press(summary, 'Enter')
    expect(details.hasAttribute('open')).toBe(true)
    press(summary, ' ')
    expect(details.hasAttribute('open')).toBe(false)
    expect(editor.view.state.doc.toString()).toBe(DOC)
  })

  it.each(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])(
    '%s on a focused summary moves the cursor into the construct and shows its source',
    (key) => {
      const { editor, parent, focus } = mountFocused(DOC)
      const summary = parent.querySelector<HTMLElement>('.cm-lp-html-block summary')
      if (!summary) throw new Error('no details widget')
      press(summary, key)
      expect(focus).toHaveBeenCalled()
      expect(editor.view.state.selection.main.head).toBe(DOC.indexOf('<details>'))
      expect(parent.querySelector('.cm-lp-html-block')).toBeNull()
      expect(editor.view.state.doc.toString()).toBe(DOC)
    },
  )

  it('treats a later <summary> as body content: a click on it shows the source, the first one toggles', () => {
    const doc = '<details open>\n<summary>First</summary>\n<summary>Second</summary>\n\nbody\n\n</details>\n\nend'
    const { editor, parent, focus } = mountFocused(doc)
    const [first, second] = parent.querySelectorAll<HTMLElement>('.cm-lp-html-block summary')
    const details = first?.parentElement
    if (!first || !second || !details) throw new Error('no details widget with two summaries')
    expect(second.hasAttribute('tabindex')).toBe(false)
    clickAt(first)
    expect(details.hasAttribute('open')).toBe(false)
    expect(editor.view.state.selection.main.head).toBe(doc.length)
    clickAt(first)
    expect(focus).not.toHaveBeenCalled()
    // Only the press: happy-dom toggles a details on a click on any of its summaries, where browsers do so only for
    // the first one; the press has already removed the widget by then.
    second.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    expect(details.hasAttribute('open')).toBe(true)
    expect(focus).toHaveBeenCalled()
    expect(editor.view.state.selection.main.head).toBe(0)
    expect(parent.querySelector('.cm-lp-html-block')).toBeNull()
    expect(editor.view.state.doc.toString()).toBe(doc)
  })

  describe('keys on a focused link in an open body', () => {
    const doc = '<details>\n<summary>More</summary>\n\n[other](../other.md)\n\n</details>\n\nend'
    /** Mounts `doc`, opens the disclosure and returns the body link. */
    function openLink() {
      const { editor, parent, focus } = mountFocused(doc)
      const summary = parent.querySelector('.cm-lp-html-block summary')
      if (summary) clickAt(summary)
      const link = parent.querySelector<HTMLElement>('.cm-lp-html-block details[open] a[href]')
      if (!link) throw new Error('no link in the open body')
      return { editor, parent, link, focus }
    }

    it('leaves the document and the selection alone on Tab, Enter and Backspace', () => {
      const { editor, link } = openLink()
      for (const key of ['Tab', 'Enter', 'Backspace']) {
        press(link, key)
        expect(editor.view.state.doc.toString(), key).toBe(doc)
        expect(editor.view.state.selection.main.head, key).toBe(doc.length)
      }
    })

    it.each(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])(
      '%s moves the cursor into the construct and shows its source',
      (key) => {
        const { editor, parent, link, focus } = openLink()
        press(link, key)
        expect(focus).toHaveBeenCalled()
        expect(editor.view.state.selection.main.head).toBe(0)
        expect(parent.querySelector('.cm-lp-html-block')).toBeNull()
        expect(editor.view.state.doc.toString()).toBe(doc)
      },
    )
  })

  it('opens a link in the summary on Mod-click through onOpenLink without toggling', () => {
    const onOpenLink = vi.fn()
    const doc = '<details>\n<summary>See <a href="../docs.md">docs</a></summary>\n\nbody\n\n</details>\n\nend'
    const { editor, parent } = mountFocused(doc, { onOpenLink })
    const link = parent.querySelector('.cm-lp-html-block summary a[href]')
    const details = parent.querySelector('.cm-lp-html-block details')
    if (!link || !details) throw new Error('no link in the summary')
    clickAt(link, { metaKey: true })
    expect(onOpenLink).toHaveBeenCalledWith('../docs.md')
    expect(details.hasAttribute('open')).toBe(false)
    expect(editor.view.state.selection.main.head).toBe(doc.length)
  })

  it('keeps an opened disclosure open after an edit elsewhere in the note', () => {
    const { editor, parent } = mountFocused(DOC)
    const summary = parent.querySelector('.cm-lp-html-block summary')
    if (!summary) throw new Error('no details widget')
    clickAt(summary)
    const details = parent.querySelector('.cm-lp-html-block details')
    expect(details?.hasAttribute('open')).toBe(true)
    editor.view.dispatch({ changes: { from: DOC.length, insert: 'x' } })
    expect(parent.querySelector('.cm-lp-html-block details')).toBe(details)
    expect(details?.hasAttribute('open')).toBe(true)
  })

  it('toggles only the inner disclosure on a click on a summary nested in another summary', () => {
    const doc =
      '<details>\n<summary>outer <details><summary>inner</summary>inner body</details></summary>\n\nbody\n\n</details>\n\nend'
    const { parent } = mountFocused(doc)
    const [outer, inner] = parent.querySelectorAll('.cm-lp-html-block details')
    const innerSummary = inner?.querySelector('summary')
    if (!outer || !inner || !innerSummary) throw new Error('no nested details in a summary')
    clickAt(innerSummary)
    expect(inner.hasAttribute('open')).toBe(true)
    expect(outer.hasAttribute('open')).toBe(false)
  })

  it('passes a drop on the widget to the editor, which saves the dropped image', () => {
    const saveAsset = vi.fn(async (file: File) => `./note.assets/${file.name}`)
    const { editor, parent } = mountFocused(DOC, { saveAsset })
    // happy-dom has no layout to map the drop point to a position: the drop goes to the cursor.
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(null)
    const data = new DataTransfer()
    data.items.add(new File(['png'], 'shot.png', { type: 'image/png' }))
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true })
    // happy-dom's DragEvent leaves `dataTransfer` out of its init.
    Object.defineProperty(drop, 'dataTransfer', { value: data })
    parent.querySelector('.cm-lp-html-block strong')?.dispatchEvent(drop)
    expect(saveAsset).toHaveBeenCalledOnce()
    expect(drop.defaultPrevented).toBe(true)
  })

  it('measures the editor again when an image in the widget loads', () => {
    const { editor, parent } = mountFocused(
      '<details open>\n<summary>More</summary>\n\n![cat](cat.png)\n\n</details>\n\nend',
    )
    const measure = vi.spyOn(editor.view, 'requestMeasure')
    parent.querySelector('.cm-lp-html-block img')?.dispatchEvent(new Event('load'))
    expect(measure).toHaveBeenCalled()
  })

  it('resolves relative images, opens links on Mod-click through onOpenLink and keeps plain clicks from navigating', () => {
    const onOpenLink = vi.fn()
    const doc =
      '<details>\n<summary>More</summary>\n\n![cat](./note.assets/cat.png) [other](../other.md)\n\n</details>\n\nend'
    const { editor, parent } = mountFocused(doc, { onOpenLink })
    expect(parent.querySelector('.cm-lp-html-block img')?.getAttribute('src')).toBe('asset:./note.assets/cat.png')
    const link = parent.querySelector('.cm-lp-html-block a[href]')
    if (!link) throw new Error('no link in the widget')
    link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, metaKey: true }))
    expect(onOpenLink).toHaveBeenCalledWith('../other.md')
    expect(editor.view.state.selection.main.head).toBe(doc.length)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    link.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
  })

  it('prefixes ids inside the widget with user-content-', () => {
    const { parent } = mount('<details>\n<summary>More</summary>\n\n<a id="boostnote">x</a>\n\n</details>\n\nend')
    expect(parent.querySelector('.cm-lp-html-block a')?.id).toBe('user-content-boostnote')
    expect(document.getElementById('boostnote')).toBeNull()
  })
})

describe('nested list continuation', () => {
  it('moves an empty nested item out one level', () => {
    const next = runCommand(markdownState('- a\n  - ‸'), continueMarkup)
    expect(next && docWithSelection(next)).toBe('- a\n- ‸')
  })
})

describe('inline HTML widget', () => {
  it('renders a kbd span as a kbd element', () => {
    const { parent } = mount('Press <kbd>Ctrl</kbd> now')
    expect(parent.querySelector('.cm-lp-inline-html kbd')?.textContent).toBe('Ctrl')
  })

  it('renders a relative img src through resolveAssetUrl', () => {
    const { parent } = mount('See <img src="images/a.png" alt="a"> here')
    expect(parent.querySelector('.cm-lp-inline-html img')?.getAttribute('src')).toBe('asset:images/a.png')
  })

  it('prefixes ids inside the widget with user-content-', () => {
    const { parent } = mount('See <a id="boostnote">x</a> here')
    expect(parent.querySelector('.cm-lp-inline-html a')?.id).toBe('user-content-boostnote')
  })

  it('renders no <br> for a line break that ends its source line, so the next line follows with no blank line', () => {
    const { parent } = mount('line one<br>\nline two\n\nx <b>a<br></b>\nnext\n\nmid<br>line\n\n*a<br>*\nb')
    const breaks = [...parent.querySelectorAll('.cm-lp-inline-html')].map((widget) => ({
      text: widget.textContent,
      breaks: widget.querySelectorAll('br').length,
    }))
    expect(breaks).toEqual([
      { text: '', breaks: 0 },
      { text: 'a', breaks: 0 },
      { text: '', breaks: 1 },
      { text: '', breaks: 0 },
    ])
  })

  it('renders the span again when an edit elsewhere turns its linkify off', () => {
    const { editor, parent } = mount('See [<b>https://x.dev/a</b>]')
    const links = () => [...parent.querySelectorAll('.cm-lp-inline-html a[href]')].map((a) => a.getAttribute('href'))
    expect(links()).toEqual(['https://x.dev/a'])
    const end = editor.view.state.doc.length
    editor.view.dispatch({ changes: { from: end, insert: '\n\n[<b>https://x.dev/a</b>]: https://q' } })
    expect(links()).toEqual([])
    expect(parent.querySelector('.cm-lp-inline-html b')?.textContent).toBe('https://x.dev/a')
  })

  /** The bold text and link targets of the first inline HTML widget of `doc` in a mounted editor. */
  const linksIn = (doc: string) => {
    const { parent } = mount(doc)
    const wrap = parent.querySelector('.cm-lp-inline-html')
    const links = [...(wrap?.querySelectorAll('a[href]') ?? [])].map((a) => a.getAttribute('href'))
    const result = { bold: wrap?.querySelector('b')?.textContent, links }
    editor?.destroy()
    editor = undefined
    parent.remove()
    return result
  }
  const plain = { bold: 'https://x.dev/a', links: [] }

  it('renders a span in link text without linkify, as the export does', () => {
    expect(linksIn('See [<b>https://github.com/x</b>](https://github.com/org/repo)')).toEqual({
      bold: 'https://github.com/x',
      links: [],
    })
    expect(linksIn('See *[<b>https://x.dev/a</b>](q)*')).toEqual(plain)
    expect(linksIn('See [*<b>https://x.dev/a</b>*](q)')).toEqual(plain)
    expect(linksIn('See [![i](i.png) <b>https://x.dev/a</b>](q)')).toEqual(plain)
    expect(linksIn('See [<b>https://x.dev/a</b>][r]\n\n[r]: https://q')).toEqual(plain)
    expect(linksIn('See [<b>https://x.dev/a</b>]\n\n[<B>https://x.dev/a</b>]: https://q')).toEqual(plain)
    expect(linksIn('See [<b>https://x.dev/a</b>][]\n\n[<b>https://x.dev/a</b>]: https://q')).toEqual(plain)
    expect(linksIn('See [<b>https://x.dev/a</b>][r]\n\n> [r]: https://q')).toEqual(plain)
    expect(linksIn('See [<b>https://x.dev/a</b>][r]\n\n- [r]: https://q')).toEqual(plain)
  })

  it('renders a span without linkify in a link markdown-it reads where lezer reads none', () => {
    // markdown-it falls back to the link text as a shortcut label when it refuses the destination.
    expect(linksIn('[<b>https://x.dev/a</b>](javascript:x)\n\n[<b>https://x.dev/a</b>]: https://ok.dev')).toEqual(plain)
    // `[beta]` is no link without a definition, so markdown-it reads the outer brackets as the link.
    expect(linksIn('[<b>https://x.dev/a</b> [beta]](https://target.dev)')).toEqual(plain)
  })

  it('renders a span inside an HTML a element without linkify, as the export does', () => {
    const bold = { bold: 'https://a.dev', links: [] }
    expect(linksIn('<a href="x"><!--c--> <b>https://a.dev</b></a>')).toEqual(bold)
    expect(linksIn('<a href="x"><b>https://a.dev</b> *</a>*')).toEqual(bold)
  })

  it('keeps linkify in brackets that are no link, as the export does', () => {
    const { parent } = mount('See [<b>https://x.dev/a</b>] and [<i>https://x.dev/b</i>][nope]')
    const links = [...parent.querySelectorAll('.cm-lp-inline-html a[href]')].map((a) => a.getAttribute('href'))
    expect(links).toEqual(['https://x.dev/a', 'https://x.dev/b'])
  })

  it('keeps linkify in a link whose destination markdown-it refuses, as the export does', () => {
    const { parent } = mount(
      'See [<b>https://x.dev/a</b>](javascript:alert(1)) and [<i>https://x.dev/b</i>][r]\n\n[r]: FILE:///x',
    )
    const links = [...parent.querySelectorAll('.cm-lp-inline-html a[href]')].map((a) => a.getAttribute('href'))
    expect(links).toEqual(['https://x.dev/a', 'https://x.dev/b'])
  })
})
