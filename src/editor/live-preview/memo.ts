import { syntaxTree } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import type { Tree } from '@lezer/common'

/**
 * `compute`, for a result that depends only on the document and its syntax tree, kept per tree with the document it
 * ran for: a selection-only transaction, or a second caller for the same state, gets the last result without a new
 * run.
 */
export function perTree<T>(compute: (state: EditorState) => T): (state: EditorState) => T {
  const cache = new WeakMap<Tree, { doc: Text; value: T }>()
  return (state) => {
    const tree = syntaxTree(state)
    const cached = cache.get(tree)
    if (cached?.doc === state.doc) return cached.value
    const value = compute(state)
    cache.set(tree, { doc: state.doc, value })
    return value
  }
}

/** `compute` kept per state, so every caller for one state (the state field and the marker plugin) shares one run. */
export function perState<T>(compute: (state: EditorState) => T): (state: EditorState) => T {
  const cache = new WeakMap<EditorState, T>()
  return (state) => {
    if (cache.has(state)) return cache.get(state) as T
    const value = compute(state)
    cache.set(state, value)
    return value
  }
}
