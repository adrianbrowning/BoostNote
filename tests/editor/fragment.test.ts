// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'

import { renderMarkdownFragment } from '../../src/editor/render/fragment.ts'
import { renderMarkdown } from '../../src/markdown/render.ts'

/** The fragment serialized as HTML. */
function serialize(fragment: DocumentFragment): string {
  const box = document.createElement('div')
  box.append(fragment)
  return box.innerHTML
}

/** `html` as the browser parses and serializes it. */
function normalize(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.innerHTML
}

const fragment = (source: string, options: Partial<Parameters<typeof renderMarkdownFragment>[1]> = {}) =>
  serialize(renderMarkdownFragment(source, { resolveAssetUrl: (path) => `asset://${path}`, ...options }))

const CORPUS = [
  '<details>\n<summary>More</summary>\n\n## Inside\n\n**bold** text\n\n- one\n- two\n\n[link](https://e.com)\n\n</details>\n',
  '- [ ] todo\n- [x] done\n',
  '| a | b | c |\n|:-|:-:|-:|\n| 1 | 2 | 3 |\n',
  'inline $x^2$ math\n',
  'a $$x^2$$ b\n',
  '$$\n\\int_0^1 x\\,dx\n$$\n',
  '```math\nx^2\n```\n',
  'see[^1]\n\n[^1]: the note\n',
  'visit https://example.com today\n',
  '<div onclick="alert(1)">hi<script>alert(1)</script></div>\n',
]

describe('renderMarkdownFragment parity with renderMarkdown', () => {
  it.each(CORPUS)('%s', async (source) => {
    expect(fragment(source)).toBe(normalize((await renderMarkdown(source)).html))
  })
})

describe('renderMarkdownFragment', () => {
  it('returns a DocumentFragment', () => {
    expect(renderMarkdownFragment('a', { resolveAssetUrl: (path) => path })).toBeInstanceOf(DocumentFragment)
  })

  it('renders fenced code, mermaid included, as escaped text without highlight spans', () => {
    expect([
      fragment('```js\nconst a = 1 < 2\n```\n'),
      fragment('```mermaid\ngraph TD\n  A --> B\n```\n'),
      fragment('```html\n<b>x</b><script>alert(1)</script>\n```\n'),
      fragment('```\na < b\n```\n'),
    ]).toEqual([
      '<pre class="code-block"><code class="language-js">const a = 1 &lt; 2\n</code></pre>\n',
      '<pre class="code-block"><code class="language-mermaid">graph TD\n  A --&gt; B\n</code></pre>\n',
      '<pre class="code-block"><code class="language-html">&lt;b&gt;x&lt;/b&gt;&lt;script&gt;alert(1)&lt;/script&gt;\n</code></pre>\n',
      '<pre class="code-block"><code>a &lt; b\n</code></pre>\n',
    ])
  })

  it('resolves a relative image src, keeps an https src and removes a javascript: src', () => {
    expect(fragment('![a](images/a.png) ![b](https://e.com/b.png) <img src="javascript:alert(1)" alt="c">\n')).toBe(
      '<p><img src="asset://images/a.png" alt="a"> <img src="https://e.com/b.png" alt="b"> <img alt="c"></p>\n',
    )
  })

  it('keeps a relative link href as written and removes a javascript: href', () => {
    expect(fragment('[x](other.md#x) <a href="javascript:alert(1)">y</a>\n')).toBe(
      '<p><a href="other.md#x">x</a> <a>y</a></p>\n',
    )
  })

  it('renders a footnote reference without its definition as literal text', () => {
    expect(fragment('see[^missing]\n')).toBe('<p>see[^missing]</p>\n')
  })

  it('prefixes ids and # links with idPrefix', () => {
    expect(fragment('# Title\n\nsee[^1]\n\n[^1]: the note\n', { idPrefix: 'user-content-' })).toBe(
      normalize(
        '<h1 id="user-content-title">Title</h1>\n<p>see<sup class="footnote-ref"><a href="#user-content-fn1" id="user-content-fnref1">[1]</a></sup></p>\n<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n<li id="user-content-fn1" class="footnote-item"><p>the note <a href="#user-content-fnref1" class="footnote-backref">↩︎</a></p>\n</li>\n</ol>\n</section>\n',
      ),
    )
  })

  it('renders inline content without a paragraph around it with the inline option', () => {
    expect(fragment('<kbd>Ctrl</kbd> and *x*', { inline: true })).toBe('<kbd>Ctrl</kbd> and <em>x</em>')
    expect(fragment('<kbd>Ctrl</kbd> and *x*')).toBe('<p><kbd>Ctrl</kbd> and <em>x</em></p>\n')
  })

  it('renders an inline footnote as its reference alone with the inline option', () => {
    expect(fragment('<span>^[note]</span>', { inline: true })).toBe(
      '<span><sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup></span>',
    )
  })
})
