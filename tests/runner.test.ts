import assert from 'node:assert/strict'
import test from 'node:test'
import type { Display, NativeImage } from 'electron'
import { defaultAppearance, type ApprovalMode, type Mark, type TaskStatus } from '../src/shared'
import type { Driver } from '../src/main/computer/driver'
import type { TaskTrace } from '../src/main/computer/taskLog'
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
  blankCaptures?: number; signal?: AbortSignal; transport?: (call: number, init: RequestInit) => Response | Promise<Response>
  backgroundRefresh?: boolean; flashAtCapture?: number; focusRepaint?: boolean
  trace?: TaskTrace; searchFrame?: () => number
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
    signal: options.signal ?? AbortSignal.timeout(10000),
    trace: options.trace,
    transport: async (_, init) => {
      observations.push(captures.length)
      count++
      if (options.interruptAt === count) inputs++
      if (options.switchAt === count) pid++
      if (options.transport) return options.transport(count, init)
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
      if (options.searchFrame && events.includes('type')) {
        const shade = options.searchFrame()
        const image = frame(shade)
        // Early caret/text repaint alone changes a few pixels, before rows load.
        if (!shade) image.toBitmap().fill(255, 0, 43 * 4)
        return image
      }
      if (events.includes('web_search') && captures.length <= (options.blankCaptures ?? 0) + 1) return frame(255, true)
      const shade = 60 * events.filter(item => !item.startsWith('approve-')).length
      if (options.focusRepaint && count > 1 && events.length === 1) {
        const image = frame(shade)
        image.crop = rect => rect.width === 96 ? frame(shade + 80) : image
        return image
      }
      if (captures.length === options.flashAtCapture) return frame(shade + 80)
      if (options.backgroundRefresh) {
        const image = frame(shade + count * 50)
        // Only pixels outside the foreground window are changing.
        image.crop = rect => rect.x >= 20 && rect.y >= 10 && rect.x + rect.width <= 740 && rect.y + rect.height <= 550
          ? frame(shade) : image
        return image
      }
      return frame(shade + (options.changeAt && options.changeAt <= count ? 80 : 0))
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

test('a launch with a descriptor skips planning only for a standalone request', async () => {
  for (const extra of ['', '，随后打开它的设置']) {
    const sim = scenario('smart', [{ kind: 'blocked', summary: 'Settings unavailable', marks: [] }],
      { initialPid: 0, goal: '打开地图app' + extra })
    sim.driver.applications = () => [{ names: ['地图'], path: '/Browser.app' }]
    const result = await sim.run()
    assert.equal(result.kind, extra ? 'blocked' : 'done')
    assert.deepEqual(sim.events, ['open_app'])
    assert.equal(sim.observations.length, extra ? 1 : 0)
    if (!extra) assert.deepEqual(sim.captures, [])
  }
})

test('an already active app gets the same local outline without a second launch', async () => {
  const { run, events, captures } = scenario('full', [], { initialPid: 20, goal: '打开浏览器' })
  const result = await run()
  assert.equal(result.kind, 'done')
  assert.equal(result.marks[0].type, 'rect')
  assert.deepEqual(events, [])
  assert.deepEqual(captures, [])
})

test('system utility aliases require the real bundle and do not end compound goals', async () => {
  for (const [name, goal] of [
    ['Activity Monitor', '打开mac上对标Windows任务管理器的程序。'],
    ['System Information', '请帮我打开系统报告页面。']
  ]) {
    const path = '/System/Applications/Utilities/' + name + '.app'
    for (const extra of ['', '，查看详细信息']) {
      const sim = scenario('smart', [{ kind: 'blocked', summary: 'No details visible', marks: [] }],
        { initialPid: 0, goal: goal.slice(0, -1) + extra })
      sim.driver.applications = () => [{ names: [name], path }]
      sim.driver.frontPath = () => sim.events.includes('open_app') ? path : ''
      assert.equal((await sim.run()).kind, extra ? 'blocked' : 'done')
      assert.equal(sim.observations.length, extra ? 1 : 0)
    }
    const other = scenario('smart', [], { initialPid: 0, goal })
    other.driver.applications = () => [{ names: [name], path: '/Applications/' + name + '.app' }]
    await assert.rejects(other.run(), { code: 'appNotFound' })
    assert.deepEqual(other.events, [])
  }
})

test('an already visible About panel needs no second press or screenshot', async () => {
  const sim = scenario('always', [], { goal: '查看词典的版本' })
  const path = '/System/Applications/Dictionary.app'
  sim.driver.applications = () => [{ names: ['词典'], path }]
  sim.driver.frontPath = () => path
  sim.driver.aboutVisible = () => true
  sim.driver.openAbout = () => assert.fail('unnecessary About press')
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, [])
  assert.deepEqual(sim.captures, [])
})

