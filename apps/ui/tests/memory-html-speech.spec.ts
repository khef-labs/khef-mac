import { expect, test, type Page } from '@playwright/test'

const ID = '00000000-0000-7000-8000-caa07ff807ff'

async function setup(page: Page, content: string, metadata: Record<string, string> = {}) {
  await page.addInitScript(() => {
    ;(window as any).__htmlSpeech = {texts:[] as string[],cancels:0}
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {configurable:true,value:class {
      constructor(public text: string) {}
    }})
    Object.defineProperty(window, 'speechSynthesis', {configurable:true,value:{
      getVoices: () => [{name:'Local test voice',voiceURI:'test',lang:'en-US',localService:true,default:true}],
      addEventListener() {}, removeEventListener() {}, pause() {}, resume() {},
      cancel() {(window as any).__htmlSpeech.cancels++},
      speak(utterance: SpeechSynthesisUtterance) {(window as any).__htmlSpeech.texts.push(utterance.text)},
    }})
  })
  const memory = {id:ID,project_id:null,handle:'html-speech',title:'HTML report',type:'widget',status:'draft',
    content,metadata,tags:[],created_at:'2026-11-19T00:00:00Z',updated_at:'2026-11-19T00:00:00Z'}
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === `/api/memories/${ID}`) return route.fulfill({json:{memory}})
    if (path === '/api/projects') return route.fulfill({json:{projects:[]}})
    if (path === '/api/agent-questions') return route.fulfill({json:{questions:[]}})
    if (path === '/api/mcp-servers/health') return route.fulfill({json:{assistants:[]}})
    if (path === '/api/collections') return route.fulfill({json:{collections:[]}})
    if (path.endsWith('/relations/graph')) return route.fulfill({json:{nodes:[],edges:[]}})
    if (path.endsWith('/comments')) return route.fulfill({json:{comments:[]}})
    return route.fulfill({json:{}})
  })
  await page.goto(`/memories/${ID}`)
  return page.frameLocator('iframe[title="Canvas content"]')
}

const spoken = (page: Page) => page.evaluate(() => (window as any).__htmlSpeech.texts.join('\n'))

test('styles explicitly marked Claude Docs, follows theme changes and still reads tables', async ({page}) => {
  await page.addInitScript(() => document.documentElement.setAttribute('data-theme','light'))
  const frame = await setup(page, '<h1>Internet Domains</h1><p>Domain names explained.</p><table><tr><th>Record</th><th>Purpose</th></tr><tr><td>A / AAAA</td><td>IP address</td></tr></table>', {'external-source-type':'claude-doc'})
  await expect(frame.locator('html')).toHaveCSS('background-color','rgb(255, 255, 255)')
  await expect(frame.locator('th').first()).toHaveCSS('border-top-style','solid')
  await expect(frame.locator('h1')).toHaveCSS('font-family', /Georgia/)
  await expect(frame.locator('body')).toHaveCSS('max-width','736px')
  await frame.locator('body').evaluate(() => {(window as any).__themeState = 'keep'})
  await page.evaluate(() => document.documentElement.setAttribute('data-theme','dark'))
  await expect(frame.locator('html')).toHaveCSS('background-color','rgb(15, 15, 15)')
  await expect(frame.locator('body')).toHaveCSS('color','rgb(245, 245, 245)')
  expect(await frame.locator('body').evaluate(() => (window as any).__themeState)).toBe('keep')
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect.poll(() => spoken(page)).toContain('Record: A / AAAA; Purpose: IP address.')
})

