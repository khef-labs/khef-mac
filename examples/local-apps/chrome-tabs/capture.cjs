const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const exec = promisify(execFile)

// JXA uses Chrome's Apple Events dictionary. No activate, open, close, or URL setters.
const script = `
const chrome = Application('com.google.Chrome');
if (!chrome.running()) throw new Error('CHROME_NOT_RUNNING');
JSON.stringify(chrome.windows().map((window, wi) => ({
  index: wi + 1,
  tabs: window.tabs().map((tab, ti) => ({ index: ti + 1, title: tab.title(), url: tab.url() }))
})));`

class CaptureError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

function validateWindows(value) {
  if (!Array.isArray(value) || value.length > 500) throw new Error('Invalid Chrome window data')
  let count = 0
  return value.map((window, wi) => {
    if (!Array.isArray(window.tabs)) throw new Error('Invalid Chrome tab data')
    return { index: wi + 1, tabs: window.tabs.map((tab, ti) => {
      if (++count > 10000 || typeof tab.title !== 'string' || typeof tab.url !== 'string' || tab.title.length > 20000 || tab.url.length > 100000) throw new Error('Invalid Chrome tab data')
      return { id: `${wi + 1}:${ti + 1}`, index: ti + 1, title: tab.title, url: tab.url }
    }) }
  })
}

async function capture({ run = exec, platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new CaptureError('UNSUPPORTED_PLATFORM', 'Live capture requires macOS and Google Chrome.')
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 20000, maxBuffer: 8 * 1024 * 1024 })
    return validateWindows(JSON.parse(stdout))
  } catch (error) {
    // execFile's message includes the entire command, including our script and
    // every literal error marker. Only stderr contains script diagnostics.
    if (error.killed) throw new CaptureError('CAPTURE_TIMEOUT', 'Chrome did not respond within 20 seconds. Check for a pending macOS Automation prompt, then retry.')
    const diagnostics = typeof error.stderr === 'string' ? error.stderr : ''
    if (diagnostics.includes('CHROME_NOT_RUNNING')) throw new CaptureError('CHROME_NOT_RUNNING', 'Google Chrome is not running. Open Chrome yourself, then capture again.')
    if (/-1743|not authorized|not permitted|privilege violation/i.test(diagnostics)) throw new CaptureError('AUTOMATION_DENIED', 'macOS denied Automation access. In System Settings → Privacy & Security → Automation, allow the app hosting this Node process (usually Terminal or iTerm) to control Google Chrome, then retry. If managed by policy, contact your administrator.')
    // Do not leak browser data from process output into errors or logs.
    throw new CaptureError('CAPTURE_FAILED', 'Unable to read Chrome tabs. Check Chrome and any macOS Automation prompt, then retry.')
  }
}

function markdown(windows, selected, title) {
  const ids = new Set(selected)
  const escape = text => text.replace(/[\\`*_{}[\]<>#|]/g, '\\$&').replace(/[\r\n]/g, ' ')
  return `# ${escape(title)}\n\nCaptured from Google Chrome. Tabs were left open.\n` + windows.map(window => {
    const tabs = window.tabs.filter(tab => ids.has(tab.id))
    return tabs.length ? `\n## Window ${window.index}\n\n${tabs.map(tab => `- ${escape(tab.title || '(Untitled)')}\n  - URL: ${escape(tab.url)}`).join('\n')}\n` : ''
  }).join('')
}

module.exports = { capture, validateWindows, markdown, CaptureError }