test('the system About panel requires approval and independent window verification', async () => {
  for (const verified of [true, false]) {
    const sim = scenario('always', [], { goal: '打开词典并查看版本' })
    const path = '/System/Applications/Dictionary.app'
    sim.driver.applications = () => [{ names: ['词典'], path }]
    sim.driver.frontPath = () => sim.events.includes('open_app') ? path : ''
    sim.driver.openAbout = pid => { assert.equal(pid, 20); sim.events.push('about'); return true }
    sim.driver.aboutVisible = () => verified && sim.events.includes('about')
    if (verified) assert.equal((await sim.run()).kind, 'done')
    else await assert.rejects(sim.run(), { code: 'unverified' })
    assert.deepEqual(sim.events, ['approve-open_app', 'open_app', 'approve-click', 'about'])
    assert.deepEqual(sim.captures, [])
  }
})

test('a moving window is outlined only after its bounds settle, without a screenshot', async () => {
  const sim = scenario('full', [], { initialPid: 20, goal: '打开浏览器' })
  const positions = [520, 320, 20, 20]
  sim.driver.frontBounds = () => ({ x: positions.shift() ?? 20, y: 10, width: 720, height: 540 })
  const result = await sim.run()
  assert.equal(result.marks[0].x1, 31.25)
  assert.equal(result.marks[0].x2, 918.75)
  assert.deepEqual(sim.captures, [])
})

test('a planner cannot end a compound task by activating an app, even when it is already active', async () => {
  for (const initialPid of [10, 20]) {
    const sim = scenario('smart', [{ kind: 'open_app', name: '钉钉', finishOnActivation: true }, submit, done],
      { initialPid, goal: '用钉钉给指定联系人发送消息' })
    sim.driver.applications = () => [{ names: ['钉钉'], path: '/Browser.app' }]
    sim.driver.isBrowser = () => false
    const result = await sim.run()
    assert.equal(result.summary, done.summary)
    assert.deepEqual(sim.events, [...(initialPid === 20 ? [] : ['open_app']), 'approve-click', 'click'])
  }
})

test('an unpunctuated launch and message request reaches the planner intact in the target app', async () => {
  const goal = '打开钉钉给老婆发送你好'
  const inputs: { goal: string; history: object[] }[] = []
  const sim = scenario('smart', [], { initialPid: 0, goal, transport: (call, init) => {
    inputs.push(JSON.parse(JSON.parse(String(init.body)).messages[1].content[0].text))
    return answer(call === 1 ? { kind: 'blocked', summary: 'Select recipient', marks: [] } : done)
  } })
  sim.driver.applications = () => [{ names: ['钉钉'], path: '/Browser.app' }]
  sim.driver.isBrowser = () => false
  assert.equal((await sim.run()).kind, 'blocked')
  assert.deepEqual(sim.events, ['open_app'])
  assert.equal(inputs[0].goal, goal)
  assert.deepEqual(inputs[0].history, [{ kind: 'open_app', name: '钉钉' }])
  assert.ok(sim.captures.length && sim.captures.every(pid => pid === 20))
})

test('a compound chat task continues through recipient selection, draft, approval and final verification', async () => {
  const contact = { ...submit, target: '老婆', purpose: '选择联系人', risk: 'routine', x: 350, y: 270 }
  const field = { ...contact, target: '输入框', purpose: '聚焦输入框', x: 620, y: 740 }
  const type = { ...field, kind: 'type', value: '你好', purpose: '输入原文' }
  const sim = scenario('smart', [contact, { actions: [field, type] }, submit, done],
    { initialPid: 0, goal: '打开钉钉给老婆发送你好' })
  sim.driver.applications = () => [{ names: ['钉钉'], path: '/Browser.app' }]
  sim.driver.isBrowser = () => false
  sim.driver.frontName = () => '钉钉'
  sim.driver.focusedField = () => sim.events.includes('focus') ? { role: 'AXTextArea', x: 496, y: 444 } : null
  sim.driver.inspect = x => ({ pid: 20, app: '钉钉', window: 'w', secure: false,
    ...(x === 280 ? { role: 'AXRow', name: '老婆', focused: false }
      : x === 496 ? { role: 'AXTextArea', name: '', identity: 'editor', focused: sim.events.includes('focus') }
        : { role: 'AXButton', name: 'Send', focused: false }) })
  sim.driver.perform = (kind, x, _y, value) => {
    sim.events.push(kind === 'type' ? value : x === 280 ? 'contact' : x === 496 ? 'focus' : 'send')
    return x === 200 ? 'unverified' : true
  }
  assert.equal((await sim.run()).summary, done.summary)
  assert.deepEqual(sim.events, ['open_app', 'contact', 'focus', '你好', 'approve-click', 'send'])
  assert.equal(sim.observations.length, 4)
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

test('redraw during confirmation discards the old approval and sends only once after rechecking', async () => {
  const sim = scenario('smart', [submit, submit, done], { changeAt: 1 })
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['approve-click', 'approve-click', 'click'])
})

test('background refreshes outside the target window do not cancel approval or completion', async () => {
  const sim = scenario('smart', [submit, done], { backgroundRefresh: true })
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['approve-click', 'click'])
  assert.equal(sim.observations.length, 2)
})

