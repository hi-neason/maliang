import assert from 'node:assert/strict'
import test from 'node:test'
import { supportsComputer } from '../src/main/computer/driver'
import { windowsApps } from '../src/main/computer/windows'
import { requestedLaunch, resolveApplication, withDefaultBrowser } from '../src/main/computer/launch'
import { applyApprovalMode, assess, requestsNewTextFile, restrictedApp } from '../src/main/computer/policy'
import { plan, type Step } from '../src/main/computer/planner'
import { defaultAppearance } from '../src/shared'

test('desktop support is selected by OS and native API availability', () => {
  assert.equal(supportsComputer('darwin', '13.6'), false)
  assert.equal(supportsComputer('darwin', '14.0'), true)
  assert.equal(supportsComputer('win32', '10.0.14393'), false)
  assert.equal(supportsComputer('win32', '10.0.19045'), true)
  assert.equal(supportsComputer('win32', '10.0.26100'), true)
  assert.equal(supportsComputer('linux', '22.04'), false)
  assert.equal(supportsComputer('win32', ''), false)
})

test('Windows app resolution uses exact names and known install locations only', () => {
  const apps = windowsApps({ SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Apps', ProgramW6432: 'C:\\Apps',
    LOCALAPPDATA: '\\\\server\\share', PATH: 'E:\\other' }, file => /\\(notepad|chrome)\.exe$/i.test(file))
  assert.equal(apps.length, 2)
  assert.equal(resolveApplication('记事本', apps)[0].path, 'C:\\Windows\\System32\\notepad.exe')
  assert.equal(resolveApplication('chrome', apps)[0].path, 'C:\\Apps\\Google\\Chrome\\Application\\chrome.exe')
  for (const name of ['chrome.exe', 'chrome --args', 'cmd', 'chrome.lnk', 'C:\\Apps\\chrome.exe']) {
    assert.deepEqual(resolveApplication(name, apps), [])
  }
  for (const name of ['PowerShell', 'cmd.exe', 'pwsh', 'WindowsTerminal', 'regedit', 'KeePassXC']) {
    assert.equal(restrictedApp(name), true)
  }
})

test('browser aliases resolve the registered HTTPS app only inside the verified catalog', () => {
  const apps = [
    { names: ['Chrome'], path: 'C:\\Apps\\chrome.exe' },
    { names: ['Edge'], path: 'C:\\Apps\\msedge.exe' },
    { names: ['Notepad'], path: 'C:\\Windows\\notepad.exe' }
  ]
  const found = withDefaultBrowser(apps, 'c:\\apps\\MSedge.exe', 'win32')
  for (const alias of ['browser', '浏览器', '默认浏览器']) {
    assert.deepEqual(resolveApplication(alias, found).map(a => a.path), [apps[1].path])
  }
  assert.deepEqual(resolveApplication('Chrome', found), [apps[0]])
  for (const path of ['', 'C:\\Other\\chrome.exe', apps[2].path]) {
    assert.deepEqual(resolveApplication('browser', withDefaultBrowser(apps, path, 'win32')), [])
  }
  const safari = { names: ['Safari'], path: '/Applications/Safari.app' }
  assert.equal(resolveApplication('browser', withDefaultBrowser([safari], safari.path, 'darwin'))[0].path, safari.path)
})

test('a trailing app descriptor is a fallback for a complete installed name only', () => {
  const chess = { names: ['国际象棋', 'Chess'], path: '/Chess.app' }
  const other = { names: ['国际象棋游戏'], path: '/Other.app' }
  const maps = { names: ['地图'], path: '/Maps.app' }
  assert.deepEqual(resolveApplication('国际象棋游戏', [chess, other]), [other])
  assert.deepEqual(resolveApplication('国际象棋游戏', [chess]), [chess])
  assert.deepEqual(resolveApplication('Chess app', [chess]), [chess])
  for (const name of ['地图App', '地图应用程序', '地图软件']) {
    assert.deepEqual(resolveApplication(name, [maps]), [maps])
  }
  for (const name of ['地图App设置', '我的地图软件', '/地图app', 'Chessapp', 'Chess app app']) {
    assert.deepEqual(resolveApplication(name, [maps, chess]), [])
  }
})

test('an explicit launch consumes only the app name and preserves compound requests', () => {
  for (const goal of ['打开浏览器搜索deepseek', '帮我打开浏览器，然后搜索deepseek']) {
    assert.deepEqual(requestedLaunch(goal), { kind: 'open_app', name: '浏览器', finishOnActivation: false })
  }
  assert.equal(requestedLaunch('请打开记事本。')?.finishOnActivation, true)
  for (const goal of ['打开钉钉给老婆发送你好', '请打开钉钉 向同事发消息', '切换到钉钉，给朋友发送消息']) {
    assert.deepEqual(requestedLaunch(goal), { kind: 'open_app', name: '钉钉', finishOnActivation: false })
  }
  assert.equal(requestedLaunch('打开向日葵')?.name, '向日葵')
  assert.equal(requestedLaunch('Open the browser and search for examples')?.name, 'browser')
  for (const goal of ['不要打开浏览器', '打开C:\\Apps\\chrome.exe', '点击打开浏览器按钮', 'open https://example.org']) {
    assert.equal(requestedLaunch(goal), undefined)
  }
})

