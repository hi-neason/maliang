// Opt-in interactive Windows test. Only the isolated fixtures are permissible
// input targets. No provider, desktop capture or user settings.
const { app, BrowserWindow, screen } = require('electron')
const { spawn } = require('node:child_process')
const { mkdtempSync, writeFileSync, readFileSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
const fixture = process.argv.includes('--fixture')
const dir = fixture ? process.argv.at(-1) : mkdtempSync(join(tmpdir(), 'maliang-windows-'))
const data = name => join(dir, name)
app.setPath('userData', mkdtempSync(data('profile-')))
app.getAppPath = () => join(__dirname, '..')

async function until(fn, label) {
  for (let i = 0; i < 90; ++i) {
    if (await fn()) return
    await delay(80)
  }
  throw Error(label)
}

async function surface() {
  await app.whenReady()
  const win = new BrowserWindow({ width: 680, height: 460, frame: false, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } })
  // The test parent reactivates its own prompt programmatically instead of
  // clicking into it. Give only that parent permission to do so.
  const allowParent = require('koffi').load('user32.dll').func('int __stdcall AllowSetForegroundWindow(uint32_t)')
  win.on('focus', () => allowParent(process.ppid))
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{margin:40px;background:#f4f8ff;font:22px "Microsoft YaHei";color:#15324e}
    input,button{display:block;font:inherit;border:2px solid #486f92;border-radius:8px;background:white;padding:8px;margin:14px 0;width:380px}
    button{background:#24518a;color:white}#list{height:85px;overflow:auto;border:1px solid #6f8ca1;padding:6px}
    #readonly{position:absolute;right:20px;top:100px;width:120px}
  </style>
  <b>马良 • Windows 测试窗口</b>
  <button id="button" onclick="this.textContent='完成'">开始测试</button>
  <input id="field" aria-label="测试内容" placeholder="测试内容">
  <input id="password" type="password" aria-label="密码" placeholder="密码">
  <input id="readonly" readonly value="只读">
  <div id="list">第一行<br>第二行<br>第三行<br>第四行<br>第五行<br>第六行</div>
  <script>let key='';addEventListener('keydown',e=>key=e.key)</script>`
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  win.show()
  win.focus()
  const query = s => win.webContents.executeJavaScript(s)
  const rects = await query(`Array.from(document.querySelectorAll('[id]'),el=>{
    const r=el.getBoundingClientRect();return [el.id,r.x+r.width/2,r.y+r.height/2]})`)
  const bounds = win.getContentBounds()
  const controls = Object.fromEntries(rects.map(([id,x,y])=>[id,[Math.round(bounds.x+x),Math.round(bounds.y+y)]]))
  writeFileSync(data('bounds.json'),JSON.stringify({ bounds, controls }))
  let last
  const timer = setInterval(async () => {
    if (existsSync(data('stop'))) return app.exit()
    const state = await query('[button.textContent,field.value,password.value.length,list.scrollTop,key]')
    const text = JSON.stringify(state)
    if (last !== text) { writeFileSync(data('state.json'),text); last = text }
  }, 75)
  win.on('closed',()=>{clearInterval(timer);app.exit()})
  setTimeout(()=>app.exit(),90000)
}

async function test() {
  await app.whenReady()
  app.on('window-all-closed', () => {})
  assert.equal(process.platform,'win32')
  const child = spawn(process.execPath, ['--disable-gpu','--force-renderer-accessibility',__filename,'--fixture',dir],
    { stdio:'ignore' })
  const controller = new AbortController()
  try {
    require('esbuild').buildSync({
      entryPoints: ['driver', 'windows'].map(name => join(__dirname, '../src/main/computer', name + '.ts')),
      bundle: true, platform: 'node', external: ['electron'], outdir: dir, outExtension: { '.js': '.cjs' }
    })
    const { getDriver } = require(data('driver.cjs'))
    const driver = await getDriver(controller.signal)
    await until(()=>existsSync(data('bounds.json')),'test window')
    const {bounds, controls} = JSON.parse(readFileSync(data('bounds.json'),'utf8'))
    const state = ()=>JSON.parse(readFileSync(data('state.json'),'utf8'))
    await until(async ()=>await driver.front()===child.pid,'test window not in foreground')
    await delay(250)
    const windowFrame = await driver.frontBounds()
    console.log('Window and content bounds', windowFrame, bounds)
    // DWM includes the thin non-client border on each side of the content.
    const edges = r => [r.x, r.y, r.x + r.width, r.y + r.height]
    assert.ok(edges(windowFrame).every((edge, i) => Math.abs(edge - edges(bounds)[i]) <= 2))
    console.log('Windows',process.getSystemVersion(),'DPI',screen.getDisplayMatching(bounds).scaleFactor)
    const hit = async (name,keyboard=false) => {
      assert.equal(await driver.front(),child.pid)
      const target = await driver.inspect(...controls[name],keyboard)
      assert.equal(target?.pid,child.pid,'verified target: '+name)
      console.log(name,target.role,target.secure,target.focused)
      return target
    }
    const send = (name,kind,value='') => driver.perform(kind,...controls[name],value)
    // Simulate the foreground transfer that happens on a task approval.
    const panel = new BrowserWindow({ width: 360, height: 90, show: false, alwaysOnTop: true })
    await panel.loadURL('data:text/html,<input autofocus placeholder="Next task">')
    const owner = require(data('windows.cjs')).windowsFocus(panel)
    owner.remember()
    panel.show()
    panel.focus()
    await until(async () => await driver.front() === 0, 'prompt activation')
    owner.restore()
    panel.hide()
    await until(async () => await driver.front() === child.pid, 'focus restoration')
    const button = await hit('button')
    assert.equal(button.name,'开始测试')
    const hits = await driver.find(button.name)
    assert.equal(hits.length,1)
    assert.ok(Math.abs(hits[0].x-controls.button[0]) <= 2)
    const cursor = screen.getCursorScreenPoint()
    assert.equal(await send('button','click'),true)
    await until(()=>state()[0]==='完成','button activation')
    assert.deepEqual(screen.getCursorScreenPoint(), cursor, 'UI Automation should invoke the button without moving the cursor')
    assert.equal(await send('button','click'),'changed')
    await hit('field')
    assert.equal(await send('field','click'),true)
    await delay(180)
    assert.ok(await driver.focusedField())
    assert.ok((await hit('field',true)).focused)
    assert.equal(await send('field','type','马良 Windows 123'),true)
    await until(()=>state()[1]==='马良 Windows 123','unicode typing')
    await hit('field',true)
    assert.equal(await send('field','key','down'),true)
    await until(()=>state()[4]==='ArrowDown','extended key')
    assert.ok((await hit('password')).secure)
    assert.equal(await send('password','click'),'changed')
    assert.equal(state()[2],0)
    const readOnly = await hit('readonly')
    assert.equal(readOnly.role,'WindowPoint')
    assert.equal(readOnly.readOnly,true)
    assert.equal(await send('readonly','click'),true)
    await delay(160)
    assert.equal(await driver.focusedField(),null)
    assert.equal((await hit('readonly',true)).role,'WindowPoint')
    assert.equal(await send('readonly','type','blocked'),false)
    await hit('readonly',true)
    assert.equal(await send('readonly','key','ctrl+s'),false)
    await hit('list')
    assert.equal(await send('list','scroll','-240'),true)
    await until(()=>state()[3]>0,'scroll')
    // A task can finish in a different application. The next driver starts
    // after Chromium has already taken focus, without WM_MOUSEACTIVATE.
    const user = require('koffi').load('user32.dll')
    const foreground = user.func('uintptr_t __stdcall GetForegroundWindow()')
    const activate = user.func('int __stdcall SetForegroundWindow(uintptr_t)')
    const firstWindow = foreground()
    const secondDir = mkdtempSync(data('second-'))
    const second = spawn(process.execPath, ['--disable-gpu', __filename, '--fixture', secondDir], { stdio: 'ignore' })
    const followup = new AbortController()
    try {
      await until(async () => existsSync(join(secondDir, 'bounds.json')) && await driver.front() === second.pid,
        'second application in foreground')
      await delay(240)
      panel.showInactive()
      await delay(180)
      panel.focus()
      const next = await getDriver(followup.signal)
      await until(async () => panel.isFocused() && await next.front() === 0, 'reactivating the completed prompt')
      owner.restore()
      panel.hide()
      await until(async () => await next.front() === second.pid, 'follow-up returns to the result window')

      // Simulate switching apps with the prompt still visible. The following
      // request must prefer the new foreground application over a stale handle.
      panel.showInactive()
      await delay(100)
      assert.equal(await next.front(), second.pid)
      assert.ok(activate(firstWindow))
      await until(async () => await next.front() === child.pid, 'switching back to the first application')
      await delay(120)
      second.kill()
      panel.focus()
      await until(async () => panel.isFocused() && await next.front() === 0, 'prompt after app switch')
      owner.restore()
      panel.hide()
      await until(async () => await next.front() === child.pid, 'follow-up ignores the closed application')
      console.log('PASS consecutive requests, result focus, app switch and closed previous window')
    } finally {
      followup.abort()
      panel.destroy()
      if (second.exitCode === null) second.kill()
    }
    controller.abort()
    await assert.rejects(async()=>driver.front())
    console.log('PASS focus restoration, native button invocation, duplicate prevention, click, typing, arrow, password, wheel and abort')
  } finally {
    controller.abort()
    writeFileSync(data('stop'),'')
    if(child.exitCode===null)child.kill()
  }
}
;(fixture?surface():test().then(()=>app.exit())).catch(e=>{console.error(e);app.exit(1)})
