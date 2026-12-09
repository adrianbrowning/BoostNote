import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState, type Extension, type Range, type StateCommand } from '@codemirror/state'
import type { Decoration, DecorationSet } from '@codemirror/view'
import { vi } from 'vitest'

import { createLivePreviewEditor } from '../../src/editor/index.ts'
import { markdownSupport } from '../../src/editor/language.ts'
import { buildPreviewWidgets } from '../../src/editor/live-preview/blocks.ts'
import { buildMarkerDecorations } from '../../src/editor/live-preview/markers.ts'

/**
 * A markdown state. In `doc`, `‸` marks the cursor and `«…»` a selection (default: cursor at the end).
 * Pipes are table syntax, so they can't be the marker.
 *
 * Large docs: this parses with `ensureSyntaxTree` and a 5000 ms budget, so a large doc is only partly parsed.
 * A test with a large doc must use `mountEditor` plus `forceParsing` (example: the large-note test in
 * `tests/editor/html-offlist-prose.test.ts`).
 */
export function markdownState(docWithCursor: string, extensions: Extension = []): EditorState {
  const anchor = docWithCursor.search(/[‸«]/)
  const doc = docWithCursor.replace(/[‸«»]/g, '')
  const head = docWithCursor.includes('»') ? docWithCursor.indexOf('»') - 1 : anchor
  const state = EditorState.create({
    doc,
    selection: anchor < 0 ? EditorSelection.cursor(doc.length) : EditorSelection.range(anchor, head),
    extensions: [markdownSupport(), extensions],
  })
  ensureSyntaxTree(state, state.doc.length, 5000)
  return state
}

/** The source texts that `buildMarkerDecorations` hides in `doc` (see `markdownState`). */
export function hidden(doc: string): string[] {
  const state = markdownState(doc)
  return hiddenTexts(state, buildMarkerDecorations(state))
}

/** The widgets `buildPreviewWidgets` builds for `doc` (see `markdownState`): each widget, block or not, and its source.
 * Like `markdownState` it parses only part of a large doc (`ensureSyntaxTree`, 5000 ms budget); large-doc tests
 * must use `mountEditor` plus `forceParsing`. */
export function widgets(doc: string, extensions: Extension = []): { widget: unknown; block: boolean; text: string }[] {
  const state = markdownState(doc, extensions)
  return decorationList(buildPreviewWidgets(state)).map((range) => ({
    widget: range.value.spec.widget as unknown,
    block: range.value.spec.block === true,
    text: state.sliceDoc(range.from, range.to),
  }))
}

/**
 * Mounts a live preview editor on `doc` in a new element of the page, with test host callbacks (`asset:` URLs, a
 * `note.assets/` save) that `overrides` can replace. The caller destroys the editor.
 */
export function mountEditor(doc: string, overrides: Partial<Parameters<typeof createLivePreviewEditor>[0]> = {}) {
  const parent = document.createElement('div')
  document.body.append(parent)
  const onChange = vi.fn()
  const editor = createLivePreviewEditor({
    parent,
    doc,
    theme: 'light',
    onChange,
    resolveAssetUrl: (relPath) => `asset:${relPath}`,
    saveAsset: async (file) => `./note.assets/${file.name}`,
    assetPlace: () => 'note.md',
    onOpenLink: vi.fn(),
    ...overrides,
  })
  return { editor, parent, onChange }
}

/** The document with `‸` at the main cursor, or `«…»` around a non-empty main selection. */
export function docWithSelection(state: EditorState): string {
  const { from, to } = state.selection.main
  const doc = state.doc.toString()
  if (from === to) return `${doc.slice(0, from)}‸${doc.slice(from)}`
  return `${doc.slice(0, from)}«${doc.slice(from, to)}»${doc.slice(to)}`
}

/** Source text covered by replace decorations without a widget (hidden markers). */
export function hiddenTexts(state: EditorState, decorations: readonly Range<Decoration>[]): string[] {
  return decorations
    .filter((range) => range.value.point && range.from < range.to && !range.value.spec.widget)
    .map((range) => state.sliceDoc(range.from, range.to))
}

export function decorationList(set: DecorationSet): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = []
  set.between(0, Number.MAX_SAFE_INTEGER, (from, to, value) => {
    ranges.push(value.range(from, to))
  })
  return ranges
}

/** Runs a state command and returns the resulting state (or `undefined` if the command declined). */
export function runCommand(state: EditorState, command: StateCommand): EditorState | undefined {
  let next: EditorState | undefined
  const handled = command({ state, dispatch: (tr) => (next = tr.state) })
  return handled ? (next ?? state) : undefined
}

/**
 * `ratio()`, measured again while it is at or over `bound` (three tries in all), and the lowest of the tries. On a busy
 * CI runner a timing ratio of fast work can come out over its bound now and then (ubuntu-latest: 7 of 416 growth
 * ratios on a first try, every one under the bound on the next), while work that really grows comes out over it on
 * every try.
 */
export function lowestRatio(ratio: () => number, bound: number): number {
  let lowest = ratio()
  for (let tries = 1; tries < 3 && lowest >= bound; tries++) lowest = Math.min(lowest, ratio())
  return lowest
}

/**
 * How many times longer `timed` takes on `setup(4 * n)` than on `setup(n)`: linear work gives about 4,
 * quadratic about 16. `setup` runs outside the timing and afresh for every run, so nothing cached by an
 * earlier run is timed; each size takes the best of seven runs, after one warm-up run, and a ratio of 8 or more
 * (the bound the growth tests assert) is measured again (`lowestRatio`), so runner noise does not push linear work over
 * the bound.
 */
export function growthRatio<T>(setup: (n: number) => T, timed: (input: T) => void, n: number): number {
  const best = (size: number) => {
    let min = Number.POSITIVE_INFINITY
    for (let run = 0; run < 7; run++) {
      const input = setup(size)
      const start = performance.now()
      timed(input)
      min = Math.min(min, performance.now() - start)
    }
    return min
  }
  timed(setup(n))
  return lowestRatio(() => best(4 * n) / best(n), 8)
}
