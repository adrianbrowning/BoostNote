// @vitest-environment happy-dom
import sanitizeHtml from 'sanitize-html'
import { describe, expect, it } from 'vitest'

import { sanitizeHtmlFragment } from '../../src/editor/render/sanitize.ts'
import { sanitizeOptions } from '../../src/markdown/render.ts'

/** The fragment serialized as HTML. */
function serialize(fragment: DocumentFragment): string {
  const box = document.createElement('div')
  box.append(fragment)
  return box.innerHTML
}

const clean = (html: string) => serialize(sanitizeHtmlFragment(html))

describe('sanitizeHtmlFragment tags', () => {
  it('returns a DocumentFragment', () => {
    expect(sanitizeHtmlFragment('<p>a</p>')).toBeInstanceOf(DocumentFragment)
  })

  it('never assigns the input HTML to innerHTML of a connected element', () => {
    const html = '<img src=x onerror="globalThis.pwned=1"><script>globalThis.pwned=1</script><p>a</p>'
    const connected: { connected: boolean; tag: string }[] = []
    // happy-dom and browsers may define the setter on Element and again on HTMLTemplateElement.
    const owners = [Element.prototype, HTMLElement.prototype, HTMLTemplateElement.prototype].filter((owner) =>
      Object.hasOwn(owner, 'innerHTML'),
    )
    const originals = owners.map((owner) => Object.getOwnPropertyDescriptor(owner, 'innerHTML') as PropertyDescriptor)
    owners.forEach((owner, i) => {
      const original = originals[i] as PropertyDescriptor
      Object.defineProperty(owner, 'innerHTML', {
        ...original,
        set(this: Element, value: string) {
          if (value === html) connected.push({ connected: this.isConnected, tag: this.localName })
          original.set?.call(this, value)
        },
      })
    })
    try {
      sanitizeHtmlFragment(html)
    } finally {
      owners.forEach((owner, i) => {
        Object.defineProperty(owner, 'innerHTML', originals[i] as PropertyDescriptor)
      })
    }
    expect(connected).toEqual([{ connected: false, tag: 'template' }])
  })

  it('stops re-sanitizing iframe text after 8 nested levels and keeps the rest as text', () => {
    const nest = (levels: number) => {
      let html = '<b>x</b>'
      for (let i = 0; i < levels; i++) {
        html = `<iframe>${html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</iframe>`
      }
      return html
    }
    expect([clean(nest(8)), clean(nest(9))]).toEqual(['<b>x</b>', '&lt;b&gt;x&lt;/b&gt;'])
  })

  it.each([
    ['<script>alert(1)</script>after', 'after'],
    ['<style>p { color: red }</style>after', 'after'],
    ['<iframe src="https://e.com"></iframe>after', 'after'],
    ['<object data="x.swf">fallback</object>', 'fallback'],
    ['<embed src="x.swf">after', 'after'],
    ['<form action="https://e.com"><b>in</b></form>', '<b>in</b>'],
    ['<svg><circle r="1"></circle>t</svg>', 't'],
    ['<math><mi>x</mi></math>', 'x'],
    ['<blink>text</blink>', 'text'],
    ['<template><b>t</b> text<script>x</script></template>', '<b>t</b> text'],
    ['<svg><template><b>t</b></template></svg>', '<b>t</b>'],
    ['<math><template>t</template></math>', 't'],
    ['<xmp><img src=x onerror=alert(1)></xmp>after', 'after'],
    ['<details open><summary>S</summary>D</details>', '<details open=""><summary>S</summary>D</details>'],
  ])('%s → %s', (input, output) => {
    expect(clean(input)).toBe(output)
  })
})

