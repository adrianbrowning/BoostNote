import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { ExportVault } from '../../src/markdown/export.ts'
import {
  exportFolderHtml,
  exportNoteMarkdown,
  noteLinkToHtml,
  noteToHtml,
  renderMarkdown,
} from '../../src/markdown/index.ts'
import { openVault, type Vault } from '../../src/vault/index.ts'
import { FROM, LINK_CASES } from '../shared/link-cases.ts'

const html = async (markdown: string, options?: Parameters<typeof renderMarkdown>[1]) =>
  (await renderMarkdown(markdown, options)).html

const MDX_SOURCE = 'import X from \'y\'\nexport const a = 1\n\n<Callout type="x">inner</Callout>\n\n{1 + 1}\n'
const MDX_HTML = "<p>import X from 'y'\nexport const a = 1</p>\n<p>inner</p>\n<p>{1 + 1}</p>\n"

describe('renderMarkdown', () => {
  it('renders MDX-only syntax as plain Markdown: component tags dropped, inner text kept, no script', async () => {
    // Pins the current output (the renderer has no MDX support): import/export lines and {expressions}
    // stay paragraph text, and the sanitizer drops the unknown <Callout> tag but keeps its inner text.
    expect(await html(MDX_SOURCE)).toBe(MDX_HTML)
  })

  it('strips frontmatter and renders GFM', async () => {
    const out = await html(
      '---\ntitle: x\ntags: [a]\n---\n| a | b |\n|:-|-:|\n| 1 | 2 |\n\n~~gone~~ and https://example.com\n',
    )
    expect(out).not.toContain('title: x')
    expect(out).toContain('<table>')
    expect(out).toContain('<td style="text-align:right">2</td>')
    expect(out).toContain('<s>gone</s>')
    expect(out).toContain('<a href="https://example.com">https://example.com</a>')
  })

  it('renders task lists as disabled checkboxes', async () => {
    const out = await html('- [ ] todo\n- [x] done\n- plain\n')
    expect(out).toContain('<ul class="contains-task-list">')
    expect(out).toMatch(
      /<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" disabled \/?>\s*todo/,
    )
    expect(out).toMatch(/<input type="checkbox" class="task-list-item-checkbox" disabled checked \/?>\s*done/)
    expect(out).toContain('<li>plain</li>')
  })

  it('gives headings unique GitHub-style ids', async () => {
    const out = await html('# Hello, World!\n## Hello, World!\n### Café `code`\n')
    expect(out).toContain('<h1 id="hello-world">')
    expect(out).toContain('<h2 id="hello-world-1">')
    expect(out).toContain('<h3 id="café-code">')
  })

  it('renders math with the editor syntax', async () => {
    const result = await renderMarkdown('Inline $x^2$, money $5 and $6.\n\n$$\n\\frac{a}{b}\n$$\n\n```math\ny\n```\n')
    expect(result.hasMath).toBe(true)
    const out = result.html
    expect(out.match(/class="katex"/g)).toHaveLength(3)
    expect(out.match(/class="katex-display"/g)).toHaveLength(2)
    expect(out).toContain('money $5 and $6.')
    expect(out).toContain('<mfrac>')
    expect((await renderMarkdown('no math')).hasMath).toBe(false)
  })

  it('renders footnotes', async () => {
    const out = await html('Text[^1].\n\n[^1]: The note.\n')
    expect(out).toContain('class="footnote-ref"')
    expect(out).toContain('<li id="fn1" class="footnote-item">')
  })

  it('highlights fenced code like the editor', async () => {
    const out = await html('```js\nconst x = "s" // c\n```\n\n```nolang\n<b>\n```\n')
    expect(out).toContain('<code class="language-js"><span class="syn-keyword">const</span>')
    expect(out).toContain('<span class="syn-string">&quot;s&quot;</span>'.replace(/&quot;/g, '"'))
    expect(out).toContain('<span class="syn-comment">// c</span>')
    expect(out).toContain('<code class="language-nolang">&lt;b&gt;\n</code>')
  })

  it('wraps fenced code in a code-block pre, with no class for a plain fence', async () => {
    expect(await html('```\na < b\n```\n')).toContain('<pre class="code-block"><code>a &lt; b\n</code></pre>')
    expect(await html('```nolang\n<b>\n```\n')).toContain(
      '<pre class="code-block"><code class="language-nolang">&lt;b&gt;\n</code></pre>',
    )
  })

  it('sanitises raw HTML with an allow-list', async () => {
    const out = await html(
      '<script>alert(1)</script>\n\n<img src="x.png" onerror="alert(1)"><a href="javascript:alert(1)">x</a>' +
        '<iframe src="https://e.com"></iframe><input type="text"><span class="evil" style="color:red">s</span>' +
        '<details open><summary>S</summary>D</details>\n',
    )
    expect(out).not.toMatch(/<script|onerror|javascript:|<iframe|type="text"|evil|style=/)
    expect(out).toContain('<img src="x.png" />'.replace(' />', ''))
    expect(out).toContain('<a>x</a>')
    expect(out).toContain('<details open><summary>S</summary>D</details>')
    expect(out).toContain('<span>s</span>')
  })

  it('does not let a note forge trusted slots', async () => {
    const out = await html('\uE000abc:0\uE001 $x$')
    expect(out).toContain('\uE000abc:0\uE001')
  })

  it('renders mermaid through the injected renderer and shows errors', async () => {
    const sources: string[] = []
    const out = await html(
      '```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\nbroken\n```\n\n```mermaid\ngraph TD; A-->B\n```\n',
      {
        async renderMermaid(source) {
          sources.push(source)
          if (source.startsWith('broken')) throw new Error('Parse error')
          return '<svg id="m"><g onclick="x"></g></svg>'
        },
      },
    )
    expect(sources).toEqual(['graph TD; A-->B\n', 'broken\n'])
    expect(out.match(/<div class="mermaid-diagram"><svg id="m">/g)).toHaveLength(2)
    expect(out).toContain(
      '<div class="mermaid-error"><p>Mermaid: Parse error</p><pre><code>broken\n</code></pre></div>',
    )
    // Without a renderer a diagram stays a code block.
    expect(await html('```mermaid\ngraph TD\n```\n')).toContain('<code class="language-mermaid">')
  })

  it('resolves relative images and rewrites relative links', async () => {
    const out = await html('![a](./n.assets/a.png) ![r](https://e.com/r.png) [n](other.md#x) [w](https://e.com/a.md)', {
      resolveImage: async (src) => (src === './n.assets/a.png' ? 'data:image/png;base64,AAA' : undefined),
      rewriteLink: (href) => noteLinkToHtml('n.md', href),
    })
    expect(out).toContain('<img src="data:image/png;base64,AAA" alt="a" />'.replace(' />', ''))
    expect(out).toContain('src="https://e.com/r.png"')
    expect(out).toContain('href="other.html#x"')
    expect(out).toContain('href="https://e.com/a.md"')
  })
})