test('a single transition frame on returning focus does not require another approval or model call', async () => {
  const sim = scenario('smart', [submit, done], { flashAtCapture: 2 })
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['approve-click', 'click'])
  assert.equal(sim.observations.length, 2)
})

test('completed input remains read-only if the result keeps changing', async () => {
  const sim = scenario('smart', [submit, done, done, done], { backgroundRefresh: true })
  sim.driver.frontBounds = () => sim.events.includes('click') ? null : { x: 20, y: 10, width: 720, height: 540 }
  await assert.rejects(sim.run(), { code: 'unstableResult' })
  assert.deepEqual(sim.events, ['approve-click', 'click'])
})

test('a native redraw before dispatch is recoverable, but a possibly delivered action cannot be retried', async () => {
  const sim = scenario('smart', [submit, submit, done])
  let attempts = 0
  sim.driver.perform = kind => {
    if (!attempts++) return 'changed'
    sim.events.push(kind)
    return 'unverified'
  }
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['approve-click', 'approve-click', 'click'])
})

test('repeated native mismatches stop with a precise step and no input', async () => {
  const sim = scenario('smart', [submit, submit, submit])
  sim.driver.perform = () => 'changed'
  await assert.rejects(sim.run(), { code: 'targetChanged', action: { number: 1, kind: 'click' } })
  assert.deepEqual(sim.events, ['approve-click', 'approve-click', 'approve-click'])
})

test('a brief gap in foreground reporting can recover without switching applications', async () => {
  const sim = scenario('smart', [submit, done])
  let gap = true
  sim.driver.front = () => {
    if (sim.observations.length && gap) { gap = false; return 0 }
    return 10
  }
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['approve-click', 'click'])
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

const named = (target: string, x: number) => ({
  ...submit, target, x, risk: 'routine', purpose: 'Show ' + target
})
const pages = [named('General', 200), named('Display', 500), named('Colors', 800)]
function tabs(steps = pages, options: Parameters<typeof scenario>[2] = {}) {
  const sim = scenario('smart', [{ actions: steps }, done], { goal: 'Show the Colors settings', ...options })
  sim.driver.find = name => pages.filter(s => s.target === name).map(s => ({ name, x: s.x * .8, y: 300 }))
  sim.driver.inspect = x => ({ role: 'AXButton', app: 'Chat', pid: 10, window: 'w',
    name: pages.find(s => s.x * .8 === x)?.target ?? '', focused: false, secure: false })
  sim.driver.perform = kind => { sim.events.push(kind); return true }
  return sim
}

test('three verified clicks share one plan and one final read, without replaying a coordinate', async () => {
  const sim = tabs()
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['click', 'click', 'click'])
  assert.equal(sim.observations.length, 2)
})

test('a verified macOS keypad resolves symbols and digits by live button name only', async () => {
  for (const variant of ['verified', 'lookalike', 'missing', 'renamed', 'wrongRole', 'secure']) {
    const sim = tabs([named('3', 200), named('×', 800), named('=', 700)])
    sim.driver.frontName = () => '计算器'
    sim.driver.frontPath = () => variant === 'lookalike' ? '/Applications/Calculator.app' : '/System/Applications/Calculator.app'
    const labels = ['3', '乘', '等于']
    sim.driver.find = name => variant !== 'missing' && labels.includes(name)
      ? [{ name, x: 240 + labels.indexOf(name) * 80, y: 300 }] : null
    sim.driver.inspect = x => ({
      role: variant === 'wrongRole' ? 'AXRow' : 'AXButton', app: '计算器', pid: 10, window: 'w',
      name: variant === 'renamed' ? '4' : labels[(x - 240) / 80] ?? '1', focused: false, secure: variant === 'secure'
    })
    sim.driver.perform = (_, x) => { sim.events.push(String(x)); return true }
    if (variant === 'secure') await assert.rejects(sim.run(), { code: 'secureField' })
    else await sim.run()
    assert.deepEqual(sim.events, variant === 'verified' ? ['240', '320', '400'] : [], variant)
  }
})