describe('sanitizeHtmlFragment attributes', () => {
  it.each([
    ['<b onclick="alert(1)">x</b>', '<b>x</b>'],
    ['<img src="x.png" onerror="alert(1)">', '<img src="x.png">'],
    ['<div style="color:red">x</div>', '<div>x</div>'],
    [
      '<table><tbody><tr><th style="text-align:center">h</th><td style="color:red">d</td></tr></tbody></table>',
      '<table><tbody><tr><th style="text-align:center">h</th><td>d</td></tr></tbody></table>',
    ],
    ['<sup class="footnote-ref">1</sup>', '<sup class="footnote-ref">1</sup>'],
    ['<span class="evil">s</span>', '<span>s</span>'],
    ['<span class="evil language-js">s</span>', '<span class="language-js">s</span>'],
    ['<a href="" title="">x</a>', '<a>x</a>'],
    ['<img src="x.png" alt="">', '<img src="x.png" alt="">'],
    [
      '<table><tbody><tr><th style="text-align: center !important">h</th><td style="text-align:left; color:red">d</td></tr></tbody></table>',
      '<table><tbody><tr><th style="text-align:center !important">h</th><td style="text-align:left">d</td></tr></tbody></table>',
    ],
    [
      '<table><tbody><tr><th style="text-align:/*x*/center">h</th></tr></tbody></table>',
      '<table><tbody><tr><th style="text-align:center">h</th></tr></tbody></table>',
    ],
    [
      '<table><tbody><tr><th style="text-align:cen/*x*/ter">h</th></tr></tbody></table>',
      '<table><tbody><tr><th>h</th></tr></tbody></table>',
    ],
    [
      '<table><tbody><tr><th style="text-align:center;}">h</th></tr></tbody></table>',
      '<table><tbody><tr><th>h</th></tr></tbody></table>',
    ],
  ])('%s → %s', (input, output) => {
    expect(clean(input)).toBe(output)
  })

  it('keeps a long whitespace run in a style fast', () => {
    const start = performance.now()
    clean(`<table><tbody><tr><td style="text-align:a${' '.repeat(60_000)}b">d</td></tr></tbody></table>`)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('prefixes ids and the fragments of # links with idPrefix', () => {
    const html =
      '<h2 id="boostnote">t</h2><a href="#boostnote" id="x">a</a><a href="#">top</a><a href="other.md#y">o</a>'
    expect(serialize(sanitizeHtmlFragment(html, { idPrefix: 'user-content-' }))).toBe(
      '<h2 id="user-content-boostnote">t</h2><a href="#user-content-boostnote" id="user-content-x">a</a>' +
        '<a href="#">top</a><a href="other.md#y">o</a>',
    )
  })
})

describe('sanitizeHtmlFragment URLs', () => {
  it.each([
    '<a href="javascript:alert(1)">x</a>',
    '<a href="jav&#x61;script:alert(1)">x</a>',
    '<a href=" javascript:alert(1)">x</a>',
    '<a href="&#x01;javascript:alert(1)">x</a>',
    '<a href="java\tscript:alert(1)">x</a>',
    '<a href="JavaScript:alert(1)">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<a href="//evil.example">x</a>',
    '<a href="\\\\evil.example">x</a>',
    '<a href="java<!-- -->script:alert(1)">x</a>',
  ])('removes the href of %s', (input) => {
    expect(clean(input)).toBe('<a>x</a>')
  })

  it.each([
    ['<a href="https://e.com/x">x</a>', '<a href="https://e.com/x">x</a>'],
    ['<a href="mailto:a@e.com">x</a>', '<a href="mailto:a@e.com">x</a>'],
    ['<a href="other.md#x">x</a>', '<a href="other.md#x">x</a>'],
    ['<a href="#fn1">x</a>', '<a href="#fn1">x</a>'],
    ['<img src="data:image/png;base64,AA">', '<img src="data:image/png;base64,AA">'],
    ['<img src="javascript:alert(1)">', '<img>'],
    ['<img src="//evil.example/x.png">', '<img>'],
  ])('%s → %s', (input, output) => {
    expect(clean(input)).toBe(output)
  })

  it('checks an href full of <!-- --> comments fast', () => {
    const start = performance.now()
    expect(clean(`<a href="javascript:${'<!---->'.repeat(100_000)}">x</a>`)).toBe('<a>x</a>')
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('sanitizeHtmlFragment inputs', () => {
  it.each([
    ['<input type="text" value="x">after', 'after'],
    ['<input>after', 'after'],
    ['<input type="checkbox">', '<input type="checkbox" disabled="">'],
    ['<input type="checkbox" checked>', '<input type="checkbox" checked="" disabled="">'],
    ['<input disabled type="checkbox">', '<input disabled="" type="checkbox">'],
  ])('%s → %s', (input, output) => {
    expect(clean(input)).toBe(output)
  })
})

describe('sanitizeHtmlFragment hooks', () => {
  const run = (html: string) => {
    const seen: string[] = []
    const fragment = sanitizeHtmlFragment(html, {
      image: (src) => {
        seen.push(`image ${src}`)
        return `asset:${src}`
      },
      link: (href) => {
        seen.push(`link ${href}`)
        return `note:${href}`
      },
    })
    return { seen, html: serialize(fragment) }
  }

  it('rewrites a relative img src and a relative a href through the hooks', () => {
    expect(run('<img src="./my note.assets/a.png"><a href="../other.md#x">o</a>')).toEqual({
      seen: ['image ./my note.assets/a.png', 'link ../other.md#x'],
      html: '<img src="asset:./my note.assets/a.png"><a href="note:../other.md#x">o</a>',
    })
  })

  it('keeps an absolute src or href away from the hooks', () => {
    expect(run('<img src="https://e.com/a.png"><a href="https://e.com/x">o</a>')).toEqual({
      seen: [],
      html: '<img src="https://e.com/a.png"><a href="https://e.com/x">o</a>',
    })
  })

  it('keeps the value when a hook returns undefined', () => {
    const html = serialize(sanitizeHtmlFragment('<img src="a.png">', { image: () => undefined }))
    expect(html).toBe('<img src="a.png">')
  })
})

/** Hostile inputs (tags, attributes, URL schemes, inputs) and GFM-shaped HTML as markdown-it emits it, run through both sanitizers. */
const CORPUS = [
  '<script>alert(1)</script>after',
  '<style>p { color: red }</style>after',
  '<iframe src="https://e.com"></iframe>after',
  '<iframe src="https://e.com"><b>fallback</b> <script>alert(1)</script></iframe>',
  '<template><b>t</b> text<script>x</script></template>',
  '<svg><template><b>t</b></template></svg>',
  '<math><template>t</template></math>',
  '<object data="x.swf">fallback</object>',
  '<embed src="x.swf">after',
  '<form action="https://e.com"><b>in</b></form>',
  '<svg><circle r="1"></circle>t</svg>',
  '<svg><style>circle { fill: red }</style></svg>',
  '<math><mi>x</mi></math>',
  '<input type="text" value="x">',
  '<input>after',
  '<input type="checkbox" checked>',
  '<input disabled type="checkbox">',
  '<input type="checkbox">',
  '<input type="checkbox" checked disabled>',
  '<b onclick="alert(1)">x</b>',
  '<img src="x.png" onerror="alert(1)">',
  '<div style="color:red">x</div>',
  '<table><tbody><tr><th style="text-align:center">h</th><td style="color:red">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align: center !important">h</th><td style="text-align:left; color:red">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align:/*x*/center">h</th><td style="text-align:center/*x*/">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align:cen/*x*/ter">h</th><td style="/*x*/text-align:right">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align:center;}">h</th><td style="text-align:center{}">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align:center/*">h</th><td style="text-align:center;x">d</td></tr></tbody></table>',
  '<table><tbody><tr><th style="text-align:center;/*;color:red}*/">h</th></tr></tbody></table>',
  '<a href="javascript:alert(1)">x</a>',
  '<a href="jav&#x61;script:alert(1)">x</a>',
  '<a href=" javascript:alert(1)">x</a>',
  '<a href="&#x01;javascript:alert(1)">x</a>',
  '<a href="vbscript:msgbox(1)">x</a>',
  '<a href="data:text/html,x">x</a>',
  '<a href="data:text/html,<script>alert(1)</script>">x</a>',
  '<a href="java\tscript:alert(1)">x</a>',
  '<a href="JavaScript:alert(1)">x</a>',
  '<a href="\\\\evil.example">x</a>',
  '<a href="java<!-- -->script:alert(1)">x</a>',
  '<a href="java<!--script:alert(1)">x</a>',
  '<a href="java<!<!---->--script:x-->script:alert(1)">x</a>',
  '<a href="ja<!---->va<!-- a -->script:alert(1)">x</a>',
  '<a href="https://e.com/x">x</a>',
  '<a href="#fn1">x</a>',
  '<img src="//evil.example/x.png">',
  '<sup class="footnote-ref">1</sup>',
  '<a href="//evil.example">x</a>',
  '<img src="data:image/png;base64,AA">',
  '<img src="javascript:alert(1)">',
  '<details open><summary>S</summary>D</details>',
  '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>',
  '<span class="evil">s</span>',
  '<span class="evil language-js">s</span>',
  '<blink>text</blink>',
  '<textarea><b>t</b></textarea><select><option>o</option></select>after',
  '<xmp><img src=x onerror=alert(1)></xmp>after',
  '<a href="" title="">x</a><img src="a.png" alt="">',
  '<h1 id="hello-world">Hello, World</h1>\n<h2 id="next">Next</h2>\n',
  '<table>\n<thead>\n<tr>\n<th style="text-align:left">a</th>\n<th style="text-align:right">b</th>\n</tr>\n</thead>\n' +
    '<tbody>\n<tr>\n<td style="text-align:left">1</td>\n<td style="text-align:right">2</td>\n</tr>\n</tbody>\n</table>\n',
  '<ul class="contains-task-list">\n<li class="task-list-item"><input class="task-list-item-checkbox" checked="" ' +
    'disabled="" type="checkbox"> done</li>\n</ul>\n',
  '<ol start="3">\n<li>a\n<ul>\n<li>b</li>\n</ul>\n</li>\n</ol>\n',
  '<p><a href="https://e.com" title="t">link</a> <a href="other.md#x">note</a> <a href="mailto:a@e.com">mail</a></p>\n',
  '<p><img src="https://e.com/a.png" alt="a" title="t" width="10" height="20"> <img src="a.assets/b.png" alt="b"></p>\n',
  '<pre class="code-block"><code class="language-js">const a = 1 &lt; 2\n</code></pre>\n',
  '<p><del>gone</del> <ins>new</ins> <code>x</code> <em>e</em> <strong>s</strong></p>\n',
]

/** `html` as the browser parses and serializes it. */
function normalize(html: string): string {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.innerHTML
}

describe('sanitizeHtmlFragment parity with the export sanitizer', () => {
  it.each(CORPUS)('%s', (input) => {
    expect(clean(input)).toBe(normalize(sanitizeHtml(input, sanitizeOptions())))
  })
})
