import sanitizeHtml from 'sanitize-html'

import { sanitizeOptions } from '../../src/markdown/render.ts'
import { CORPUS } from '../editor/sanitize-corpus.ts'
import { expect, test } from './fixtures.ts'

const DETAILS = '<details>\n<summary>More</summary>\n\nThe hidden body text.\n\n</details>'

test.use({ files: { 'details.md': `# Details\n\nIntro paragraph.\n\n${DETAILS}\n\nAfter paragraph.\n` } })

test('a details block toggles on its summary and shows its exact source on a click in its body', async ({ app }) => {
  const { page } = app
  await page.locator('[data-note="details.md"]').click()
  const editor = page.locator('[data-editor] .cm-content')
  const details = editor.getByRole('group')
  const summary = details.getByText('More', { exact: true })
  const body = details.getByText('The hidden body text.')
  await expect(summary).toBeVisible()
  await expect(body).toBeHidden()

  await summary.click()
  await expect(body).toBeVisible()
  await summary.click()
  await expect(body).toBeHidden()

  await summary.click()
  await body.click()
  await expect(details).toHaveCount(0)
  await expect
    .poll(() => editor.locator('.cm-line').allTextContents())
    .toEqual(expect.arrayContaining(DETAILS.split('\n')))
  const lines = await editor.locator('.cm-line').allTextContents()
  const start = lines.indexOf('<details>')
  expect(lines.slice(start, start + DETAILS.split('\n').length)).toEqual(DETAILS.split('\n'))
})

test('Enter on a focused details summary toggles it and an arrow key shows its source', async ({ app }) => {
  const { page } = app
  await page.locator('[data-note="details.md"]').click()
  const editor = page.locator('[data-editor] .cm-content')
  const details = editor.getByRole('group')
  const summary = details.getByText('More', { exact: true })
  const body = details.getByText('The hidden body text.')
  await expect(summary).toBeVisible()
  // Tab in the note text indents; Escape and then Tab move the focus out of the text to the summary.
  await editor.getByText('Intro paragraph.').click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  await expect(summary).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(body).toBeVisible()
  await page.keyboard.press('Space')
  await expect(body).toBeHidden()
  await page.keyboard.press('ArrowDown')
  await expect(details).toHaveCount(0)
  await expect.poll(() => editor.locator('.cm-line').allTextContents()).toContain('<details>')
  await expect(editor).toBeFocused()
})

test('the browser sanitizer gives the export sanitizer’s HTML for each corpus item in Chromium', async ({ app }) => {
  const { page } = app
  await page.locator('[data-note="details.md"]').click()
  await expect(page.locator('[data-editor] .cm-content').getByRole('group')).toBeVisible()
  // Chromium reads iframe content as raw text, unlike happy-dom, so these reach the 8-level fallback cap only here.
  const inputs = [...CORPUS, `${'<iframe>'.repeat(9)}<b>x</b>`, `${'<iframe>'.repeat(8)}<b>x</b>`]
  const exported = inputs.map((input) => sanitizeHtml(input, sanitizeOptions()))
  const results = await page.evaluate(
    async ({ inputs, exported }) => {
      // This function runs in the page, which can reach the app's module only by its asset server URL.
      const url = '/assets/src/editor/render/sanitize.ts'
      const { sanitizeHtmlFragment } = (await import(url)) as {
        sanitizeHtmlFragment(html: string): DocumentFragment
      }
      const serialize = (fragment: DocumentFragment) => {
        const box = document.createElement('div')
        box.append(fragment)
        return box.innerHTML
      }
      const normalize = (html: string) => {
        const template = document.createElement('template')
        template.innerHTML = html
        return template.innerHTML
      }
      return inputs.map((input, i) => ({
        input,
        browser: serialize(sanitizeHtmlFragment(input)),
        exported: normalize(exported[i] ?? ''),
      }))
    },
    { inputs, exported },
  )
  for (const { input, browser, exported } of results) expect.soft(browser, input).toBe(exported)
})

test.describe('a details body link', () => {
  const LINKED = '<details>\n<summary>More</summary>\n\nSee [other](other.md) here.\n\n</details>'
  // No Markdown markers outside the construct, which the editor would hide: every line shows as written.
  const NOTE = `Intro paragraph.\n\n${LINKED}\n\nAfter paragraph.\n`
  test.use({ files: { 'linked.md': NOTE } })

  test('keeps Tab, Enter and Backspace off the note; an arrow key shows the source', async ({ app }) => {
    const { page } = app
    await page.locator('[data-note="linked.md"]').click()
    const editor = page.locator('[data-editor] .cm-content')
    const details = editor.getByRole('group')
    const summary = details.getByText('More', { exact: true })
    const link = details.getByRole('link', { name: 'other' })
    await expect(summary).toBeVisible()
    // Tab in the note text indents; Escape and then Tab move the focus out of the text to the summary.
    await editor.getByText('Intro paragraph.').click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Tab')
    await expect(summary).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(link).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(link).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Backspace')
    await expect(link).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(link).not.toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(link).toBeFocused()
    await expect(details).toHaveCount(1)
    await page.keyboard.press('ArrowDown')
    await expect(details).toHaveCount(0)
    await expect(editor).toBeFocused()
    await expect.poll(() => editor.locator('.cm-line').allTextContents()).toEqual(NOTE.split('\n'))
  })
})

