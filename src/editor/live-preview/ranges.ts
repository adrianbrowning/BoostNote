/** A range of the document, from `from` up to `to`. */
export interface DocRange {
  from: number
  to: number
}

/**
 * For nodes met in document order (as a tree walk enters them): the range of `ranges` (in order, not overlapping)
 * that holds the node, or `undefined`. The first call finds its place by binary search and each call moves past the
 * ranges that end at or before the node, so one walk reads `ranges` once.
 */
export function rangeHolding<R extends DocRange>(ranges: readonly R[]): (node: DocRange) => R | undefined {
  let next = -1
  return (node) => {
    if (next < 0) {
      let high = ranges.length
      next = 0
      while (next < high) {
        const middle = (next + high) >> 1
        if ((ranges[middle] as R).to <= node.from) next = middle + 1
        else high = middle
      }
    }
    while ((ranges[next]?.to ?? Infinity) <= node.from) next++
    const range = ranges[next]
    return range && range.from <= node.from && node.to <= range.to ? range : undefined
  }
}