test('planning uses platform-specific browser shortcuts and strict JSON for DeepSeek', async () => {
  const windows = process.platform === 'win32'
  const config = { ...defaultAppearance, approvalMode: 'smart' as const, language: 'zh-CN' as const,
    apiKey: '', model: 'deepseek-v4-flash', baseUrl: 'https://api.deepseek.com/v1' }
  const run = (value: string) => plan(config, '查找', 'image', [], [], new AbortController().signal, async (_, init) => {
    const body = JSON.parse(String(init.body))
    assert.equal(body.response_format.type, 'json_object')
    assert.equal(body.thinking.type, 'disabled')
    assert.ok(body.messages[0].content.includes(windows ? 'ctrl+f' : 'cmd+f'))
    const content = JSON.stringify({ kind: 'shortcut', value, purpose: '查找' })
    return Response.json({ choices: [{ message: { content } }] })
  })
  assert.equal((await run(windows ? 'ctrl+f' : 'cmd+f')).kind, 'shortcut')
  await assert.rejects(run(windows ? 'cmd+f' : 'ctrl+f'))
  await assert.rejects(run('ctrl+r'))
  await assert.rejects(run('ctrl+s'))
})

test('saving is a focused Notepad action, never a global shortcut or an implicit approval', async () => {
  const config = { ...defaultAppearance, approvalMode: 'smart' as const, language: 'zh-CN' as const,
    apiKey: '', model: 'vision', baseUrl: 'https://example.org/v1' }
  const key: Step = { kind: 'key', value: 'ctrl+s', x: 24, y: 142, target: '记事本', purpose: '保存', risk: 'routine' }
  const goal = '在记事本输入 hello 并保存'
  const run = (value: string) => plan(config, goal, 'image', [], [], new AbortController().signal, async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify({ ...key, value }) } }] }))
  const field = { app: 'Notepad', role: 'AXTextArea', name: '', pid: 123, window: '1', secure: false, focused: true }
  if (process.platform === 'win32') {
    assert.deepEqual(await run('ctrl+s'), key)
    assert.equal(assess(goal, key, field), 'confirm')
    assert.equal(assess('Save my file', key, field), 'confirm')
  } else {
    await assert.rejects(run('ctrl+s'))
    assert.equal(assess(goal, key, field), 'notepadOnly')
  }
  for (const value of ['ctrl+o', 'cmd+s', 'ctrl+shift+s']) await assert.rejects(run(value))
  for (const request of ['只输入 hello', '不要保存', 'do not save', 'never save']) {
    assert.equal(assess(request, key, field), process.platform === 'win32' ? 'saveNotRequested' : 'notepadOnly')
  }
  assert.equal(assess(goal, key, { ...field, focused: false }), 'fieldNotFocused')
  assert.equal(assess(goal, key, { ...field, secure: true }), 'secureField')
  for (const change of [{ app: 'Chrome' }, { role: 'WindowPoint' }, { role: 'AXTextField' }]) {
    assert.equal(assess(goal, key, { ...field, ...change }), 'notepadOnly')
  }
  const draft: Step = { ...key, kind: 'type', value: 'hello', purpose: '写入内容' }
  assert.equal(assess(goal, draft, field), 'allow')
  assert.equal(assess(goal, draft, { ...field, role: 'WindowPoint' }), 'notEditable')
})

test('creating a named text file authorizes saving only the new tab from this task', () => {
  const goal = '在桌面写一个demo.txt，内容写"neason"'
  for (const request of [goal, '在桌面新建一个"demo.txt"，写入"hello"并保存', 'Create a file named notes.txt on the desktop']) {
    assert.ok(requestsNewTextFile(request))
  }
  for (const request of ['不要在桌面写一个demo.txt', '在桌面写一个demo.txt，不要保存', '在桌面写一个demo.txt.exe',
    '描述如何创建 demo.txt', '输入“创建 demo.txt”', 'Open an existing notes.txt']) {
    assert.equal(requestsNewTextFile(request), false)
  }
  if (process.platform !== 'win32') return
  const current = { app: 'Notepad', role: 'AXTextArea', name: '', pid: 123, window: '1', secure: false, focused: true }
  const fresh = { ...current, newDocument: true }
  const open: Step = { kind: 'key', value: 'ctrl+t', x: 21, y: 90, target: '编辑区', purpose: '新建', risk: 'routine' }
  const save: Step = { ...open, value: 'ctrl+s' }
  const type: Step = { ...open, kind: 'type', value: 'neason' }
  assert.equal(assess(goal, open, current), 'allow')
  assert.equal(assess('输入 hello', open, current), 'newFileRequired')
  for (const step of [type, save]) {
    assert.equal(applyApprovalMode('full', assess(goal, step, current)), 'newTabRequired')
  }
  assert.equal(assess(goal, type, fresh), 'allow')
  assert.equal(assess(goal, save, fresh), 'confirm')
  assert.equal(assess(goal, save, { ...fresh, secure: true }), 'secureField')
  assert.equal(assess(goal, save, { ...fresh, app: 'Browser' }), 'notepadOnly')
})