test.describe('inline HTML', () => {
  test.use({ files: { 'keys.md': '# Keys\n\nPress <kbd>Ctrl</kbd> to start.\n' } })

  test('an inline kbd renders and a click on it shows its exact source', async ({ app }) => {
    const { page } = app
    await page.locator('[data-note="keys.md"]').click()
    const editor = page.locator('[data-editor] .cm-content')
    const key = editor.getByText('Ctrl', { exact: true })
    await expect(key).toBeVisible()
    expect(await key.evaluate((element) => element.localName)).toBe('kbd')
    await key.click()
    await expect(editor.getByText('Ctrl', { exact: true })).toHaveCount(0)
    await expect(editor.getByText('Press <kbd>Ctrl</kbd> to start.', { exact: true })).toBeVisible()
  })
})

test.describe('an HTML block', () => {
  const CENTERED = '<div align="center">\n\n**Centered**\n\n</div>'
  const CENTERED_NOTE = `Intro paragraph.\n\n${CENTERED}\n\nAfter paragraph.\n`
  test.use({ files: { 'centered.md': CENTERED_NOTE } })

  test('a div block renders its bold Markdown and a click on it shows its exact source', async ({ app }) => {
    const { page } = app
    await page.locator('[data-note="centered.md"]').click()
    const editor = page.locator('[data-editor] .cm-content')
    const strong = editor.getByText('Centered', { exact: true })
    await expect(strong).toBeVisible()
    expect(await strong.evaluate((element) => element.localName)).toBe('strong')
    await expect(editor.getByRole('strong')).toHaveText('Centered')
    await strong.click()
    await expect(editor.getByRole('strong')).toHaveCount(0)
    await expect.poll(() => editor.locator('.cm-line').allTextContents()).toEqual(CENTERED_NOTE.split('\n'))
  })
})

test.describe('HTML widget layout', () => {
  const SPACED =
    '<details open>\n<summary>Spacing</summary>\n\nFirst paragraph.\n\n| a |\n| - |\n| b |\n\n> A quote.\n\n- An item\n\n## Heading\n\n## Next\n\n#### Sub\n\nLast paragraph.\n\n---\n\nEnd.\n\n</details>'
  const WIDE = `<table><tr><td>${'wide'.repeat(200)}</td></tr></table>`
  test.use({ files: { 'layout.md': `Intro paragraph.\n\n${SPACED}\n\n${WIDE}\n\nAfter paragraph.\n` } })

  test('blocks in a details body are evenly spaced, a little below the summary', async ({ app }) => {
    const { page } = app
    await page.locator('[data-note="layout.md"]').click()
    const details = page.locator('[data-editor]').getByRole('group').filter({ hasText: 'Spacing' })
    await expect(details.getByText('First paragraph.')).toBeVisible()
    const gaps = await details.evaluate((element) => {
      const children = [...element.children]
      return children.slice(1).map((child, i) => {
        const before = children[i] as Element
        return Math.round(child.getBoundingClientRect().top - before.getBoundingClientRect().bottom)
      })
    })
    // summary → p, then p → table → blockquote → ul → h2 → h2 → h4 → p → hr → p.
    expect(gaps).toHaveLength(10)
    const [belowSummary, ...between] = gaps as [number, ...number[]]
    expect(belowSummary).toBeGreaterThanOrEqual(4)
    expect(between[0]).toBeGreaterThanOrEqual(8)
    expect(new Set(between).size).toBe(1)
  })

  test('a raw HTML table wider than the column scrolls inside its widget, not the editor', async ({ app }) => {
    const { page } = app
    await page.locator('[data-note="layout.md"]').click()
    const table = page.locator('[data-editor]').getByRole('table').filter({ hasText: 'wide' })
    await expect(table).toBeVisible()
    const sizes = await table.evaluate((element) => {
      const widget = element.closest('.cm-lp-html-block') as HTMLElement
      const scroller = element.closest('.cm-scroller') as HTMLElement
      return {
        tableScrolls: element.scrollWidth > element.clientWidth,
        widgetFits: widget.scrollWidth <= widget.clientWidth,
        editorFits: scroller.scrollWidth <= scroller.clientWidth,
      }
    })
    expect(sizes).toEqual({ tableScrolls: true, widgetFits: true, editorFits: true })
  })
})
