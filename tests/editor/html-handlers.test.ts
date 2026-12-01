// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":true,"suppressInsecureJavaScriptEnvironmentWarning":true}}
// happy-dom runs inline event handlers only with JavaScript evaluation on, so this file turns it on: a click on a
// rendered element with an `onclick` that survived sanitising would run it.
import { describe, expect, it } from 'vitest'

import { mountEditor } from './helpers.ts'

describe('inline HTML widget', () => {
  it('drops event handler attributes from a rendered span', () => {
    const scope = globalThis as { pwned?: unknown }
    const { editor, parent } = mountEditor('Click <span onclick="globalThis.pwned=1">x</span> here')
    try {
      const span = parent.querySelector<HTMLElement>('.cm-lp-inline-html span')
      expect(span?.textContent).toBe('x')
      expect(span?.hasAttribute('onclick')).toBe(false)
      span?.click()
      expect(scope.pwned).toBeUndefined()
    } finally {
      delete scope.pwned
      editor.destroy()
      parent.remove()
    }
  })
})

describe('HTML block widget', () => {
  it('drops event handler and style attributes from a rendered div', () => {
    const scope = globalThis as { pwned?: unknown }
    const { editor, parent } = mountEditor('<div onclick="globalThis.pwned=1" style="color:red">x</div>\n\nend')
    try {
      const div = parent.querySelector<HTMLElement>('.cm-lp-html-block div')
      expect(div?.textContent).toBe('x')
      expect(div?.hasAttribute('onclick')).toBe(false)
      expect(div?.hasAttribute('style')).toBe(false)
      div?.click()
      expect(scope.pwned).toBeUndefined()
    } finally {
      delete scope.pwned
      editor.destroy()
      parent.remove()
    }
  })
})
