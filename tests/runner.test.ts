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
  blankCaptures?: number; signal?: AbortSignal; transport?: (call: number, init: RequestInit) => Response | Promise<Response>
  backgroundRefresh?: boolean; flashAtCapture?: number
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
      if (events.includes('web_search') && captures.length <= (options.blankCaptures ?? 0) + 1) return frame(255, true)
      const shade = 60 * events.filter(item => !item.startsWith('approve-')).length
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
