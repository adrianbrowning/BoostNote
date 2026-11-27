// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":true,"suppressInsecureJavaScriptEnvironmentWarning":true}}
// happy-dom runs inline handlers and `javascript:` links only with JavaScript evaluation on, so this file
// turns it on; it loads no images, so the test fires the `error` event itself.
import { afterEach, expect, it } from 'vitest'

import { sanitizeHtmlFragment } from '../../src/editor/render/sanitize.ts'

const scope = globalThis as { pwned?: unknown }

afterEach(() => {
  document.body.replaceChildren()
  delete scope.pwned
})

it('runs no handler or javascript: link of the input once in the document', () => {
  document.body.append(
    sanitizeHtmlFragment('<img src=x onerror="globalThis.pwned=1"><a href="javascript:globalThis.pwned=1">x</a>'),
  )
  document.querySelector('img')?.dispatchEvent(new Event('error'))
  document.querySelector('a')?.click()
  expect(scope.pwned).toBeUndefined()
  expect(document.body.innerHTML).toBe('<img src="x"><a>x</a>')
})