test('a cold keypad retries an incomplete lookup locally without replaying an input', async () => {
  const sim = tabs([named('3', 200)])
  sim.driver.frontName = () => '计算器'
  sim.driver.frontPath = () => '/System/Applications/Calculator.app'
  let attempts = 0
  sim.driver.find = name => ++attempts === 1 ? null : [{ name, x: 160, y: 300 }]
  sim.driver.inspect = () => ({ role: 'AXButton', app: '计算器', pid: 10, window: 'w',
    name: '3', focused: false, secure: false })
  await sim.run()
  assert.equal(attempts, 2)
  assert.deepEqual(sim.events, ['click'])
  assert.equal(sim.observations.length, 2)
})

test('one validated expression can span more than 12 button presses only in Calculator', async () => {
  const expression = '12+34*56-78/9'
  const keys = Array.from('12加34乘56减78除9等')
  const labels = [...new Set(keys.map(k => k === '等' ? '等于' : k))]
  for (const mode of ['valid', 'foreign', 'missing', 'tooLong', 'invalid', 'changed']) {
    const proposal = { kind: 'calculate', expression: mode === 'tooLong' ? '1+'.repeat(13) + '2'
      : mode === 'invalid' ? '1+2;open()' : expression }
    const sim = scenario('smart', [proposal, proposal], { goal: '用计算器计算 ' + expression })
    sim.driver.calculatorMatches = () => true
    sim.driver.frontName = () => '计算器'
    sim.driver.frontPath = () => mode === 'foreign' ? '/Applications/Calculator.app' : '/System/Applications/Calculator.app'
    sim.driver.find = name => mode === 'missing' && name === '乘' ? []
      : [{ name, x: 80 + labels.indexOf(name) * 44, y: 300 }]
    sim.driver.inspect = x => ({ pid: 10, role: 'AXButton', app: '计算器', name: labels[(x - 80) / 44],
      window: mode === 'changed' && sim.events.length === 3 ? 'other' : 'main', focused: false, secure: false })
    sim.driver.perform = (_, x) => { sim.events.push(labels[(x - 80) / 44]); return true }
    if (mode === 'valid') {
      // Returning the proposal again after dispatch must never start it over.
      await assert.rejects(sim.run())
      assert.equal(sim.events.join(''), '12加34乘56减78除9等于')
    } else {
      await assert.rejects(sim.run())
      assert.equal(sim.events.join(''), mode === 'missing' ? '12加34' : mode === 'changed' ? '12加' : '', mode)
    }
  }
})

test('a keypad batch verifies each prefix locally and stops if it is not reflected', async () => {
  for (const failAt of ['', '11+', 'never']) {
    const proposal = { kind: 'calculate', expression: '11+2' }
    const sim = scenario('smart', [proposal, failAt === '' ? proposal : done], { goal: '用计算器计算11+2' })
    const labels = ['1', '加', '2', '等于']
    sim.driver.frontName = () => '计算器'
    sim.driver.frontPath = () => '/System/Applications/Calculator.app'
    sim.driver.find = name => [{ name, x: 80 + labels.indexOf(name) * 50, y: 200 }]
    sim.driver.inspect = x => ({ pid: 10, role: 'AXButton', app: '计算器', name: labels[(x - 80) / 50],
      window: 'main', focused: false, secure: false })
    const capturesAtPress: number[] = []
    sim.driver.perform = (_, x) => {
      capturesAtPress.push(sim.captures.length)
      sim.events.push(labels[(x - 80) / 50])
      return true
    }
    sim.driver.calculatorMatches = (_, prefix) => prefix !== failAt
    if (failAt === 'never') {
      assert.equal((await sim.run()).kind, 'done')
      assert.equal(sim.events.join(''), '11加2等于')
      assert.deepEqual(capturesAtPress, [2, 2, 2, 2, 2])
    } else {
      await assert.rejects(sim.run())
      assert.equal(sim.events.join(''), failAt ? '11加' : '')
    }
  }
})

test('a stale window, missing match or ambiguous match invalidates remaining clicks', async () => {
  for (const failure of ['window', 'missing', 'ambiguous', 'changed label']) {
    const sim = tabs()
    const { find, inspect } = sim.driver
    sim.driver.find = name => sim.events.length && failure === 'missing' ? null
      : sim.events.length && failure === 'ambiguous' ? [{ x: 30, y: 50, name }, { x: 50, y: 60, name }] : find(name)
    sim.driver.inspect = (x,y) => ({ ...inspect(x,y)!,
      ...(sim.events.length && failure === 'window' ? { window: 'another' } : {}),
      ...(sim.events.length && failure === 'changed label' ? { name: 'Delete' } : {}) })
    await sim.run()
    assert.deepEqual(sim.events, ['click'], failure)
  }
})

