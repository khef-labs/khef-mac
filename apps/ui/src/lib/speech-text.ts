/**
 * Read document content without modifying it. Keep this function self-contained:
 * CanvasViewer also installs its compiled source inside the sandboxed iframe.
 */
export function extractSpeechText(root: Element, rendered = false): string {
  const view = root.ownerDocument.defaultView
  const skip = new Set(['HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'NAV', 'AUDIO', 'VIDEO'])
  const controls = new Set(['button', 'toolbar', 'menubar', 'menu', 'navigation', 'combobox', 'slider', 'spinbutton', 'switch', 'tablist'])
  const blocks = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'ASIDE', 'BLOCKQUOTE', 'LI', 'DT', 'DD', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE'])
  const normalize = (text: string) => text.replace(/[ \t\r\f]+/g, ' ').replace(/ +\n|\n +/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const paragraph = (text: string) => {
    const value = normalize(text)
    return value ? `${value}${/[.!?:;]$/.test(value) ? '' : '.'}\n\n` : ''
  }
  const hidden = (element: Element): boolean => {
    if (element.hasAttribute('hidden') || element.hasAttribute('inert') || element.getAttribute('aria-hidden') === 'true') return true
    const style = rendered && view ? view.getComputedStyle(element) : (element as HTMLElement).style
    return !!style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || style.opacity === '0' || style.contentVisibility === 'hidden')
  }
  const children = (element: Element): string => Array.from(element.childNodes).map(read).filter(Boolean).join(' ')
  function read(node: Node): string {
    if (node.nodeType === 3) return node.textContent || ''
    if (node.nodeType !== 1) return ''
    const element = node as Element
    const tag = element.tagName.toUpperCase()
    if (skip.has(tag) || controls.has(element.getAttribute('role') || '') || hidden(element)) return ''
    if (tag === 'BR' || tag === 'HR') return '\n'
    if (tag === 'IMG' || tag === 'CANVAS' || (tag === 'SVG' && element.hasAttribute('aria-label'))) {
      return element.getAttribute('alt') || element.getAttribute('aria-label') || ''
    }
    if (tag === 'TABLE') {
      const table = element as HTMLTableElement
      let headers: string[] = []
      const occupiedUntil: number[] = []
      let previousWasHeader = false
      const output: string[] = []
      if (table.caption) output.push(paragraph(children(table.caption)))
      const rows = Array.from(table.rows)
      for (const [rowIndex, row] of rows.entries()) {
        const rowHidden = hidden(row) || !!(row.parentElement && hidden(row.parentElement))
        const cells = Array.from(row.cells)
        const isHeader = cells.length > 0 && cells.every(cell => cell.tagName === 'TH' && cell.scope !== 'row')
        if (isHeader && !previousWasHeader) headers = []
        let column = 0
        const values: string[] = []
        for (const cell of cells) {
          while ((occupiedUntil[column] || 0) > rowIndex) column++
          // A zero rowspan extends to the end of this row group. Spans cannot
          // occupy columns in another tbody/thead/tfoot.
          let groupEnd = rowIndex + 1
          while (groupEnd < rows.length && rows[groupEnd].parentElement === row.parentElement) groupEnd++
          const end = cell.rowSpan === 0 ? groupEnd : Math.min(rowIndex + cell.rowSpan, groupEnd)
          for (let i = column; i < column + cell.colSpan; i++) occupiedUntil[i] = end
          const labels = Array.from(new Set(headers.slice(column, column + cell.colSpan).filter(Boolean)))
          const value = rowHidden || hidden(cell) ? '' : normalize(children(cell)).replace(/\n+/g, ' ')
          if (isHeader) {
            for (let i = column; i < column + cell.colSpan; i++) {
              headers[i] = [headers[i], value].filter(Boolean).join(', ')
            }
          } else if (value) {
            values.push(labels.length ? `${labels.join(', ')}: ${value}` : value)
          }
          column += cell.colSpan
        }
        previousWasHeader = isHeader
        if (!isHeader && !rowHidden) output.push(paragraph(values.join('; ')))
      }
      return output.join('')
    }
    // Closed disclosures expose only their summary; expanded ones expose all text.
    if (tag === 'DETAILS' && !element.hasAttribute('open')) {
      const summary = Array.from(element.children).find(child => child.tagName === 'SUMMARY')
      return summary ? paragraph(children(summary)) : ''
    }
    const text = children(element)
    return blocks.has(tag) ? paragraph(text) : text
  }
  return normalize(read(root))
}

/** Inert parsing for HTML documents without a rendered canvas. */
export function htmlToSpeechText(html: string): string {
  const document = new DOMParser().parseFromString(html, 'text/html')
  return extractSpeechText(document.body)
}
