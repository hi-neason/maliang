import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultAppearance, resolveApprovalMode, type Preferences } from '../src/shared'
import { choiceIndex, matchingControls, needsInterpretation } from '../src/main/computer/choices'
import { activateApplication, resolveApplication, searchName } from '../src/main/computer/launch'
import { basicExpression, identify, interpretChoice, plan, type Step } from '../src/main/computer/planner'
import { applyApprovalMode, assess, type Assessment } from '../src/main/computer/policy'
import type { Target } from '../src/main/computer/driver'

const config: Preferences = {
  ...defaultAppearance, language: 'en', approvalMode: 'smart', model: 'vision', apiKey: '', baseUrl: 'https://example.org/v1'
}
const goal = 'Open Settings'
test('basic keypad notation folds only exact integer groups without changing precedence', () => {
  assert.equal(basicExpression('20/(80-60)'), '20/20')
  assert.equal(basicExpression('3 × (7 + 2) / (6 ÷ 2)'), '3*9/3')
  assert.equal(basicExpression('8/((7-3)*2)'), '8/8')
  assert.equal(basicExpression('1.5−2*3'), '1.5-2*3')
  for (const bad of ['3(1+2)', '(1+2)4', '4/(1/3)', '4/(1-3)', '5+(4/0)', '2+3\n', '1 2+3',
    '1+2=3', '2+sin(1)', '4/(2+)', '3+4;cmd', '(3+2)', '1+'.repeat(12)+'3']) {
    assert.equal(basicExpression(bad), undefined, bad)
  }
})
const click: Step = {
  kind: 'click', x: 100, y: 70, value: '', target: 'Settings', purpose: goal, risk: 'routine'
}
const button: Target = {
  app: 'Example', pid: 123, window: '1', role: 'AXButton', name: '', focused: false, secure: false
}
const match: Assessment = { name: 'Settings', confidence: .98, risk: 'routine' }
const reply = (data: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] })

test('approval modes change prompts but never override protected targets', () => {
  for (const invalid of [undefined, null, true, 'FULL', ['full'], 'unknown']) assert.equal(resolveApprovalMode(invalid), 'smart')
  const send = assess('Send', click, { ...button, name: 'Send' })
  const protectedField = assess(goal, click, { ...button, secure: true })
  for (const mode of ['always', 'smart', 'full'] as const) {
    assert.equal(resolveApprovalMode(mode), mode)
    assert.equal(applyApprovalMode(mode, 'allow'), mode === 'always' ? 'confirm' : 'allow')
    assert.equal(applyApprovalMode(mode, send), mode === 'full' ? 'allow' : 'confirm')
    assert.equal(applyApprovalMode(mode, protectedField), 'secureField')
  }
})

test('an unnamed or generic button needs a high-confidence matching navigation review', () => {
  for (const name of ['', 'Button', '⚙']) {
    const target = { ...button, name }
    assert.equal(assess(goal, click, target), 'confirm')
    assert.equal(assess(goal, click, target, match), 'allow')
    assert.equal(assess(goal, click, target, { ...match, confidence: .7 }), 'confirm')
    assert.equal(assess(goal, click, target, { ...match, name: 'Back' }), 'confirm')
    assert.equal(assess(goal, click, target, { ...match, risk: 'uncertain' }), 'confirm')
    assert.equal(assess(goal, { ...click, risk: 'sensitive' }, target, match), 'confirm')
  }
})

test('a routine label from the planner cannot waive a consequential step', () => {
  for (const name of ['Send', 'Delete', 'Pay', 'Submit', 'Confirm']) {
    assert.equal(assess(goal, click, { ...button, name }), 'confirm')
    assert.equal(assess(goal, click, button, { ...match, name }), 'confirm')
    assert.equal(assess(name, click, button, match), 'confirm')
  }
  assert.equal(assess(goal, click, { ...button, name: 'Settings' }), 'allow')
  assert.equal(assess(goal, click, { ...button, secure: true }, match), 'secureField')
  assert.equal(assess(goal, click, { ...button, app: 'Terminal' }, match), 'restrictedApp')
})

test('input must be literal, focused and editable and Enter needs separate approval', () => {
  const field = { ...button, focused: true, role: 'AXSearchField' }
  const type: Step = { ...click, kind: 'type', value: 'Settings' }
  assert.equal(assess(goal, type, field), 'allow')
  assert.equal(assess(goal, type, { ...field, focused: false }), 'fieldNotFocused')
  assert.equal(assess(goal, { ...type, value: 'invented' }, field), 'nonLiteralText')
  assert.equal(assess(goal, { ...type, kind: 'key', value: 'enter' }, field), 'confirm')
})

