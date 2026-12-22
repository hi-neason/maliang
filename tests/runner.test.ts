import assert from 'node:assert/strict'
import test from 'node:test'
import type { Display, NativeImage } from 'electron'
import { defaultAppearance, type ApprovalMode, type TaskStatus } from '../src/shared'
import type { Driver } from '../src/main/computer/driver'
import { runComputerTask } from '../src/main/computer/runner'

// A changed synthetic frame stands in for an editor clearing after a click.
// Neither native input nor a real model is reachable from these tests.
function frame(shade: number): NativeImage {
  const image = {
    getSize: () => ({ width: 800, height: 600 }),
    crop: () => image, resize: () => image,
    toJPEG: () => Buffer.of(shade), toBitmap: () => Buffer.alloc(1024, shade)
  }
  return image as unknown as NativeImage
}

const submit = { kind: 'click', x: 250, y: 500, value: '', target: 'Send', purpose: 'Send the draft', risk: 'sensitive' }
const done = { kind: 'done', summary: 'New message visible', marks: [] }
function scenario(approvalMode: ApprovalMode, decisions: object[]) {
  let pid = 10
  const events: string[] = []
  const phases: TaskStatus['phase'][] = []
  const driver: Driver = {
    front: () => pid, frontPath: () => pid === 20 ? '/Browser.app' : '/Chat.app',
    frontName: () => pid === 20 ? 'Browser' : 'Chat',
    previous: () => pid, restore: () => true, inputCount: () => 0, isBrowser: () => pid === 20,
    applications: () => [{ names: ['Browser'], aliases: ['Navigator'], path: '/Browser.app' }],
    openSearch: () => { events.push('web_search'); return true },
    shortcut: () => { events.push('shortcut'); return true },
    inspect: () => ({ role: 'AXButton', app: 'Chat', pid, window: 'w', name: 'Send', focused: false, secure: false }),
    perform: kind => { events.push(kind); return 'unverified' },
    windowAt: () => null, find: () => null, focusedField: () => null
  }
  const run = () => runComputerTask({
    config: { ...defaultAppearance, approvalMode, baseUrl: 'https://example.org/v1', model: 'vision', language: 'en', apiKey: '' },
    display: { bounds: { x: 0, y: 0, width: 800, height: 600 } } as Display,
    goal: 'Send the draft. Open Browser and search Baidu for books.', marks: [],
    signal: AbortSignal.timeout(10000),
    transport: async () => Response.json({ choices: [{ message: { content: JSON.stringify(decisions.shift()) } }] }),
    present: status => phases.push(status.phase), hide: () => {},
    confirm: async status => { events.push('approve-' + status.kind) },
    choose: async () => assert.fail('unexpected choice'), chooseApp: async () => assert.fail('unexpected app choice')
  }, {
    getDriver: async () => driver, trusted: () => true, appIcon: async () => undefined,
    open: async () => { events.push('open_app'); pid = 20; return '' },
    captureImage: async () => frame(60 * events.filter(item => !item.startsWith('approve-')).length)
  })
  return { events, phases, run }
}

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
    { kind: 'shortcut', value: 'cmd+f', purpose: 'Find on page' }, done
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
    { kind: 'shortcut', value: 'cmd+f', purpose: 'Find on page' }, done
  ])
  await run()
  assert.deepEqual(events, ['approve-open_app', 'open_app', 'approve-web_search', 'web_search', 'approve-shortcut', 'shortcut'])
})
