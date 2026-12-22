import assert from 'node:assert/strict'
import test from 'node:test'
import type { Display, NativeImage } from 'electron'
import { defaultAppearance, type ApprovalMode, type Mark, type TaskStatus } from '../src/shared'
import type { Driver } from '../src/main/computer/driver'
import { runComputerTask } from '../src/main/computer/runner'

// A changed synthetic frame stands in for an editor clearing after a click.
// Neither native input nor a real model is reachable from these tests.
function frame(shade: number, blank = false): NativeImage {
  const pixels = Buffer.alloc(384 * 240 * 4, shade)
  if (!blank) for (let i = 0; i < pixels.length; i += 16) pixels[i] = shade ^ 128
  const image = {
    getSize: () => ({ width: 800, height: 600 }),
    crop: () => image, resize: () => image,
    toJPEG: () => Buffer.of(shade), toBitmap: () => pixels
  }
  return image as unknown as NativeImage
}

const submit = { kind: 'click', x: 250, y: 500, value: '', target: 'Send', purpose: 'Send the draft', risk: 'sensitive' }
const proof = { type: 'underline', color: 'green', x1: 110, y1: 205, x2: 310, y2: 227 }
const done = { kind: 'done', summary: 'New message visible', marks: [proof] }
function scenario(approvalMode: ApprovalMode, decisions: object[], options: {
  goal?: string; initialPid?: number; interruptAt?: number; switchAt?: number; changeAt?: number; marks?: Mark[]
  blankCaptures?: number
} = {}) {
  let pid = options.initialPid ?? 10
  let inputs = 0
  let count = 0
  const captures: number[] = []
  const observations: number[] = []
  const events: string[] = []
  const phases: TaskStatus['phase'][] = []
  const driver: Driver = {
    front: () => pid, frontPath: () => pid === 20 ? '/Browser.app' : '/Chat.app',
    frontBounds: () => ({ x: 20, y: 10, width: 720, height: 540 }),
    frontName: () => pid === 20 ? 'Browser' : 'Chat',
    previous: () => pid, restore: () => true, inputCount: () => inputs, isBrowser: () => pid === 20,
    applications: () => [{ names: ['Browser'], aliases: ['Navigator', '浏览器'], path: '/Browser.app' }],
    openSearch: () => { events.push('web_search'); return true },
    shortcut: () => { events.push('shortcut'); return true },
    inspect: () => ({ role: 'AXButton', app: 'Chat', pid, window: 'w', name: 'Send', focused: false, secure: false }),
    perform: kind => { events.push(kind); return 'unverified' },
    windowAt: () => null, find: () => null, focusedField: () => null
  }
  const run = () => runComputerTask({
    config: { ...defaultAppearance, approvalMode, baseUrl: 'https://example.org/v1', model: 'vision', language: 'en', apiKey: '' },
    display: { bounds: { x: 0, y: 0, width: 800, height: 600 } } as Display,
    goal: options.goal ?? 'Send the draft. Open Browser and search Baidu for books.', marks: options.marks ?? [],
    signal: AbortSignal.timeout(10000),
    transport: async () => {
      observations.push(captures.length)
      count++
      if (options.interruptAt === count) inputs++
      if (options.switchAt === count) pid++
      return Response.json({ choices: [{ message: { content: JSON.stringify(decisions.shift()) } }] })
    },
    present: status => phases.push(status.phase), hide: () => {},
    confirm: async status => { events.push('approve-' + status.kind) },
    choose: async () => assert.fail('unexpected choice'), chooseApp: async () => assert.fail('unexpected app choice')
  }, {
    getDriver: async () => driver, trusted: () => true, appIcon: async () => undefined, defaultBrowser: async () => '',
    open: async () => { events.push('open_app'); pid = 20; return '' },
    captureImage: async () => {
      captures.push(pid)
      if (events.includes('web_search') && captures.length <= (options.blankCaptures ?? 0) + 1) return frame(255, true)
      return frame(60 * events.filter(item => !item.startsWith('approve-')).length + (options.changeAt && options.changeAt <= count ? 80 : 0))
    }
  })
  return { events, phases, captures, observations, run, driver }
}

test('a launch-only request works without an active window, screen capture or model call', async () => {
  const { run, events, captures } = scenario('always', [], { initialPid: 0, goal: '打开浏览器' })
  const result = await run()
  assert.equal(result.kind, 'done')
  assert.equal(result.marks[0].type, 'rect')
  assert.equal(result.marks[0].x1, 31.25)
  assert.deepEqual(events, ['approve-open_app', 'open_app'])
  assert.deepEqual(captures, [])
})

test('an already active app gets the same local outline without a second launch', async () => {
  const { run, events, captures } = scenario('full', [], { initialPid: 20, goal: '打开浏览器' })
  const result = await run()
  assert.equal(result.kind, 'done')
  assert.equal(result.marks[0].type, 'rect')
  assert.deepEqual(events, [])
  assert.deepEqual(captures, [])
})