test('focusing a verified editor is distinct from sending its contents', () => {
  const field = { ...button, role: 'AXTextArea' }
  const focus = { ...click, target: 'Message', purpose: 'Focus the editor' }
  assert.equal(assess('Send hello', focus, field), 'allow')
  assert.equal(assess('Send hello', focus, { ...field, secure: true }), 'secureField')
  assert.equal(assess('Send hello', { ...focus, risk: 'uncertain' }, field), 'confirm')
  assert.equal(assess('Send hello', { ...focus, kind: 'key', value: 'enter' }, { ...field, focused: true }), 'confirm')
})

test('literal draft text in a verified focused editor does not require submit approval', () => {
  const request = 'Send Taylor “hello”'
  const draft: Step = { ...click, kind: 'type', target: 'Message composer', purpose: 'Draft the greeting', value: 'hello' }
  const editor = { ...button, focused: true, role: 'AXTextArea' }
  assert.equal(assess(request, draft, editor), 'allow')
  assert.equal(assess(request, draft, { ...editor, role: 'AXTextField' }), 'allow')
  assert.equal(assess(request, draft, { ...editor, role: 'AXComboBox' }), 'confirm')
  assert.equal(assess(request, draft, { ...editor, role: 'AXButton' }), 'notEditable')
  assert.equal(assess(request, draft, { ...editor, focused: false }), 'fieldNotFocused')
  assert.equal(assess(request, draft, { ...editor, secure: true }), 'secureField')
  assert.equal(assess(request, { ...draft, value: 'changed' }, editor), 'nonLiteralText')
  assert.equal(assess(request, { ...draft, risk: 'uncertain' }, editor), 'confirm')
  assert.equal(assess(request, { ...draft, kind: 'key', value: 'enter' }, editor), 'confirm')
  assert.equal(assess(request, { ...click, target: 'Send' }, { ...button, name: 'Send' }), 'confirm')
})

test('review uses two images and does not receive the planner guess', async () => {
  const signal = new AbortController().signal
  const result = await identify(config, 'Open the menu', 'full', { url: 'detail', x: 500, y: 200 }, click, signal, async (_, init) => {
    const content = JSON.parse(String(init.body)).messages[1].content
    assert.deepEqual(JSON.parse(content[0].text), { goal: 'Open the menu', kind: 'click', x: 100, y: 70, detailPoint: { x: 500, y: 200 } })
    assert.equal(content[1].image_url.url, 'full')
    assert.equal(content[2].image_url.url, 'detail')
    return reply(match)
  })
  assert.deepEqual(result, match)
})

test('invalid action batches, keys, hidden controls and coordinates fail closed', async () => {
  const run = (data: unknown) => plan(config, goal, 'frame', [], [], new AbortController().signal, async () => reply(data))
  for (const action of [[click], { ...click, x: -1 }, { ...click, y: 1001 }, { ...click, approved: true },
    { ...click, kind: 'key', value: 'escape' }, { ...click, kind: 'type', value: 'line\nbreak' },
    { ...click, kind: 'scroll', value: '900' }, { ...click, kind: 'shell' }]) {
    await assert.rejects(run(action))
  }
  assert.deepEqual(await run(click), click)
  const mark = { type: 'underline', x1: 100, y1: 60, x2: 240, y2: 80, color: 'blue' }
  const done = { kind: 'done', summary: 'Settings is visible', marks: [mark] }
  const rect = { ...mark, type: 'rect', label: done.summary, weight: 'bold' }
  assert.deepEqual(await run(done), { ...done, marks: [rect] })
  const circle = { ...rect, type: 'circle', label: 'Settings found' }
  assert.deepEqual(await run({ ...done, marks: [circle] }), { ...done, marks: [circle] })
  const explicit = await plan(config, 'Underline Settings', 'frame', [], [], new AbortController().signal, async () => reply(done))
  assert.deepEqual(explicit, done)
  const negative = await plan(config, '不要用下划线', 'frame', [], [], new AbortController().signal, async () => reply(done))
  assert.deepEqual(negative, { ...done, marks: [rect] })
  await assert.rejects(run({ ...done, marks: [{ ...mark, type: 'redact' }] }))
})