test('fast path binds literal text to the same newly focused editor', async () => {
  for (const switched of [true, false]) {
    const field = named('Search', 200)
    const sim = tabs([field, { ...field, kind: 'type', value: 'Colors' }])
    sim.driver.focusedField = () => sim.events.length ? { x: 160, y: 300, role: 'AXTextField' } : null
    sim.driver.inspect = () => ({ pid: 10, app: 'Chat', window: 'w', role: 'AXTextField',
      identity: switched && sim.events.length ? 'different' : 'field', name: '', focused: !!sim.events.length, secure: false })
    await sim.run()
    assert.deepEqual(sim.events, switched ? ['click'] : ['click', 'type'])
  }
})

test('separate click and type plans tolerate focus repaint only on the exact same editor', async () => {
  const field = named('Search', 200)
  const type = { ...field, kind: 'type', value: 'Colors' }
  for (const switched of [false, true]) {
    const sim = scenario('smart', [field, type, done], { goal: 'Find Colors', focusRepaint: true })
    sim.driver.focusedField = () => sim.events.length ? { role: 'AXTextArea', x: 160, y: 300 } : null
    sim.driver.inspect = () => ({ pid: 10, app: 'Chat', role: 'AXTextArea', window: 'w', name: '',
      focused: !!sim.events.length, secure: false, identity: switched && sim.events.length ? 'other' : 'search' })
    sim.driver.perform = kind => { sim.events.push(kind); return true }
    await sim.run()
    assert.deepEqual(sim.events, switched ? ['click'] : ['click', 'type'])
  }
})

test('a delayed focus notification does not drop the pending literal input', async () => {
  const field = named('Search', 200)
  const sim = tabs([field, { ...field, kind: 'type', value: 'Colors' }])
  let reads = 0
  sim.driver.focusedField = () => sim.events.length && ++reads > 1 ? { role: 'AXTextArea', x: 160, y: 300 } : null
  sim.driver.inspect = () => ({ pid: 10, app: 'Chat', window: 'w', role: 'AXTextArea',
    identity: 'search', name: '', focused: !!sim.events.length, secure: false })
  await sim.run()
  assert.deepEqual(sim.events, ['click', 'type'])
})

test('a transient obstruction before a click discards the plan and obtains fresh approval', async () => {
  const sim = scenario('smart', [submit, submit, done])
  let attempts = 0
  sim.driver.perform = kind => {
    if (!attempts++) return 'obscured'
    sim.events.push(kind)
    return true
  }
  await sim.run()
  assert.deepEqual(sim.events, ['approve-click', 'approve-click', 'click'])
})

test('an uncertain native failure reports the step without replaying input', async () => {
  for (const throws of [true, false]) {
    const sim = scenario('smart', [submit, submit])
    sim.driver.perform = kind => {
      sim.events.push(kind)
      if (throws) throw new Error('private driver message')
      return false
    }
    await assert.rejects(sim.run(), { code: 'failed', action: { number: 1, kind: 'click' } })
    assert.deepEqual(sim.events, ['approve-click', 'click'])
  }
})

test('a persistent obstruction stops after two fresh plans without clicking through', async () => {
  const reasons: string[] = []
  const sim = scenario('smart', [submit, submit, submit, submit], {
    trace: (event, fields) => { if (event === 'dispatched' && fields?.obstruction) reasons.push(fields.obstruction) }
  })
  sim.driver.perform = () => 'obscured'
  sim.driver.clickBlockReason = () => 'windowLevel'
  await assert.rejects(sim.run(), { code: 'obscured', action: { number: 1, kind: 'click' } })
  assert.deepEqual(sim.events, ['approve-click', 'approve-click', 'approve-click'])
  assert.deepEqual(reasons, ['windowLevel', 'windowLevel', 'windowLevel'])
})

test('driver refusals during typing report the reason and never repeat input', async () => {
  const type = { ...named('Search', 200), kind: 'type', value: 'Colors' }
  for (const code of ['access', 'readOnlyField', 'secureField', 'interrupted'] as const) {
    const sim = scenario('smart', [type, type], { goal: 'Find Colors' })
    sim.driver.inspect = () => ({ pid: 10, app: 'Chat', window: 'w', role: 'AXTextArea',
      name: '', focused: true, secure: false })
    sim.driver.perform = () => code
    await assert.rejects(sim.run(), { code, action: { number: 1, kind: 'type' } })
    assert.equal(sim.observations.length, 1)
  }
})

const answer = (data: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] })
const chunk = (content: string) => Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')