test('a completed task requires a visible drawing and repairs invalid marks in read-only mode', async () => {
  for (const marks of [[], [{ ...proof, y1: 2000 }], [{ ...proof, type: 'text', label: 'Done' }]]) {
    const { run, events } = scenario('full', [{ ...done, marks }, done])
    const result = await run()
    assert.equal(result.marks[0].type, 'rect')
    assert.equal(result.marks[0].label, done.summary)
    assert.deepEqual(events, [])
  }
  const input = scenario('full', [{ ...done, marks: [] }, submit])
  await assert.rejects(input.run(), { code: 'unverified' })
  assert.deepEqual(input.events, [])
  const invalid = scenario('full', Array(2).fill({ ...done, marks: [] }))
  await assert.rejects(invalid.run(), { code: 'unverified' })
  assert.deepEqual(invalid.events, [])
})

test('a blocked result has no drawing and no input, and evidence cannot occupy a privacy mask', async () => {
  const blocked = { kind: 'blocked', summary: 'Not visible', marks: [] }
  const { run, events } = scenario('full', [blocked])
  assert.deepEqual(await run(), blocked)
  assert.deepEqual(events, [])
  const masked = scenario('full', [done, done], { marks: [{ ...proof, type: 'redact', color: 'black' }] })
  await assert.rejects(masked.run(), { code: 'masked' })
  assert.deepEqual(masked.events, [])
})

test('a malformed action can be corrected but its invalid coordinates are never dispatched', async () => {
  const { run, events } = scenario('full', [{ ...submit, x: -2 }, done])
  const result = await run()
  assert.equal(result.marks[0].type, 'rect')
  assert.equal(result.marks[0].label, done.summary)
  assert.deepEqual(events, [])
})

test('launch before observing, then accept a verified result even after pointer movement', async () => {
  const { run, events, captures } = scenario('full', [
    { kind: 'web_search', engine: 'baidu', query: 'deepseek' }, done
  ], { initialPid: 0, goal: '打开浏览器，用百度搜索deepseek', interruptAt: 2 })
  assert.equal((await run()).kind, 'done')
  assert.deepEqual(events, ['open_app', 'web_search'])
  assert.ok(captures.length && captures.every(pid => pid === 20))
})

test('an interruption still forbids all further input and a changed window invalidates completion', async () => {
  const next = scenario('full', [submit], { interruptAt: 1 })
  await assert.rejects(next.run(), { code: 'interrupted' })
  assert.deepEqual(next.events, [])
  const switched = scenario('full', [done], { switchAt: 1 })
  await assert.rejects(switched.run(), { code: 'stale' })
  assert.deepEqual(switched.events, [])
  const changed = scenario('full', [done], { changeAt: 1, interruptAt: 1 })
  await assert.rejects(changed.run(), { code: 'interrupted' })
  assert.deepEqual(changed.events, [])
})

test('browser Enter waits for results, checks completion and never submits twice after pointer movement', async () => {
  const key = { ...submit, kind: 'key', value: 'enter', target: 'Address', purpose: 'Search' }
  const { run, events, driver } = scenario('full', [key, done], {
    initialPid: 0, goal: '打开浏览器搜索deepseek', interruptAt: 2
  })
  driver.inspect = () => ({ role: 'AXTextField', app: 'Browser', pid: 20, window: 'w', name: '', focused: true, secure: false })
  driver.perform = kind => { events.push(kind); return true }
  assert.equal((await run()).kind, 'done')
  assert.deepEqual(events, ['open_app', 'key'])
})

test('a loading page cannot cause a second Enter at different coordinates', async () => {
  const key = { ...submit, kind: 'key', value: 'enter', target: 'Address', purpose: 'Search' }
  const { run, events, driver } = scenario('full', [key, { ...key, x: 500 }, done], { initialPid: 20 })
  driver.inspect = () => ({ role: 'AXTextField', app: 'Browser', pid: 20, window: 'w', name: '', focused: true, secure: false })
  driver.perform = kind => { events.push(kind); return true }
  assert.equal((await run()).kind, 'done')
  assert.deepEqual(events, ['key'])
})

test('a stable blank browser body is not sent for verification while results are loading', async () => {
  const search = { kind: 'web_search', engine: 'baidu', query: 'books' }
  const { run, events, observations } = scenario('full', [search, done], { initialPid: 20, blankCaptures: 3 })
  assert.equal((await run()).kind, 'done')
  assert.deepEqual(events, ['web_search'])
  assert.deepEqual(observations, [1, 6]) // initial, three blank, two painted
})