test('the model chooses an app from an unrestricted natural language goal, paths stay local', async () => {
  const app = { path: '/Applications/DingTalk.app', names: ['DingTalk', '钉钉'] }
  const open = { kind: 'open_app', name: '钉钉' }
  const run = (data: unknown) => plan(config, 'I need to catch up on project chats', 'frame', [], [],
    new AbortController().signal, async () => reply(data))
  assert.deepEqual(await run(open), open)
  assert.deepEqual(await run({ ...open, finishOnActivation: true }), open)
  await assert.rejects(run({ ...open, finishOnActivation: 'true' }))
  assert.deepEqual(resolveApplication(open.name, [app]), [app])
  assert.deepEqual(resolveApplication('dingtalk', [app]), [app])
  assert.equal(resolveApplication('DingTalk', [app, { ...app, path: '/other/DingTalk.app' }]).length, 2)
  for (const name of ['Ding', 'DingTalk --args', '/Applications/DingTalk.app', 'https://example.org']) {
    assert.deepEqual(resolveApplication(name, [app]), [])
  }
  await assert.rejects(run({ ...open, name: app.path }))
  await assert.rejects(run({ ...open, url: 'https://example.org' }))
})

test('target choices contain no runnable input or implied approval', async () => {
  const run = (data: unknown) => plan(config, goal, 'frame', [], [], new AbortController().signal, async () => reply(data))
  const first = { x: 300, y: 250, target: 'Team settings', risk: 'routine' }
  const second = { ...first, x: 700, target: 'Personal settings' }
  const choose = { kind: 'choose', question: 'Which settings?', purpose: goal, options: [first, second] }
  const decision = await run(choose)
  assert.equal(decision.kind, 'choose')
  if (decision.kind !== 'choose') return
  assert.equal(choiceIndex('right', decision.options), 1)
  assert.equal(choiceIndex('第一个', decision.options), 0)
  assert.equal(choiceIndex('2', decision.options), 1)
  assert.equal(choiceIndex('team settings', decision.options), 0)
  assert.equal(choiceIndex('top', decision.options), -1)
  assert.equal(choiceIndex('3', decision.options), -1)
  assert.equal(assess(goal, decision.options[0], { ...button, name: 'Delete' }), 'confirm')
  assert.equal(assess(goal, click, { ...button, role: 'WindowPoint' }, match), 'confirm')
  for (const options of [[first], [first, first], [first, { ...second, value: 'x' }],
    [first, { ...second, approved: true }], [first, { ...second, x: 1001 }]]) {
    await assert.rejects(run({ ...choose, options }))
  }
})

test('live duplicate controls are mapped to the selected display and ambiguous replies stay paused', () => {
  const bounds = { x: -1000, y: 0, width: 1000, height: 500 }
  const top = { name: 'Settings', x: -100, y: 100 }
  const options = matchingControls(click, bounds, [{ ...top, y: 300 }, top])
  assert.deepEqual(options.map(({ x, y }) => [x, y]), [[900, 200], [900, 600]])
  assert.equal(choiceIndex('Settings', options), -1)
  assert.equal(choiceIndex('left', options), -1)
  assert.equal(choiceIndex('下面那个', options), 1)
  assert.deepEqual(matchingControls(click, bounds, [top, { ...top, x: 20 }]), [])
  assert.deepEqual(matchingControls(click, bounds, null), [])
})

test('clarifying descriptions can only select a valid shown option', async () => {
  const options = [click, { ...click, x: 700 }]
  assert.equal(needsInterpretation('Settings', options), false)
  assert.equal(needsInterpretation('top', options), false)
  assert.equal(needsInterpretation('by the avatar', options), true)
  const resolve = (result: unknown) => interpretChoice(config, 'frame', options, 'by the avatar',
    new AbortController().signal, async () => reply(result))
  assert.equal(await resolve({ index: 2 }), 1)
  assert.equal(await resolve({ index: 0 }), -1)
  await assert.rejects(resolve({ index: 3 }))
  await assert.rejects(resolve({ index: 1, action: 'click' }))
})

test('application searches use local names and verified short names without a per-app list', () => {
  const app = { path: '/Applications/DingTalk.app', names: ['DingTalk', '钉钉'] }
  assert.equal(searchName(app, 'DingTalk', '在钉钉里查看通知设置'), '钉钉')
  const browser = { path: '/Applications/Google Chrome.app', names: ['Google Chrome'], id: 'com.google.Chrome' }
  assert.deepEqual(resolveApplication('Chrome', [browser]), [browser])
  assert.equal(searchName(browser, 'Google Chrome', '用Chrome搜索中国'), 'Chrome')
  assert.deepEqual(resolveApplication('Chrom', [browser]), [])
  assert.deepEqual(resolveApplication('Chrome', [{ ...browser, id: 'org.example.toolbox' }]), [])
  const exact = { path: '/Applications/Chrome.app', names: ['Chrome'] }
  assert.deepEqual(resolveApplication('Chrome', [exact, browser]), [exact])
})

