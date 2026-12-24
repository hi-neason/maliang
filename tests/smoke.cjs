// Run with Electron. Only render our own windows and a synthetic screen.
// No real provider, keychain access, desktop capture, or saved user settings.
const { app, BrowserWindow, desktopCapturer, globalShortcut, nativeImage, safeStorage, systemPreferences, screen, Tray } = require('electron')
const { mkdtempSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { setTimeout: wait } = require('node:timers/promises')
const assert = require('node:assert/strict')
const http = require('node:http')
const path = mkdtempSync(join(tmpdir(), 'maliang-smoke-'))
app.setPath('userData', path)
app.getAppPath = () => join(__dirname, '..')
safeStorage.encryptStringAsync = async key => {
  assert.equal(key, 'test-token')
  return Buffer.from('mock-encrypted')
}
let captures = 0
let panel, layer, tray
const setTooltip = Tray.prototype.setToolTip
Tray.prototype.setToolTip = function (text) {
  tray = this
  return setTooltip.call(this, text)
}
let permission = 'granted'
let gates = []
systemPreferences.getMediaAccessStatus = () => permission
desktopCapturer.getSources = async () => {
  assert(!panel.isVisible() && !layer.isVisible(), 'capture must exclude our windows')
  ++captures
  return screen.getAllDisplays().map(({ id, bounds: { width, height } }) => ({
    display_id: String(id),
    thumbnail: nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, 255), { width, height })
  }))
}
const mark = { type: 'underline', x1: 100, y1: 300, x2: 500, y2: 325, color: 'red' }
const server = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer test-token')
  assert.equal(req.url, '/v1/chat/completions')
  let raw = ''
  for await (const chunk of req) raw += chunk
  const { messages } = JSON.parse(raw)
  const [text, image] = messages[1].content
  const probe = image.image_url.url.startsWith('data:image/png')
  if (!probe) assert(image.image_url.url.startsWith('data:image/jpeg'))
  if (text.text === 'Slow request') await new Promise(resolve => gates.push(resolve))
  const explain = text.text === '给出这段代码的说明文字'
  if (explain) {
    assert.match(messages[0].content, /ONLY key is "label"/)
    assert.equal(messages[1].content.length, 2)
    const crop = nativeImage.createFromDataURL(image.image_url.url).getSize()
    assert(crop.width > 0 && crop.height > 0 && crop.height < screen.getPrimaryDisplay().bounds.height / 3)
  }
  const content = probe ? 'GREEN' : JSON.stringify(explain ? { label: '查询当前权限。' } : { marks: [mark] })
  res.end(JSON.stringify({ choices: [{ message: { content } }] }))
})
const run = code => panel.webContents.executeJavaScript(code)
async function until(test, msg) {
  for (let i = 0; i < 150; i++) { if (await test()) return; await wait(70) }
  throw Error(msg)
}
const visible = s => until(() => run('!!document.querySelector(' + JSON.stringify(s) + ')'), s)
const click = s => run('document.querySelector(' + JSON.stringify(s) + ').click()')
const fill = (selector, value) => run('(' + function(sel, val) {
  const el = document.querySelector(sel)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val)
  el.dispatchEvent(new Event('input', {bubbles:true}))
} + ')(' + JSON.stringify(selector) + ',' + JSON.stringify(value) + ')')
async function shot(name) {
  await wait(240)
  const png = await panel.webContents.capturePage()
  writeFileSync(join(path, name + '.png'), png.toPNG())
  assert(await run('document.querySelector(".card").scrollHeight <= document.querySelector(".card").clientHeight+1'), name + ' overflow')
}
async function test() {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  require('../out/main/index.js')
  await app.whenReady()
  await until(() => {
    panel = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('#panel'))
    layer = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('#overlay'))
    return panel && layer && panel.isVisible()
  }, 'windows not ready')
  await visible('.settings')
  const selectLanguage = async language => {
    await run(`document.querySelector('.language select').value = ${JSON.stringify(language)}
      document.querySelector('.language select').dispatchEvent(new Event('change', { bubbles: true }))`)
    await visible(`.settings[lang="${language}"]`)
  }
  await selectLanguage('zh-CN')
  await shot('settings-zh')
  await selectLanguage('en')
  await shot('settings')
  await fill('input[type=url]', 'http://127.0.0.1:' + server.address().port + '/v1')
  await fill('.model-fields label:nth-child(2) input', 'test-vision')
  await fill('#key', 'test-token')
  await click('footer button')
  await visible('.good')
  assert.equal(captures, 0)
  await click('button.primary')
  await visible('.prompt')
  assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).model, 'test-vision')
  assert(!readFileSync(join(path, 'model.json'), 'utf8').includes('test-token'))
  await shot('prompt')
  assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).language, 'en')
  assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).approvalMode, 'smart')
  await click('.prompt-settings')
  await visible('.settings')
  await click('header button')
  await visible('.prompt')
  if (process.platform === 'darwin') {
    const entry = app.dock.getMenu().items.find(item => item.label.includes('Model and style'))
    assert(entry)
    entry.click()
    await visible('.settings')
    await click('header button')
    await visible('.prompt')
  }
  assert.equal(await run('document.querySelectorAll(".prompt input").length'), 1)
  assert.equal(await run('document.querySelector(".prompt").innerText.trim()'), '')
  assert.equal(await run('document.querySelector(".prompt").offsetHeight'), 30)
  assert(await run(`(() => {
    const box = document.querySelector('.prompt').getBoundingClientRect()
    const close = document.querySelector('.prompt-close').getBoundingClientRect()
    return close.left + close.width / 2 === box.right && close.top + close.height / 2 === box.top
      && close.top >= 0 && close.right <= innerWidth
  })()`), 'close target should straddle the top-right corner without clipping')
  assert.equal(await run('document.querySelectorAll(".prompt-grip circle").length'), 6)
  assert.equal(await run('getComputedStyle(document.querySelector(".prompt-grip")).webkitAppRegion'), 'drag')
  for (const sel of ['.prompt input', '.prompt button']) {
    assert.equal(await run('getComputedStyle(document.querySelector("' + sel + '")).webkitAppRegion'), 'no-drag')
  }
  assert(await run('document.querySelector(".prompt").getAnimations({subtree:true}).length > 0 || matchMedia("(prefers-reduced-motion: reduce)").matches'))
  const settings = () => process.platform === 'darwin' ? tray.emit('click') : run('window.maliang.action("settings")')
  await settings()
  await visible('.settings')
  if (process.platform === 'win32' || (process.platform === 'darwin' && parseInt(process.getSystemVersion(), 10) >= 14)) {
    await click('.settings-switch button:nth-child(3)')
    assert(await run('document.querySelector(".approval-modes input[value=smart]").checked'))
    await click('.approval-modes input[value=full]')
    await visible('.permission-note strong')
    await shot('permissions-full')
    await selectLanguage('zh-CN')
    await shot('permissions-full-zh')
    await selectLanguage('en')
    await click('button.primary')
    await visible('.prompt')
    assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).approvalMode, 'full')
    await settings()
    await visible('.settings')
    await click('.settings-switch button:nth-child(3)')
    assert(await run('document.querySelector(".approval-modes input[value=full]").checked'))
    await click('.approval-modes input[value=always]')
    assert(!await run('document.querySelector(".permission-note strong") !== null'))
    await click('.approval-modes input[value=smart]')
  }
  await click('.settings-switch button:nth-child(2)')
  assert.equal(await run("document.querySelector('#key').value"), '')
  await click('footer button')
  await visible('.good')
  await click('button.primary')
  await visible('.prompt')
  await fill('.prompt input', 'Mark the key points')
  await shot('typing')
  await click('.prompt button:is(.annotate, .send)')
  await visible('.clear')
  await until(() => layer.webContents.executeJavaScript('document.querySelectorAll("line").length === 2'), 'missing stroke')
  assert(layer.isVisible())
  assert(!layer.isFocusable())
  for (const phase of ['move', 'confirm', 'click']) {
    layer.webContents.send('marks', { marks: [], style: 'standard', weight: 'regular', effect: 'none',
      cursor: { x: 250, y: 500, from: { x: 30, y: 50 }, phase, sequence: 1 } })
    await until(() => layer.webContents.executeJavaScript(
      `!!document.querySelector('[data-agent-cursor="${phase}"]')`), 'missing cursor ' + phase)
  }
  layer.webContents.send('marks', { marks: [mark], style: 'standard', weight: 'regular', effect: 'none' })
  await until(() => layer.webContents.executeJavaScript('!document.querySelector("[data-agent-cursor]")'), 'cursor stays after task')
  const target = screen.getDisplayMatching(panel.getBounds())
  assert.deepEqual(layer.getBounds(), target.bounds)
  await shot('editing')
  await click('.mark-actions button:first-child')
  await until(() => !layer.isVisible(), 'undo')
  await visible('.mark-actions button:nth-child(2):enabled')
  await click('.mark-actions button:nth-child(2)')
  await until(() => layer.isVisible(), 'redo')
  await visible('.mark-actions button:nth-child(2):disabled')
  assert.equal(captures, 1)
  const line = await layer.webContents.executeJavaScript('document.querySelector("line").getBoundingClientRect().toJSON()')
  assert(Math.abs(line.y - target.bounds.height * 0.325) < 1)
  assert(Math.abs(line.x - target.bounds.width * 0.1) < 1)
  await fill('.prompt input', '给出这段代码的说明文字')
  await click('.prompt button:is(.annotate, .send)')
  const caption = () => layer.webContents.executeJavaScript('document.querySelector("text")?.textContent')
  await until(async () => await caption() === '查询当前权限。', 'missing explanation')
  assert.deepEqual(await layer.webContents.executeJavaScript('document.querySelector("line").getBoundingClientRect().toJSON()'), line)
  await click('.mark-actions button:first-child')
  await until(async () => !await caption() && layer.isVisible(), 'undo caption')
  await click('.mark-actions button:nth-child(2)')
  await until(async () => await caption() === '查询当前权限。', 'redo caption')
  assert.equal(captures, 2)
  await settings()
  await visible('.settings')
  assert(await run('document.querySelector("[value=standard]").checked'))
  assert.equal(await run('document.querySelectorAll(".swatches input").length'), 8)
  assert.equal(await run('document.querySelectorAll(".preview-tools option").length'), 11)
  await run(`document.querySelector('.preview-tools select').value = 'mosaic'
    document.querySelector('.preview-tools select').dispatchEvent(new Event('change', { bubbles: true }))`)
  await visible('.demo pattern')
  assert.equal(captures, 2)
  await click('input[value=marker]')
  await click('button.primary')
  await visible('.clear')
  assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).style, 'marker')
  await until(() => layer.webContents.executeJavaScript('document.querySelector("svg").dataset.style === "marker"'), 'live style')
  await settings()
  await visible('.settings')
  assert(await run('document.querySelector("[value=marker]").checked'))
  await click('input[value=sketch]')
  await click('header button')
  await visible('.clear')
  assert.equal(JSON.parse(readFileSync(join(path, 'model.json'))).style, 'marker')
  const beforeClear = panel.getBounds()
  await click('.clear')
  await until(() => !layer.isVisible() && panel.isVisible(), 'clear overlay only')
  await until(() => run('document.activeElement.matches(".prompt input") && !document.querySelector(".mark-actions")'), 'ready for next instruction')
  assert.deepEqual(panel.getBounds(), beforeClear)
  await fill('.prompt input','Slow request')
  await click('.prompt button:is(.annotate, .send)')
  await until(() => gates.length, 'waiting for delayed response')
  await click('.toolbar button')
  gates.shift()()
  await visible('.prompt')
  await wait(300)
  assert(!layer.isVisible())
  assert.equal(captures, 3)
  if (await run('!!document.querySelector(".prompt button.annotate")')) {
    // Force a setup error before any native driver or model can be used.
    const register = globalShortcut.register
    globalShortcut.register = (key, callback) => key === 'Escape' ? false : register.call(globalShortcut, key, callback)
    try {
      const folder = join(path, 'logs', 'computer-use')
      await run("window.maliang.runTask('private-test-goal')")
      await until(() => {
        const file = readdirSync(folder).find(name => name.endsWith('.jsonl'))
        if (!file) return false
        const raw = readFileSync(join(folder, file), 'utf8')
        assert.doesNotMatch(raw, /private-test-goal|test-token/)
        if (!raw.includes('"noStop"')) return false
        const rows = raw.trim().split('\n').map(line => JSON.parse(line))
        assert.deepEqual(rows.map(row => row.event), ['start', 'end'])
        assert.equal(rows[1].code, 'noStop')
        return true
      }, 'missing task log')
      console.log('PASS private local task log')
    } finally {
      globalShortcut.register = register
    }
    assert.equal(captures, 3)
  }
  if (process.platform === 'darwin') {
    permission = 'denied'
    await fill('.prompt input', 'Check permissions')
    await click('.prompt button:is(.annotate, .send)')
    await visible('.warning button')
    await shot('warning')
    assert.equal(captures, 3)
  }
  console.log('PASS settings, connection, capture, overlay, captions, undo/redo, clear, cancellation, permission. UI previews:',path)
}
test().then(() => app.exit(0)).catch(async err => {
  console.error(err, path)
  if (panel) console.error(await run('document.body.innerText').catch(()=>''),panel.getBounds(),layer?.getBounds())
  app.exit(1)
})
