/** Bounds of the selected text in the positioned content pane's scroll coordinates. */
export function selectionPosition(container: HTMLElement, range: Range) {
  const rect = range.getBoundingClientRect()
  const pane = container.getBoundingClientRect()
  const originY = pane.top + container.clientTop - container.scrollTop
  return {
    x: rect.left + rect.width / 2 - pane.left - container.clientLeft + container.scrollLeft,
    top: rect.top - originY,
    bottom: rect.bottom - originY,
  }
}
