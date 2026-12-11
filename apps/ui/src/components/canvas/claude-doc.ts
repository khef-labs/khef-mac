import tokens from '../../styles/tokens.css?raw'
import documentStyles from './claude-doc.css?raw'

/** Presentation only: the memory's exported HTML remains untouched. */
export function prepareClaudeDoc(content: string, nonce: string): string {
  const doc = new DOMParser().parseFromString(content, 'text/html')
  doc.documentElement.dataset.khefClaudeDoc = ''
  const style = doc.createElement('style')
  style.dataset.khefClaudeDoc = ''
  style.textContent = `${tokens}\n${documentStyles}`
  doc.head.append(style)
  for (const table of Array.from(doc.querySelectorAll('table'))) {
    const wrapper = doc.createElement('div')
    wrapper.className = 'khef-doc-table'
    table.replaceWith(wrapper)
    wrapper.append(table)
  }
  const bridge = doc.createElement('script')
  bridge.textContent = `window.addEventListener('message', function(event) {
    if (event.source !== parent || event.data?.type !== 'khef-canvas-theme' || event.data.nonce !== ${JSON.stringify(nonce)}) return;
    if (event.data.theme === 'light' || event.data.theme === 'dark') document.documentElement.setAttribute('data-theme', event.data.theme);
    else if (event.data.theme === null) document.documentElement.removeAttribute('data-theme');
  });`
  doc.body.append(bridge)
  return `<!doctype html>${doc.documentElement.outerHTML}`
}