test('declared aliases match exactly after primary names and before inferred short names', () => {
  const renamed = { path: '/Applications/Studio.app', names: ['Studio'], aliases: ['Notebook', '笔记本'] }
  const original = { path: '/Applications/Notebook.app', names: ['Notebook'] }
  const other = { path: '/Applications/Writer.app', names: ['Writer'], aliases: ['Notebook'] }
  const inferred = { path: '/Applications/My Notebook.app', names: ['My Notebook'], id: 'org.example.Notebook' }
  assert.deepEqual(resolveApplication('notebook', [renamed, inferred]), [renamed])
  assert.deepEqual(resolveApplication('笔记本.app', [renamed]), [renamed])
  assert.deepEqual(resolveApplication('Notebook', [renamed, original]), [original])
  assert.deepEqual(resolveApplication('Notebook', [renamed, other]), [renamed, other])
  assert.deepEqual(resolveApplication('Note', [renamed]), [])
  assert.deepEqual(resolveApplication('Notebook', [inferred, { ...renamed, aliases: [] }]), [inferred])
  assert.equal(searchName(renamed, 'Studio', '打开笔记本'), '笔记本')
})

test('activation opens the selected bundle once and waits for its exact foreground path', async () => {
  const path = '/Applications/Example.app'
  const calls: string[] = []
  let reads = 0
  const driver = {
    front: () => ++reads > 1 ? 52 : 41,
    frontPath: () => reads > 1 ? path : '/Applications/Previous.app',
    inputCount: () => 3
  }
  const result = await activateApplication(driver, path, new AbortController().signal, async candidate => {
    calls.push(candidate)
    return ''
  })
  assert.equal(result, 52)
  assert.deepEqual(calls, [path])
})

test('cancellation, real user input, or a different foreground app prevents follow-up input', async () => {
  const controller = new AbortController()
  const path = '/Applications/Example.app'
  let inputs = 2
  let foreground = 53
  const driver = { front: () => foreground, frontPath: () => '/other/Example.app', inputCount: () => inputs }
  assert.equal(await activateApplication(driver, path, controller.signal, async () => {
    inputs++
    return ''
  }), 'interrupted')
  assert.equal(await activateApplication(driver, path, controller.signal, async () => {
    foreground++
    return ''
  }), 'stale')
  controller.abort()
  await assert.rejects(activateApplication(driver, path, controller.signal, async () => assert.fail('cancelled')))
})

test('only fixed browser navigation shortcuts can be requested and shortcuts carry no arbitrary input', async () => {
  const run = (data: unknown) => plan(config, goal, 'frame', [], [], new AbortController().signal, async () => reply(data))
  const action = { kind: 'shortcut', value: process.platform === 'win32' ? 'ctrl+l' : 'cmd+l', purpose: 'Focus the address bar' }
  assert.deepEqual(await run(action), action)
  await assert.rejects(run({ ...action, value: 'cmd+space' }))
  await assert.rejects(run({ ...action, value: 'cmd+q' }))
  await assert.rejects(run({ ...action, text: 'extra' }))
})

test('verified list navigation is automatic while a consequential row still needs approval', () => {
  const row = { ...button, role: 'AXRow', name: 'Taylor' }
  const pick = { ...click, target: 'Taylor (contact)', purpose: 'Open the selected conversation' }
  assert.equal(assess('Message Taylor', pick, row), 'allow')
  assert.equal(assess('Message Taylor', pick, { ...row, name: 'Alex' }), 'confirm')
  assert.equal(assess('Message Taylor', { ...pick, risk: 'sensitive' }, row), 'confirm')
  assert.equal(assess('Message Taylor', { ...pick, purpose: 'Send message' }, row), 'confirm')
  const caption = { ...row, role: 'AXStaticText' }
  const exact = { ...pick, target: 'Taylor' }
  assert.equal(assess('Message Taylor', exact, caption), 'allow')
  assert.equal(assess('Message Alex', exact, caption), 'confirm')
  assert.equal(assess('Message Taylor', pick, caption), 'confirm')
})