describe('noteLinkToHtml', () => {
  it.each(LINK_CASES)('$kind: $href', ({ href, html }) => {
    expect(noteLinkToHtml(FROM, href)).toBe(html)
  })

  it('leaves a link above a root note as written', () => {
    expect(noteLinkToHtml('n.md', '../x.md')).toBeUndefined()
    expect(noteLinkToHtml('n.md', 'x.md')).toBe('x.html')
  })
})

describe('vault export', () => {
  let root: string
  let out: string
  let vault: Vault

  async function put(rel: string, content: string | Buffer): Promise<void> {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await writeFile(path.join(root, rel), content)
  }

  /** Whether the root folder holds two files named `a.md` ignoring case (false on a case-insensitive disk). */
  const caseSensitiveTwins = async () =>
    (await readdir(root)).filter((name) => name.toLowerCase() === 'a.md').length === 2

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'export-vault-'))
    out = await mkdtemp(path.join(tmpdir(), 'export-out-'))
    await put('work/todo.md', '---\ntitle: Todo\n---\n# Todo\n\n![shot](./todo.assets/a.png)\n\n[Other](../other.md)\n')
    await put('work/todo.assets/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await put('other.md', '# Other\n\n$e=mc^2$ [todo](work/todo.md)\n')
    vault = await openVault(root)
  })

  afterEach(async () => {
    await vault.close()
    await rm(root, { recursive: true, force: true })
    await rm(out, { recursive: true, force: true })
  })

  it('inlines assets into a standalone document', async () => {
    const page = await noteToHtml(vault, 'work/todo.md')
    expect(page).toMatch(/^<!doctype html>/)
    expect(page).toContain('<title>Todo</title>')
    expect(page).toContain(`src="data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}"`)
    expect(page).toContain('href="../other.md"')
    expect(page).not.toContain('@font-face')
    const math = await noteToHtml(vault, 'other.md')
    expect(math).toContain('@font-face')
    expect(math).toContain('url(data:font/woff2;base64,')
    expect(math).not.toContain('url(fonts/')
  })

  it('exports a folder tree with an index and .html links', async () => {
    expect(await exportFolderHtml(vault, '', out)).toEqual({ contents: path.join(out, 'index.html'), pages: 2 })
    const index = await readFile(path.join(out, 'index.html'), 'utf8')
    expect(index).toContain('<a href="other.html">other</a>')
    expect(index).toContain('<h2>work</h2>')
    expect(index).toContain('<a href="work/todo.html">Todo</a>')
    expect(await readFile(path.join(out, 'work/todo.html'), 'utf8')).toContain('href="../other.html"')
    expect(await readFile(path.join(out, 'other.html'), 'utf8')).toContain('href="work/todo.html"')

    const sub = path.join(out, 'sub')
    expect((await exportFolderHtml(vault, 'work', sub)).pages).toBe(1)
    // A link to a note outside the exported folder stays as written.
    expect(await readFile(path.join(sub, 'todo.html'), 'utf8')).toContain('href="../other.md"')
    await writeFile(path.join(root, 'work/index.md'), '# Work index\n')
    await vault.refresh()
    const own = await exportFolderHtml(vault, 'work', sub)
    expect(own.contents).toBe(path.join(sub, '_contents.html'))
    expect(await readFile(path.join(sub, 'index.html'), 'utf8')).toContain('Work index')
    expect((await stat(path.join(sub, 'todo.html'))).isFile()).toBe(true)
  })

  it('treats a root-level index.mdx as the folder’s own index', async () => {
    await put('site/index.mdx', '# Site index\n')
    await vault.refresh()
    const own = await exportFolderHtml(vault, 'site', out)
    expect(own).toEqual({ contents: path.join(out, '_contents.html'), pages: 1 })
    expect(await readFile(path.join(out, 'index.html'), 'utf8')).toContain('Site index')
  })

  it('lists exported pages in the order vault.notes() gives them', async () => {
    // Deliberately not id-sorted: export must keep the vault's order, not re-sort it.
    const notes = [
      { id: 'b.md', title: 'B' },
      { id: 'a.md', title: 'A' },
    ]
    const fake = {
      root,
      notes: async () => notes,
      readNote: async (id: string) => ({ raw: `# ${id}\n` }),
      assetPath: async () => {
        throw new Error('no assets')
      },
    } satisfies ExportVault
    await exportFolderHtml(fake, '', out)
    const index = await readFile(path.join(out, 'index.html'), 'utf8')
    const titles = [...index.matchAll(/<a href="[^"]*">([^<]*)<\/a>/g)].map((match) => match[1])
    expect(titles).toEqual(['B', 'A'])
  })

  it('writes an upper-case Plan.MD as Plan.html and points links to it there', async () => {
    await put('Plan.MD', '# Plan\n')
    await put('links.md', '[p](Plan.MD) [q](./Plan.MD#x)\n')
    await vault.refresh()
    await exportFolderHtml(vault, '', out)
    expect(await readFile(path.join(out, 'Plan.html'), 'utf8')).toContain('<title>Plan</title>')
    const links = await readFile(path.join(out, 'links.html'), 'utf8')
    expect(links).toContain('href="Plan.html"')
    expect(links).toContain('href="Plan.html#x"')
    expect(await readFile(path.join(out, 'index.html'), 'utf8')).toContain('<a href="Plan.html">')
  })

  it('gives extension-case twins their own pages, the second one "a 2.html", and links each to its own page', async (context) => {
    await put('a.md', '---\ntitle: Lower\n---\n[upper](a.MD)\n')
    await put('a.MD', '---\ntitle: Upper\n---\n[lower](a.md)\n')
    if (!(await caseSensitiveTwins())) context.skip()
    await vault.refresh()
    const ids = (await vault.notes()).map((note) => note.id).filter((id) => id.startsWith('a.'))
    expect(ids).toHaveLength(2)
    await exportFolderHtml(vault, '', out)
    const [first, second] = ids as [string, string]
    const titleOf: Record<string, string> = { 'a.md': 'Lower', 'a.MD': 'Upper' }
    const pageOf = (id: string) => (id === first ? 'a.html' : 'a 2.html')
    expect(await readFile(path.join(out, 'a.html'), 'utf8')).toContain(`<title>${titleOf[first]}</title>`)
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain(`<title>${titleOf[second]}</title>`)
    expect(await readFile(path.join(out, pageOf('a.md')), 'utf8')).toContain(
      `href="${encodeURIComponent(pageOf('a.MD'))}"`,
    )
    expect(await readFile(path.join(out, pageOf('a.MD')), 'utf8')).toContain(
      `href="${encodeURIComponent(pageOf('a.md'))}"`,
    )
    expect(await readFile(path.join(out, 'index.html'), 'utf8')).toContain('<a href="a%202.html">')
  })

  it('gives a.md and a.mdx their own pages, a.html and a 2.html, and links each to its own page', async () => {
    await put('a.md', '---\ntitle: Md\n---\n[mdx](a.mdx)\n')
    await put('a.mdx', '---\ntitle: Mdx\n---\n[md](a.md)\n')
    await vault.refresh()
    const ids = (await vault.notes()).map((note) => note.id).filter((id) => id.startsWith('a.'))
    expect(ids.toSorted()).toEqual(['a.md', 'a.mdx'])
    await exportFolderHtml(vault, '', out)
    const [first, second] = ids as [string, string]
    const titleOf: Record<string, string> = { 'a.md': 'Md', 'a.mdx': 'Mdx' }
    const pageOf = (id: string) => (id === first ? 'a.html' : 'a 2.html')
    expect(await readFile(path.join(out, 'a.html'), 'utf8')).toContain(`<title>${titleOf[first]}</title>`)
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain(`<title>${titleOf[second]}</title>`)
    expect(await readFile(path.join(out, pageOf('a.md')), 'utf8')).toContain(
      `href="${encodeURIComponent(pageOf('a.mdx'))}"`,
    )
    expect(await readFile(path.join(out, pageOf('a.mdx')), 'utf8')).toContain(
      `href="${encodeURIComponent(pageOf('a.md'))}"`,
    )
  })

  it('on disk, gives a twin\u2019s numbered page a name another note does not own', async (context) => {
    await put('a.md', '---\ntitle: Lower\n---\n')
    await put('a.MD', '---\ntitle: Upper\n---\n')
    await put('a 2.md', '---\ntitle: Two\n---\n')
    if (!(await caseSensitiveTwins())) context.skip()
    await vault.refresh()
    const ids = (await vault.notes()).map((note) => note.id).filter((id) => id.toLowerCase() === 'a.md')
    expect(ids).toHaveLength(2)
    await exportFolderHtml(vault, '', out)
    const [first, second] = ids as [string, string]
    const titleOf: Record<string, string> = { 'a.md': 'Lower', 'a.MD': 'Upper' }
    expect(await readFile(path.join(out, 'a.html'), 'utf8')).toContain(`<title>${titleOf[first]}</title>`)
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain('<title>Two</title>')
    expect(await readFile(path.join(out, 'a 3.html'), 'utf8')).toContain(`<title>${titleOf[second]}</title>`)
    const index = await readFile(path.join(out, 'index.html'), 'utf8')
    for (const page of ['a.html', 'a%202.html', 'a%203.html']) expect(index).toContain(`<a href="${page}">`)
  })

  it('on disk, leaves a link to a missing a.md as written beside a.MD and a.md.md', async () => {
    await put('a.MD', '# Upper\n')
    await put('a.md.md', '# Double\n')
    await put('links.md', '[x](a.md)\n')
    await vault.refresh()
    await exportFolderHtml(vault, '', out)
    expect(await readFile(path.join(out, 'links.html'), 'utf8')).toContain('href="a.md"')
  })

  it('on disk, gives A.md and a.md distinct pages', async (context) => {
    await put('A.md', 'upper\n')
    await put('a.md', 'lower\n')
    if (!(await caseSensitiveTwins())) context.skip()
    await vault.refresh()
    const ids = (await vault.notes()).map((note) => note.id).filter((id) => id.toLowerCase() === 'a.md')
    expect(ids).toHaveLength(2)
    await exportFolderHtml(vault, '', out)
    const [first, second] = ids as [string, string]
    const textOf: Record<string, string> = { 'A.md': 'upper', 'a.md': 'lower' }
    expect(await readFile(path.join(out, `${first.slice(0, 1)}.html`), 'utf8')).toContain(textOf[first])
    expect(await readFile(path.join(out, `${second.slice(0, 1)} 2.html`), 'utf8')).toContain(textOf[second])
  })

  const fakeVault = (files: Record<string, string>): ExportVault => ({
    root,
    notes: async () => Object.keys(files).map((id) => ({ id, title: id })),
    readNote: async (id: string) => ({ raw: files[id] as string }),
    assetPath: async () => {
      throw new Error('no assets')
    },
  })

  it('leaves a link to a missing exact id as written, not pointed at a case-variant note page', async () => {
    await exportFolderHtml(fakeVault({ 'a.MD': '# Upper\n', 'links.md': '[x](a.md) [y](b.md)\n' }), '', out)
    const links = await readFile(path.join(out, 'links.html'), 'utf8')
    expect(links).toContain('href="a.md"')
    expect(links).toContain('href="b.md"')
    expect(links).not.toContain('href="a.html"')
  })

  it('reserves the _contents.html listing name so a _contents.md note keeps its own page', async () => {
    const fake = fakeVault({
      'index.md': '# Home\n',
      '_contents.md': 'contents note\n',
      'links.md': '[c](_contents.md)\n',
    })
    expect((await exportFolderHtml(fake, '', out)).contents).toBe(path.join(out, '_contents.html'))
    expect(await readFile(path.join(out, '_contents 2.html'), 'utf8')).toContain('contents note')
    expect(await readFile(path.join(out, 'links.html'), 'utf8')).toContain('href="_contents%202.html"')
    expect(await readFile(path.join(out, '_contents.html'), 'utf8')).toContain('<a href="_contents%202.html">')
  })

  it('reserves the listing name with the folder prefix in a folder export', async () => {
    const fake = fakeVault({
      'work/index.md': '# Home\n',
      'work/_contents.md': 'contents note\n',
      'work/links.md': '[c](_contents.md)\n',
    })
    expect((await exportFolderHtml(fake, 'work', out)).contents).toBe(path.join(out, '_contents.html'))
    expect(await readFile(path.join(out, '_contents 2.html'), 'utf8')).toContain('contents note')
    expect(await readFile(path.join(out, 'links.html'), 'utf8')).toContain('href="_contents%202.html"')
  })

  it('treats an upper-case INDEX.MD as the folder index: listing at _contents.html, the note keeps its page', async () => {
    expect((await exportFolderHtml(fakeVault({ 'INDEX.MD': '# Home\n', 'b.md': 'b\n' }), '', out)).contents).toBe(
      path.join(out, '_contents.html'),
    )
    expect(await readFile(path.join(out, 'INDEX.html'), 'utf8')).toContain('Home')
  })

  it('numbers the listing when a vault folder is named index.html', async () => {
    const fake = fakeVault({ 'index.html/b.md': '# B\n', 'c.md': '# C\n' })
    expect((await exportFolderHtml(fake, '', out)).contents).toBe(path.join(out, 'index 2.html'))
    expect(await readFile(path.join(out, 'index 2.html'), 'utf8')).toContain('<a href="index.html/b.html">')
    expect(await readFile(path.join(out, 'index.html/b.html'), 'utf8')).toContain('<title>index.html/b.md</title>')
  })

  it('numbers a note page that would clash with a vault folder named <stem>.html', async () => {
    const fake = fakeVault({ 'a.md': '# A\n', 'a.html/b.md': '# B\n', 'links.md': '[a](a.md) [b](a.html/b.md)\n' })
    await exportFolderHtml(fake, '', out)
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain('<title>a.md</title>')
    expect(await readFile(path.join(out, 'a.html/b.html'), 'utf8')).toContain('<title>a.html/b.md</title>')
    const links = await readFile(path.join(out, 'links.html'), 'utf8')
    expect(links).toContain('href="a%202.html"')
    expect(links).toContain('href="a.html/b.html"')
  })

  it('gives notes differing only in name case or normalization distinct pages', async () => {
    const fake = fakeVault({
      'A.md': 'upper\n',
      'a.md': 'lower [u](A.md)\n',
      'Caf\u00e9.md': 'nfc\n',
      'Cafe\u0301.md': 'nfd\n',
    })
    await exportFolderHtml(fake, '', out)
    expect(await readFile(path.join(out, 'A.html'), 'utf8')).toContain('upper')
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain('lower')
    expect(await readFile(path.join(out, 'a 2.html'), 'utf8')).toContain('href="A.html"')
    expect(await readFile(path.join(out, 'Caf\u00e9.html'), 'utf8')).toContain('nfc')
    expect(await readFile(path.join(out, 'Cafe\u0301 2.html'), 'utf8')).toContain('nfd')
  })

  it('exports markdown with its assets folder renamed after the file', async () => {
    const target = path.join(out, 'Renamed.md')
    await exportNoteMarkdown(vault, 'work/todo.md', target)
    const text = await readFile(target, 'utf8')
    expect(text).toContain('![shot](./Renamed.assets/a.png)')
    expect(text).toContain('title: Todo')
    expect((await stat(path.join(out, 'Renamed.assets/a.png'))).size).toBe(4)
  })

  it('takes an upper-case .MD off the exported file stem for its assets folder', async () => {
    const target = path.join(out, 'Renamed.MD')
    await exportNoteMarkdown(vault, 'work/todo.md', target)
    expect(await readFile(target, 'utf8')).toContain('![shot](./Renamed.assets/a.png)')
    expect((await stat(path.join(out, 'Renamed.assets/a.png'))).size).toBe(4)
  })

  it('exports an .mdx note as HTML with MDX syntax handled as plain Markdown', async () => {
    await put('doc.mdx', MDX_SOURCE)
    await vault.refresh()
    const page = await noteToHtml(vault, 'doc.mdx')
    expect(page).toContain(MDX_HTML)
    expect(page.toLowerCase()).not.toContain('<callout')
    expect(page).not.toContain('<script')
  })

  it('exports an .mdx note as markdown with its assets, as for .md', async () => {
    await put('doc.mdx', '<Callout>hi</Callout>\n\n![a](./doc.assets/a.png)\n')
    await put('doc.assets/a.png', 'png')
    await vault.refresh()
    await exportNoteMarkdown(vault, 'doc.mdx', path.join(out, 'Copy.mdx'))
    expect(await readFile(path.join(out, 'Copy.mdx'), 'utf8')).toBe(
      '<Callout>hi</Callout>\n\n![a](./Copy.assets/a.png)\n',
    )
    expect(await readFile(path.join(out, 'Copy.assets/a.png'), 'utf8')).toBe('png')
  })
})
