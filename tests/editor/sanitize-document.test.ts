// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":true,"suppressInsecureJavaScriptEnvironmentWarning":true}}
// happy-dom runs inline handlers and `javascript:` links only with JavaScript evaluation on, so this file
// turns it on; it loads no images, so the test fires the `error` event itself. It runs a `javascript:`
// link in a later animation frame, so the link test waits for happy-dom's pending tasks.
import { afterEach, expect, it } from 'vitest'

import { sanitizeHtmlFragment } from '../../src/editor/render/sanitize.ts'

const scope = globalThis as { pwned?: unknown }
// vitest's happy-dom environment puts happy-dom's `happyDOM` API on the window; lib.dom does not type it.
const { happyDOM } = globalThis as unknown as { happyDOM: { waitUntilComplete(): Promise<void> } }

afterEach(() => {
  document.body.replaceChildren()
  delete scope.pwned
})

it('runs no handler of the input once in the document', () => {
  document.body.append(sanitizeHtmlFragment('<img src=x onerror="globalThis.pwned=1">'))
  document.querySelector('img')?.dispatchEvent(new Event('error'))
  expect(scope.pwned).toBeUndefined()
  expect(document.body.innerHTML).toBe('<img src="x">')
})

it('runs no javascript: link of the input once in the document', async () => {
  document.body.append(sanitizeHtmlFragment('<a href="javascript:globalThis.pwned=1">x</a>'))
  document.querySelector('a')?.click()
  await happyDOM.waitUntilComplete()
  expect(scope.pwned).toBeUndefined()
  expect(document.body.innerHTML).toBe('<a>x</a>')
})