test('a complete low-risk prefix runs while the next streamed action is still being generated', async () => {
  const first = { ...pages[0], purpose: 'Open "a},b" settings' }
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const sim = tabs(pages, { transport(call, init) {
    if (call > 1) return answer(done)
    assert.ok(JSON.parse(String(init.body)).stream)
    return new Response(new ReadableStream({ start(controller) {
      stream = controller
      const prefix = '{"kind":"actions","actions":[' + JSON.stringify(first) + ','
      for (const char of prefix) controller.enqueue(chunk(char))
    } }))
  } })
  sim.driver.perform = kind => {
    if (!sim.events.length) {
      stream.enqueue(chunk(JSON.stringify(pages[1]) + ']}'))
      stream.enqueue(Buffer.from('data: [DONE]\n\n'))
      stream.close()
    }
    sim.events.push(kind)
    return true
  }
  await sim.run()
  assert.deepEqual(sim.events, ['click', 'click'])
  assert.equal(sim.observations.length, 2)
})

test('a truncated stream after a click can only be followed by read-only verification', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const sim = tabs(pages, { transport(call, init) {
    if (call > 1) {
      assert.match(JSON.parse(String(init.body)).messages[0].content, /Read only/)
      return answer(pages[1])
    }
    return new Response(new ReadableStream({ start(controller) {
      stream = controller
      controller.enqueue(chunk('{"actions":[' + JSON.stringify(pages[0]) + ','))
    } }))
  } })
  sim.driver.perform = kind => { sim.events.push(kind); stream.close(); return true }
  await assert.rejects(sim.run(), { code: 'unverified' })
  assert.deepEqual(sim.events, ['click'])
})

test('user intervention, cancellation or lack of native acknowledgement stops the whole queue', async () => {
  for (const reason of ['user', 'cancel', 'unverified']) {
    const controller = new AbortController()
    const sim = tabs(pages, { signal: controller.signal })
    let inputs = 0, closed = 0
    sim.driver.watchChanges = () => ({ version: () => 0, wait: async () => { if (reason === 'user') inputs++ }, close: () => { closed++ } })
    sim.driver.inputCount = () => inputs
    sim.driver.perform = kind => {
      sim.events.push(kind)
      if (reason === 'cancel') controller.abort()
      return reason === 'unverified' ? 'unverified' : true
    }
    if (reason === 'unverified') await sim.run()
    else await assert.rejects(sim.run(), reason === 'user' ? { code: 'interrupted' } : { name: 'AbortError' })
    assert.deepEqual(sim.events, ['click'])
    assert.equal(closed, 1)
  }
})