test('keeps Claude Doc tables usable at narrow widths and in fullscreen', async ({page}) => {
  await page.setViewportSize({width:390,height:844})
  const frame = await setup(page, '<h1>Internet Domains</h1><table><tr><th>Record</th><th>Purpose</th></tr><tr><td><code>'+'DNS'.repeat(70)+'</code></td><td>Address</td></tr></table>', {'external-source-type':'claude-doc'})
  await expect(frame.locator('.khef-doc-table')).toBeVisible()
  expect(await frame.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.getByRole('button',{name:'Fullscreen',exact:true}).click({force:true})
  await expect(page.getByRole('button',{name:'Exit fullscreen',exact:true})).toBeVisible()
  await expect(frame.locator('h1')).toHaveCSS('font-family',/Georgia/)
  expect(await frame.locator('body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('leaves ordinary artifact styling intact even with a Claude artifact source URL', async ({page}) => {
  const frame = await setup(page, '<style>body{background:rgb(11,22,33);color:rgb(222,223,224)}h1{font-family:monospace}</style><h1>Custom artifact</h1>', {'external-source-type':'claude-artifact','external-source-url':'https://claude.ai/artifact/example#tab.block'})
  await expect(frame.locator('body')).toHaveCSS('background-color','rgb(11, 22, 33)')
  await expect(frame.locator('h1')).toHaveCSS('font-family','monospace')
  await expect(frame.locator('style[data-khef-claude-doc]')).toHaveCount(0)
})

test('retains document presentation in slideshow mode', async ({page}) => {
  const initial = await setup(page, '<h1>Internet Domains</h1><p>Document slide</p>', {'external-source-type':'claude-doc'})
  await expect(initial.locator('h1')).toBeVisible()
  await page.keyboard.press('f')
  await page.getByRole('button',{name:'Enter',exact:true}).click()
  const dialog = page.getByRole('dialog',{name:'Slideshow'})
  const frame = dialog.frameLocator('iframe[title="Canvas content"]')
  await expect(frame.locator('h1')).toBeVisible()
  await expect(frame.locator('h1')).toHaveCSS('font-family',/Georgia/)
  await expect(frame.locator('body')).toHaveCSS('max-width','736px')
  expect(await frame.locator('body').evaluate(el => Number.parseFloat(getComputedStyle(el).marginLeft))).toBeGreaterThan(0)
})

for (const fixture of [
  {
    name: 'body row spans',
    table: '<tr><th>Team</th><th>Owner</th><th>Status</th></tr><tr><td rowspan="2">Payments</td><td>Ana</td><td>Green</td></tr><tr><td>Ben</td><td>Red</td></tr>',
    expected: 'Team: Payments; Owner: Ana; Status: Green.\n\nOwner: Ben; Status: Red.',
  },
  {
    name: 'header row and column spans',
    table: '<thead><tr><th rowspan="2">Team</th><th colspan="2">Delivery</th></tr><tr><th>Owner</th><th>Status</th></tr></thead><tbody><tr><td>Payments</td><td>Ana</td><td>Green</td></tr></tbody>',
    expected: 'Team: Payments; Delivery, Owner: Ana; Delivery, Status: Green.',
  },
  {
    name: 'zero row span, hidden rows, and row group boundaries',
    table: '<thead><tr><th>Team</th><th>Owner</th><th>Status</th></tr></thead><tbody><tr><td rowspan="0">Payments</td><td>Ana</td><td>Green</td></tr><tr hidden><td>SECRET</td><td>SECRET</td></tr><tr><td>Ben</td><td>Red</td></tr></tbody><tbody><tr><td>Search</td><td>Cam</td><td>Blue</td></tr></tbody>',
    expected: 'Team: Payments; Owner: Ana; Status: Green.\n\nOwner: Ben; Status: Red.\n\nTeam: Search; Owner: Cam; Status: Blue.',
  },
]) {
  test(`keeps spoken table labels aligned with ${fixture.name}`, async ({page}) => {
    const frame = await setup(page, `<html><body><table>${fixture.table}</table></body></html>`)
    await expect(frame.getByRole('table')).toBeVisible()
    await page.getByRole('button', {name:'Read aloud',exact:true}).click()
    await expect.poll(() => spoken(page)).toBe(fixture.expected)
  })
}

test('reads visible HTML content and table labels without source code or hidden text', async ({page}) => {
  const frame = await setup(page, `<!doctype html><html><head><title>HEAD SECRET</title>
    <style>.css-hidden {display:none} .transparent {opacity:0} body {color:rgb(11,22,33)}</style>
    <script>window.JAVASCRIPT_SECRET = true;</script></head><body>
    <h1>Payments report</h1><p><strong>41/63</strong> merchants use payment_rails. Text &amp; entities.</p>
    <p hidden>HIDDEN SECRET</p><p class="css-hidden">CSS SECRET</p>
    <p aria-hidden="true">ARIA SECRET</p><p class="transparent">TRANSPARENT SECRET</p>
    <button>CONTROL SECRET</button><input value="INPUT SECRET"><div role="button">ARIA CONTROL SECRET</div>
    <ul><li>First risk</li><li>Second risk</li></ul>
    <table><thead><tr><th>Workstream</th><th>Owner</th><th>Status</th></tr></thead>
    <tbody><tr><td>Ledger</td><td>Ana</td><td>On track</td></tr><tr hidden><td>HIDDEN ROW</td></tr></tbody></table>
    <details><summary>More detail</summary>COLLAPSED SECRET</details>
    </body></html>`)
  await expect(frame.getByRole('heading', {name:'Payments report'})).toBeVisible()
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect.poll(() => spoken(page)).toContain('Workstream: Ledger; Owner: Ana; Status: On track.')
  const text = await spoken(page)
  expect(text).toContain('41/63 merchants use payment_rails.')
  expect(text).toContain('Text & entities.')
  expect(text).toContain('First risk.\n\nSecond risk.')
  expect(text).toContain('More detail.')
  expect(text).not.toMatch(/SECRET|rgb|<[^>]+>|COLLAPSED/)
  await expect(frame.getByRole('heading', {name:'Payments report'})).toBeVisible()
})

test('reads the current interactive view when playback starts', async ({page}) => {
  const frame = await setup(page, `<html><body><button onclick="document.getElementById('old').hidden=true;document.getElementById('new').hidden=false">Switch view</button>
    <section id="old"><h1>Original view</h1><p>Old result</p></section>
    <section id="new" hidden><h1>Current view</h1><p id="result"></p></section>
    <script>document.getElementById('result').textContent = 'Dynamic result: 72 percent';</script>
    </body></html>`)
  await expect(frame.getByRole('heading', {name:'Original view'})).toBeVisible()
  await frame.getByRole('button', {name:'Switch view'}).click()
  await expect(frame.getByRole('heading', {name:'Current view'})).toBeVisible()
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect.poll(() => spoken(page)).toContain('Dynamic result: 72 percent.')
  expect(await spoken(page)).not.toMatch(/Original view|Old result|Switch view|textContent/)
})

test('ignores unauthenticated replies and stop cancels a pending canvas read', async ({page}) => {
  const frame = await setup(page, `<html><body><h1>Delayed canvas</h1><script>
    window.addEventListener('message', function(event) {
      if (event.data?.type !== 'khef-canvas-read') return;
      event.stopImmediatePropagation();
      parent.postMessage({type:'khef-canvas-speech',nonce:'wrong',id:event.data.id,text:'Wrong response'},'*');
      setTimeout(function(){parent.postMessage({type:'khef-canvas-speech',nonce:event.data.nonce,id:event.data.id,text:'Verified current content'},'*');},400);
    });
    </script></body></html>`)
  await expect(frame.getByRole('heading', {name:'Delayed canvas'})).toBeVisible()
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect(page.getByRole('button', {name:'Pause reading',exact:true})).toBeDisabled()
  await page.getByRole('button', {name:'Stop',exact:true}).click({force:true})
  await page.waitForTimeout(500)
  expect(await spoken(page)).toBe('')
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect.poll(() => spoken(page)).toBe('Verified current content')
})

test('does not narrate a canvas containing only controls and graphics without text', async ({page}) => {
  const frame = await setup(page, '<html><body><button>Start timer</button><canvas aria-label=""></canvas><p hidden>SECRET</p></body></html>')
  await expect(frame.getByRole('button', {name:'Start timer'})).toBeVisible()
  await page.getByRole('button', {name:'Read aloud',exact:true}).click()
  await expect(page.getByRole('button', {name:'Read aloud',exact:true})).toBeVisible()
  expect(await spoken(page)).toBe('')
})