test('a stale blocked answer after Enter is checked once on new content, without further input', async () => {
  const key = { ...submit, kind: 'key', value: 'enter', target: 'Address', purpose: 'Search' }
  const blocked = { kind: 'blocked', summary: '页面为空白', marks: [] }
  for (const answer of [done, blocked, submit]) {
    const { run, events, driver } = scenario('full', [key, blocked, answer], { initialPid: 20, changeAt: 2 })
    driver.inspect = () => ({ role: 'AXTextField', app: 'Browser', pid: 20, window: 'w', name: '', focused: true, secure: false })
    driver.perform = kind => { events.push(kind); return true }
    if (answer === submit) await assert.rejects(run(), { code: 'unverified' })
    else assert.equal((await run()).kind, answer.kind)
    assert.deepEqual(events, ['key'])
  }
})

test('an unknown app with no foreground window cannot trigger a screenshot or input', async () => {
  const { run, events, captures } = scenario('full', [], { initialPid: 0, goal: '打开未知应用' })
  await assert.rejects(run(), { code: 'appNotFound' })
  assert.deepEqual(events, [])
  assert.deepEqual(captures, [])
})

test('blocked inputs carry the exact reason and action number, without copying private values', async () => {
  const draft = { ...submit, kind: 'type', value: 'private draft', target: '编辑区', purpose: '写入文字' }
  const field = { role: 'AXTextArea', app: 'Notepad', pid: 10, window: 'w', name: '', focused: true, secure: false }
  for (const [code, overrides] of [
    ['secureField', { secure: true }], ['readOnlyField', { readOnly: true }],
    ['notEditable', { role: 'WindowPoint' }], ['nonLiteralText', {}], ['protectedControl', { name: '验证码' }]
  ] as const) {
    const { run, driver, events } = scenario('full', [draft], { goal: '输入 hello' })
    driver.inspect = () => ({ ...field, ...overrides })
    await assert.rejects(run(), { code, action: { number: 1, kind: 'type' }, message: code })
    assert.deepEqual(events, [])
  }
  const unsupported = { ...draft, kind: 'key', value: 'ctrl+a' }
  const { run, events } = scenario('full', [unsupported, unsupported])
  await assert.rejects(run(), { code: 'selectAllUnsupported' })
  assert.deepEqual(events, [])
})

test('Notepad creation cannot replace a same-name tab, even in full mode', { skip: process.platform !== 'win32' }, async () => {
  const goal = '在桌面写一个demo.txt，内容写"neason"'
  const draft = { ...submit, kind: 'type', value: 'neason', target: '编辑区', purpose: '写入文字' }
  const open = { ...draft, kind: 'key', value: 'ctrl+t' }
  const save = { ...draft, kind: 'key', value: 'ctrl+s' }
  for (const switched of [true, false]) {
    const { run, driver, events } = scenario('full', [draft, open, draft, save, done], { goal })
    driver.frontName = () => 'Notepad'
    driver.inspect = () => ({ role: 'AXTextArea', app: 'Notepad', pid: 10, window: 'w', name: '', secure: false,
      focused: true, newDocument: switched && events.includes('ctrl+t') })
    driver.perform = (_kind, _x, _y, value) => { events.push(value); return true }
    if (switched) {
      assert.equal((await run()).kind, 'done')
      assert.deepEqual(events, ['ctrl+t', 'neason', 'ctrl+s'])
    } else {
      await assert.rejects(run(), { code: 'newTabRequired', action: { number: 2, kind: 'type' } })
      assert.deepEqual(events, ['ctrl+t'])
    }
  }
})

test('an unacknowledged press can be verified from the changed screen without a second send', async () => {
  const { run, events, phases } = scenario('smart', [submit, done])
  assert.equal((await run()).kind, 'done')
  assert.deepEqual(events, ['approve-click', 'click'])
  assert.ok(phases.includes('executing'))
})

test('full access never repeats a possibly completed press, even at another location', async () => {
  const { run, events } = scenario('full', [submit, { ...submit, x: 800 }])
  await assert.rejects(run(), { code: 'unverified' })
  assert.deepEqual(events, ['click'])
})

test('an app alias activates the actual installed bundle and continues under its current name', async () => {
  const { run, events } = scenario('smart', [
    { kind: 'open_app', name: 'navigator' },
    { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+f' : 'cmd+f', purpose: 'Find on page' }, done
  ])
  await run()
  assert.deepEqual(events, ['open_app', 'shortcut'])
})

test('a missing app produces a lookup error without any launch or desktop input', async () => {
  const { run, events } = scenario('smart', Array(3).fill({ kind: 'open_app', name: 'Missing' }))
  await assert.rejects(run(), { code: 'appNotFound' })
  assert.deepEqual(events, [])
})

test('per-step approval also covers launch, search and shortcut tools before dispatch', async () => {
  const { run, events } = scenario('always', [
    { kind: 'open_app', name: 'Browser' },
    { kind: 'web_search', engine: 'baidu', query: 'books' },
    { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+f' : 'cmd+f', purpose: 'Find on page' }, done
  ])
  await run()
  assert.deepEqual(events, ['approve-open_app', 'open_app', 'approve-web_search', 'web_search', 'approve-shortcut', 'shortcut'])
})