test('a swallowed browser shortcut cannot type a search into an existing field', async () => {
  const shortcut = { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+l' : 'cmd+l', purpose: 'Address' }
  const type = { ...named('Address', 160), kind: 'type', value: 'Colors' }
  const sim = scenario('full', [{ actions: [shortcut, type] }, done], { initialPid: 20, goal: 'Search for Colors' })
  sim.driver.focusedField = () => ({ role: 'AXTextField', x: 100, y: 120 })
  sim.driver.inspect = () => ({ app: 'Browser', pid: 20, role: 'AXTextField', identity: 'existing',
    window: 'w', focused: true, secure: false, name: 'Address' })
  await sim.run()
  assert.deepEqual(sim.events, ['shortcut'])
})

test('a rolling plan from a moving page is discarded before dispatch', async () => {
  const sim = tabs(pages, { changeAt: 2, transport: call => answer(call === 1 ? { actions: pages }
    : call === 2 ? named('Other', 330) : done) })
  await sim.run()
  assert.equal(sim.observations.length, 3)
  assert.deepEqual(sim.events, ['click', 'click', 'click'])
})

test('queue never treats a sensitive control as routine even with full access', async () => {
  const deleteStep = named('Delete', 500)
  const sim = scenario('full', [{ actions: [pages[0], deleteStep] }, done])
  sim.driver.inspect = x => ({ role: 'AXButton', app: 'Chat', pid: 10, window: 'w',
    name: x === 160 ? 'General' : 'Delete', focused: false, secure: false })
  sim.driver.find = name => [{ name, x: name === 'General' ? 160 : 400, y: 300 }]
  sim.driver.perform = kind => { sim.events.push(kind); return true }
  await sim.run()
  assert.deepEqual(sim.events, ['click'])
})

test('malformed buffered plans cannot smuggle approval, completion, text or a fifth action', async () => {
  const first = pages[0]
  const type = { ...first, kind: 'type', value: 'Colors' }
  for (const bad of [
    { actions: [...pages, first, first] }, { actions: [first, done] }, { actions: pages, approved: true },
    { actions: [first, { ...type, value: 'unrequested' }] }, { actions: [first, type, pages[1]] },
    { actions: [first, { ...pages[1], kind: 'key', value: 'enter' }] }, { actions: [first, submit] }
  ]) {
    const sim = tabs(pages, { transport: call => answer(call === 1 ? bad : done) })
    await sim.run()
    assert.deepEqual(sim.events, [])
  }
})

test('the next click uses the live accessible center even with zero coordinates in the stream', async () => {
  const sim = tabs([pages[0], { ...pages[1], x: 0, y: 0 }])
  const points: number[] = []
  sim.driver.perform = (kind, x) => { sim.events.push(kind); points.push(x); return true }
  await sim.run()
  assert.deepEqual(points, [160, 400])
})

test('a protected field always stops a batched editor action at the native boundary', async () => {
  const sim = tabs()
  const inspect = sim.driver.inspect
  sim.driver.inspect = (x, y) => ({ ...inspect(x,y)!, secure: !!sim.events.length })
  await assert.rejects(sim.run(), { code: 'secureField' })
  assert.deepEqual(sim.events, ['click'])
})

test('a content field named Address cannot impersonate the browser toolbar', async () => {
  for (const toolbar of [false, true]) {
    const shortcut = { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+l' : 'cmd+l', purpose: 'Address' }
    const type = { ...named('Address', 0), kind: 'type', value: 'Colors', y: 0 }
    const sim = scenario('smart', [{ kind: 'actions', actions: [shortcut, type] }, done],
      { initialPid: 20, goal: 'Search for Colors' })
    sim.driver.focusedField = () => sim.events.length ? { role: 'AXTextField', x: 100, y: 120 } : null
    sim.driver.inspect = () => ({ app: 'Browser', pid: 20, role: 'AXTextField', identity: 'new', toolbar,
      window: 'w', focused: true, secure: false, name: 'Address' })
    sim.driver.perform = kind => { sim.events.push(kind); return true }
    await sim.run()
    assert.deepEqual(sim.events, toolbar ? ['shortcut', 'type'] : ['shortcut'])
  }
})

test('diagnostics distinguish denied shortcuts, repeated clicks and no new input', async () => {
  const traces: { event: string; reason?: string; code?: string; result?: string | boolean }[] = []
  const trace: TaskTrace = (event, fields) => traces.push({ event, ...fields })
  const search = { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+f' : 'cmd+f', purpose: 'Find' }
  const sim = scenario('smart', [search, search, search], { trace })
  await assert.rejects(sim.run(), { code: 'duplicate' })
  assert.equal(traces.filter(t => t.reason === 'nonBrowser').length, 3)
  assert.equal(traces.some(t => t.event === 'dispatch'), false)
  assert.equal(traces.at(-1)?.code, 'duplicate')
  traces.length = 0
  const clicks = scenario('smart', [pages[0], pages[0], pages[0]], { trace })
  clicks.driver.inspect = () => ({ role: 'AXButton', pid: 10, window: 'w', name: 'General',
    app: 'Chat', secure: false, focused: false })
  clicks.driver.perform = kind => { clicks.events.push(kind); return true }
  await assert.rejects(clicks.run(), { code: 'duplicate' })
  assert.equal(traces.filter(t => t.reason === 'repeatedInput').length, 2)
  assert.equal(traces.filter(t => t.event === 'dispatch').length, 1)
  assert.equal(traces.at(-1)?.result, 'failed')
})

test('an already active app in an explicit launch is not a failed model attempt', async () => {
  const trace: string[] = []
  const open = { kind: 'open_app', name: '钉钉' }
  const sim = scenario('smart', [open, { kind: 'blocked', summary: 'Waiting for a contact', marks: [] }],
    { initialPid: 20, goal: '打开钉钉，找到测试联系人', trace: (event, fields) => trace.push(fields?.reason ?? event) })
  sim.driver.applications = () => [{ names: ['钉钉'], path: '/Browser.app' }]
  sim.driver.isBrowser = () => false
  assert.equal((await sim.run()).kind, 'blocked', trace.join(' -> '))
  assert.deepEqual(sim.events, [])
  assert.equal(trace.filter(item => item === 'repeatedApp').length, 1)
  assert.equal(trace.filter(item => item === 'plan').length, 2)
  const loop = scenario('smart', [open, open], { initialPid: 20, goal: '打开钉钉，找到测试联系人' })
  loop.driver.applications = sim.driver.applications
  loop.driver.isBrowser = sim.driver.isBrowser
  await assert.rejects(loop.run(), { code: 'duplicate' })
  assert.deepEqual(loop.events, [])
})

test('provider failures report HTTP status and plan timing without private request or response data', async () => {
  const rows: { event: string; plan?: number; status?: number; durationMs?: number; code?: string }[] = []
  const sim = scenario('smart', [], {
    goal: 'private-goal',
    trace: (event, fields) => rows.push({ event, ...fields }),
    transport: () => new Response('private-provider-error', { status: 429 })
  })
  await assert.rejects(sim.run(), { key: 'rateLimit' })
  assert.deepEqual(rows.map(row => row.event), ['start', 'capture', 'plan', 'http', 'response', 'end'])
  assert.equal(rows[3].status, 429)
  assert.equal(rows[4].plan, rows[3].plan)
  assert.ok(Number.isFinite(rows[4].durationMs))
  assert.equal(rows[5].code, 'rateLimit')
  assert.doesNotMatch(JSON.stringify(rows), /private-|example.org|image_url/)
  assert.deepEqual(sim.events, [])
})

function lookup(replies: object[], options: { goal?: string; signal?: AbortSignal; abort?: () => void; late?: boolean } = {}) {
  const type = { ...named('Search', 491), kind: 'type', value: 'Taylor', y: 124 }
  const requests: { system: string; stream: boolean; shade: number }[] = []
  const traces: { event: string; reason?: string; issue?: string; verifyOnly?: boolean }[] = []
  let waits = 0
  const sim = scenario('full', [], {
    goal: options.goal ?? '打开钉钉，找到Taylor', signal: options.signal,
    trace: (event, fields) => traces.push({ event, ...fields }),
    transport: (call, init) => {
      const { stream, messages } = JSON.parse(String(init.body))
      const url = messages[1].content[1].image_url.url
      requests.push({ system: messages[0].content, stream, shade: Buffer.from(url.split(',')[1], 'base64')[0] })
      return answer(call === 1 ? type : replies.shift())
    },
    searchFrame: () => options.late && requests.length >= 2 ? 220 : waits < 3 ? 0 : 100
  })
  sim.driver.applications = () => [{ names: ['钉钉'], path: '/Chat.app' }]
  sim.driver.inspect = () => ({ role: 'AXTextField', app: 'Chat', pid: 10, window: 'w', name: '',
    focused: true, secure: false })
  sim.driver.focusedField = () => ({ role: 'AXTextField', x: 393, y: 74 })
  sim.driver.perform = kind => { sim.events.push(kind); return true }
  sim.driver.watchChanges = () => ({ version: () => 0, close: () => {}, wait: async () => {
    if (++waits === 2) options.abort?.()
  } })
  return { ...sim, requests, traces }
}

test('a find-only request waits past the input repaint, then verifies the matching row without more actions', async () => {
  const sim = lookup([done])
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.events, ['type'])
  assert.equal(sim.requests.length, 2)
  assert.equal(sim.requests[1].shade, 100)
  assert.match(sim.requests[1].system, /Read only/)
  assert.match(sim.requests[1].system, /result row/)
  assert.equal(sim.requests[1].stream, false)
  assert.ok(sim.traces.some(row => row.event === 'wait' && row.reason === 'settled'))
})

test('a result arriving during a negative lookup verdict triggers a fresh read, never another input', async () => {
  const sim = lookup([{ kind: 'blocked', summary: 'Still loading', marks: [] }, done], { late: true })
  assert.equal((await sim.run()).kind, 'done')
  assert.deepEqual(sim.requests.map(r => r.shade), [0, 100, 220])
  assert.deepEqual(sim.events, ['type'])
})

test('lookup waits can be cancelled and a compound request still allows the next planned step', async () => {
  const controller = new AbortController()
  const cancelled = lookup([done], { signal: controller.signal, abort: () => controller.abort() })
  await assert.rejects(cancelled.run(), { name: 'AbortError' })
  assert.deepEqual(cancelled.events, ['type'])
  assert.equal(cancelled.requests.length, 1)
  const compound = lookup([done], { goal: '打开钉钉，找到Taylor，然后打开会话' })
  await compound.run()
  assert.equal(compound.requests[1].stream, true)
})

test('invalid lookup evidence retries read-only and records a safe diagnostic without dispatching a click', async () => {
  const sim = lookup([{ ...done, marks: [] }, done])
  await sim.run()
  assert.deepEqual(sim.events, ['type'])
  assert.ok(sim.traces.some(row => row.event === 'retry' && row.issue === 'evidence' && row.verifyOnly))
  assert.deepEqual(sim.requests.map(r => r.stream), [true, false, false])
  const action = lookup([submit])
  await assert.rejects(action.run(), { code: 'unverified' })
  assert.deepEqual(action.events, ['type'])
})

test('the typed query is not a search result and may only be corrected with a fresh read', async () => {
  const field = { ...done, marks: [{ ...proof, type: 'rect', x1: 450, x2: 520, y1: 113, y2: 134 }] }
  const sim = lookup([field, done])
  const result = await sim.run()
  assert.equal(sim.requests.length, 3)
  assert.ok(result.marks[0].y1 > 150)
  assert.deepEqual(sim.events, ['type'])
  const repeated = lookup([field, field])
  await assert.rejects(repeated.run(), { code: 'unverified' })
  assert.deepEqual(repeated.events, ['type'])
})
