import { expect, test } from '@playwright/test'
import { fileURLToPath } from 'node:url'

test('sanitized nested forms remain template-safe after reparsing and preserve safe SVG', async ({
  page,
}) => {
  await page.setContent('<main></main>')
  await page.addScriptTag({
    path: fileURLToPath(
      new URL('../node_modules/dompurify/dist/purify.js', import.meta.url),
    ),
  })
  const result = await page.evaluate(() => {
    const purify = (window as any).DOMPurify
    const clean = purify.sanitize(
      "<form><div>{</form><form>{constructor.constructor('alert(1)')()}</form>}",
      { SAFE_FOR_TEMPLATES: true },
    )
    const host = document.createElement('div')
    host.innerHTML = clean
    const svg = purify.sanitize(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 30"><text x="2" y="20">Diagram label</text><image onerror="alert(1)" /></svg>',
    )
    const figure = document.createElement('div')
    figure.innerHTML = svg
    return {
      text: host.textContent,
      svg: !!figure.querySelector('svg'),
      label: figure.querySelector('text')?.textContent,
      event: figure.querySelector('[onerror]') !== null,
    }
  })
  expect(result.text).not.toContain('{{')
  expect(result.svg).toBe(true)
  expect(result.label).toBe('Diagram label')
  expect(result.event).toBe(false)
})
