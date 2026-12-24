import assert from 'node:assert/strict'
import test from 'node:test'
import { annotate, request, testConnection, validateConfig, type Transport } from '../src/main/vision'

const config = { baseUrl: 'https://example.org/v1/', apiKey: 'secret', model: 'vision' }
const mark = { type: 'underline', color: 'red', x1: 0, y1: 420, x2: 1000, y2: 440 }
const image = 'data:image/jpeg;base64,aW1hZ2U='
const run = () => annotate(config, 'Mark the date', image, new AbortController().signal)
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] })
const flash = { ...config, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash' }

const event = (content: string) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + '\r\n\r\n'
const stream = (transport: Transport, onDelta: (text: string) => void, signal = new AbortController().signal) =>
  request(flash, 'Plan', 'Test', image, signal, transport, { structured: true, onDelta })

test('streaming emits incremental UTF-8 text before completion, skipping keepalives, reasoning and usage', async () => {
  const pieces: string[] = []
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  const result = stream(async (_, init) => {
    const sent = JSON.parse(String(init.body))
    assert.equal(sent.stream, true)
    assert.deepEqual(sent.thinking, { type: 'disabled' })
    assert.deepEqual(sent.response_format, { type: 'json_object' })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  }, piece => pieces.push(piece))
  const first = ': keep-alive\n\ndata: {"choices":[{"delta":{"reasoning_content":"hidden"}}]}\n\n' + event('搜')
  for (const byte of encoder.encode(first)) controller.enqueue(Uint8Array.of(byte))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(pieces, ['搜'])
  controller.enqueue(encoder.encode(event('索') + 'data: {"choices":[],"usage":{}}\n\ndata: [DONE]\n\n'))
  assert.equal(await result, '搜索')
  assert.deepEqual(pieces, ['搜', '索'])
})

test('plain JSON works with streaming requested and only explicit stream rejection retries without streaming', async () => {
  for (const unsupported of [false, true]) {
    const attempts: boolean[] = []
    const pieces: string[] = []
    const result = await stream(async (_, init) => {
      const sent = JSON.parse(String(init.body))
      attempts.push(sent.stream)
      if (unsupported && sent.stream) return Response.json({ error: { message: 'Streaming is not supported' } }, { status: 400 })
      return reply('{"actions":[]}')
    }, piece => pieces.push(piece))
    assert.deepEqual(attempts, unsupported ? [true, false] : [true])
    assert.deepEqual(pieces, [])
    assert.equal(result, '{"actions":[]}')
  }
  let calls = 0
  await assert.rejects(stream(async () => {
    calls++
    return new Response('unsupported image', { status: 422 })
  }, () => assert.fail()), { key: 'rejected' })
  assert.equal(calls, 1)
})

test('truncated, filtered, malformed and oversized streams never restart after any delta', async () => {
  for (const tail of ['', 'data: secret\n\n', 'data: {"error":{"message":"secret"}}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n', 'x'.repeat(130 * 1024)]) {
    let calls = 0
    const pieces: string[] = []
    await assert.rejects(stream(async () => {
      calls++
      return new Response(event('first') + tail)
    }, piece => pieces.push(piece)), { key: tail.length > 128 * 1024 ? 'tooLarge' : 'invalidReply' })
    assert.equal(calls, 1)
    if (tail.length <= 128 * 1024) assert.deepEqual(pieces, ['first'])
  }
})

test('cancelling an active stream prevents later deltas in the same packet from reaching the planner', async () => {
  const user = new AbortController()
  const pieces: string[] = []
  await assert.rejects(stream(async () => new Response(event('first') + event('second') + 'data: [DONE]\n\n'),
    piece => { pieces.push(piece); user.abort() }, user.signal), { key: 'cancelled' })
  assert.deepEqual(pieces, ['first'])
})

test('aborting a waiting planner closes a stalled response even if the transport ignores the signal', async () => {
  const user = new AbortController()
  let cancelled = false
  const result = stream(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(event('first'))) },
    cancel() { cancelled = true }
  })), () => setImmediate(() => user.abort()), user.signal)
  await assert.rejects(result, { key: 'cancelled' })
  assert.equal(cancelled, true)
})

test('only structured requests on official DeepSeek V4 Flash use fast JSON mode and the longer deadline', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal)
  const signal = new AbortController().signal
  const check = (fast: boolean, output: unknown = { marks: [] }): Transport => async (_, init) => {
    const body = JSON.parse(String(init.body))
    assert.deepEqual(body.thinking, fast ? { type: 'disabled' } : undefined)
    assert.deepEqual(body.response_format, fast ? { type: 'json_object' } : undefined)
    assert.equal(body.temperature, fast ? 0 : undefined)
    assert.equal(timeout.mock.calls.at(-1)?.arguments[0], fast ? 120_000 : 60_000)
    return reply(JSON.stringify(output))
  }
  const [first] = await annotate(flash, 'Mark the date', image, signal, check(true, { marks: [mark] }))
  await annotate({ ...flash, baseUrl: flash.baseUrl + '/chat/completions' }, 'Remove it', image, signal,
    check(true, { add: [], update: [], remove: [1] }), [first])
  await annotate({ ...flash, baseUrl: 'https://api.deepseek.com.example.org' }, 'Test', image, signal, check(false))
  await annotate({ ...flash, model: 'another-model' }, 'Test', image, signal, check(false))
  await request(flash, 'Plan', 'Test', image, signal, check(false))
})

test('DeepSeek JSON mode rejects arrays, fenced objects and conflicting result formats', async () => {
  const data = JSON.stringify({ marks: [mark] })
  for (const content of [JSON.stringify([mark]), '```json\n' + data + '\n```', JSON.stringify({ marks: [mark], remove: [1] })]) {
    await assert.rejects(annotate(flash, '第14行代码', image, new AbortController().signal,
      async () => reply(content)), /Invalid mark/)
  }
})

test('explanations address existing shapes by ID, even when captions repeat or empty arrays are omitted', async () => {
  const first = { ...mark, type: 'rect' as const, color: 'purple' as const, label: '项目文件变更' }
  const second = { ...first, color: 'orange' as const, y1: 640, y2: 740 }
  const mask = { ...first, type: 'redact' as const, color: 'black' as const, label: undefined }
  const current = [first, mask, second]
  const update = [{ id: 3, label: '展示库存和页面的改动。' }, { id: 1, label: '展示结算功能的改动。' }]
  for (const response of [{ update }, { add: [], update, remove: [] }]) {
    const result = await annotate(flash, '给出文字解释', image, new AbortController().signal, async (_, init) => {
      const { messages } = JSON.parse(String(init.body))
      assert.match(messages[0].content, /explanation.*caption edit/i)
      const input = JSON.parse(messages[1].content[0].text)
      assert.equal(input.instruction, '给出文字解释')
      assert.deepEqual(input.current.map((item: { id: number }) => item.id), [1, 3])
      return reply(JSON.stringify(response))
    }, current)
    assert.deepEqual(result, [{ ...first, label: update[1].label }, mask, { ...second, label: update[0].label }])
    assert.equal(result[1], mask)
    assert.equal(first.label, '项目文件变更')
  }
})

test('ordinary edit shorthand never accepts invalid IDs, oversized text, movement or removal', async () => {
  const caption = { id: 1, label: 'Explanation' }
  const current = [{ ...mark, type: 'rect' as const, color: 'blue' as const }]
  for (const response of [
    {}, { update: [] }, { update: [null] }, { update: [caption, caption] },
    { update: [{ ...caption, id: 2 }] }, { update: [{ ...caption, label: 'x'.repeat(81) }] },
    { update: [{ ...caption, x1: 50 }] }, { remove: [1] }, { update: [caption], add: [mark] }
  ]) {
    await assert.rejects(annotate(config, 'Add a caption', image, new AbortController().signal,
      async () => reply(JSON.stringify(response)), current), /Invalid mark/)
  }
})

test('a focused code explanation sends only the recent crop and changes only its label', async () => {
  const line = { ...mark, type: 'underline' as const, color: 'red' as const, x1: 173, x2: 350.8, y1: 354.6, y2: 367.8 }
  const other = { ...line, y1: 500, y2: 514 }
  const mask = { ...line, type: 'redact' as const, color: 'black' as const }
  const current = [other, mask, line]
  const crop = 'data:image/jpeg;base64,Y3JvcA=='
  const frame = {
    get imageUrl(): string { throw Error('unexpected full-screen encoding') },
    align: () => assert.fail('existing shape moved'),
    focus: (target: unknown) => { assert.equal(target, line); return crop }
  }
  for (const prompt of ['给出这段代码的说明文字', '请解释一下这行代码。', 'Explain this code']) {
    const caption = '定义一个函数，用于读取屏幕录制权限状态。'
    const result = await annotate(flash, prompt, frame, new AbortController().signal, async (_, init) => {
      const { messages } = JSON.parse(String(init.body))
      assert.match(messages[0].content, /ONLY key is "label"/)
      assert.doesNotMatch(messages[0].content, /"add"|"update"|"marks"|gutterX/)
      assert.deepEqual(messages[1].content, [
        { type: 'text', text: prompt }, { type: 'image_url', image_url: { url: crop } }
      ])
      return reply(JSON.stringify({ label: caption + '多余解释'.repeat(25) }))
    }, current, [2, 3])
    assert.equal(result[0], other)
    assert.equal(result[1], mask)
    assert.deepEqual(result[2], { ...line, label: caption })
    assert.equal('label' in line, false)
  }
})

test('a single caption rejects extra keys, arbitrary prose and edits, and bounds an unbroken label', async () => {
  const line = { ...mark, type: 'underline' as const, color: 'red' as const }
  const frame = { imageUrl: image, align: () => line, focus: () => image }
  const run = (s: string) => annotate(flash, '给出这段代码的说明文字', frame, new AbortController().signal,
    async () => reply(s), [line])
  for (const content of ['prose', '[]', 'null', '{"label":null}', '{"label":" "}', '{"label":"x","x2":1}',
    '{"label":"x","remove":[1]}', '{"label":"x","id":1}', '{"update":[{"id":1,"label":"x"}]}']) {
    await assert.rejects(run(content), /no usable caption/)
  }
  const [result] = await run(JSON.stringify({ label: '字'.repeat(78) + '🌞多余' }))
  assert.equal(result.label, '字'.repeat(78) + '…')
})

test('explanation batches reject masked or duplicate IDs, movement and deletion even in full edit objects', async () => {
  const first = { ...mark, type: 'underline' as const, color: 'red' as const }
  const mask = { ...first, type: 'mosaic' as const, color: 'black' as const }
  const current = [first, mask, { ...first, y1: 500, y2: 520 }]
  const caption = { id: 1, label: '说明' }
  for (const data of [
    { update: [caption, caption] }, { update: [{ ...caption, id: 2 }] }, { update: [{ ...caption, id: '3' }] },
    { add: [], update: [{ ...caption, x1: 20 }], remove: [] }, { update: [caption], remove: [2] },
    { update: [caption], add: [mark] }, { update: [caption], extra: true }
  ]) {
    await assert.rejects(annotate(flash, '给出文字解释', image, new AbortController().signal,
      async () => reply(JSON.stringify(data)), current), /no usable caption/)
  }
  assert.deepEqual(await annotate(flash, '给出文字解释', image, new AbortController().signal,
    async () => assert.fail('no eligible targets'), [mask]), [mask])
})

test('a combined edit and explanation stays on the ordinary edit protocol', async () => {
  const line = { ...mark, type: 'underline' as const, color: 'red' as const }
  const frame = { imageUrl: image, align: () => line, focus: () => assert.fail('compound edit') }
  const [next] = await annotate(flash, '解释这行代码并把下划线改为蓝色', frame, new AbortController().signal,
    async () => reply('{"add":[],"update":[{"id":1,"label":"查询权限。","color":"blue"}],"remove":[]}'), [line])
  assert.deepEqual(next, { ...line, color: 'blue', label: '查询权限。' })
})

test('a stalled response after HTTP 200 can time out or be cancelled without resending the screenshot', async t => {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  for (const cancel of [true, false]) {
    const user = new AbortController()
    let calls = 0
    const result = annotate(flash, 'Highlight key lines', image, user.signal, async (_, init) => {
      calls++
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([32]))
          init.signal!.addEventListener('abort', () => controller.error(new Error('aborted')))
        },
        pull() { (cancel ? user : deadline).abort() }
      }))
    })
    await assert.rejects(result, cancel ? /cancelled/ : /timed out/)
    assert.equal(calls, 1)
  }
})

test('validates endpoints and normalizes local model settings', () => {
  const local = { baseUrl: 'http://127.0.0.1:8080', model: ' local ', apiKey: '' }
  assert.deepEqual(validateConfig(local), { ...local, baseUrl: local.baseUrl + '/v1', model: 'local' })
  for (const baseUrl of ['file:///etc', 'http://localhost.evil.example', 'https://key@example.org', 'https://example.org/v1?api_key=x']) {
    assert.throws(() => validateConfig({ ...config, baseUrl }))
  }
  assert.throws(() => validateConfig({ ...config, apiKey: 'key\r\nvalue' }))
  assert.throws(() => validateConfig({ ...config, model: '' }))
})

test('sends just the supplied image and instruction, accepts fenced JSON and whitelists mark fields', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => {
    const json = JSON.stringify({ marks: [{ ...mark, html: 'unused' }] })
    return reply('```json\n' + json + '\n```')
  })
  assert.deepEqual(await run(), [mark])
  const [url, init] = request.mock.calls[0].arguments
  assert.ok(url)
  const sent = new Request(url, init)
  assert.equal(sent.url, 'https://example.org/v1/chat/completions')
  assert.equal(sent.redirect, 'error')
  assert.equal(sent.headers.get('authorization'), 'Bearer secret')
  const body = JSON.parse(await sent.text())
  assert.equal(body.model, config.model)
  assert.deepEqual(body.messages[1].content, [
    { type: 'text', text: 'Mark the date' }, { type: 'image_url', image_url: { url: image } }
  ])
})

test('connection checks use a built-in PNG, validate color and support keyless local endpoints', async (t) => {
  const endpoint = 'http://localhost:8888/v1/chat/completions'
  const local = { ...config, baseUrl: endpoint, apiKey: '' }
  let answer = 'GREEN'
  const request = t.mock.method(globalThis, 'fetch', async () => reply(answer))
  await testConnection(local, new AbortController().signal)
  const [url, init] = request.mock.calls[0].arguments
  assert.ok(url)
  const sent = new Request(url, init)
  assert.equal(sent.url, endpoint)
  assert.equal(sent.headers.has('authorization'), false)
  assert.match(JSON.parse(await sent.text()).messages[1].content[1].image_url.url, /^data:image\/png;base64,/)
  answer = 'I cannot see images'
  await assert.rejects(testConnection(local, new AbortController().signal), /Image recognition/)
})

test('rejects invalid coordinates, labels, colors, types and oversized batches without drawing partial results', async (t) => {
  let content = ''
  t.mock.method(globalThis, 'fetch', async () => reply(content))
  for (const bad of [null, { x1: -1 }, { y2: 1001 }, { x2: '500' }, { y2: 300 }, { label: 4 }, { label: 'x'.repeat(81) }, { color: 'url()' }, { type: 'click' }, { type: 'text' }]) {
    content = JSON.stringify([mark, bad && { ...mark, ...bad }])
    await assert.rejects(run(), /Invalid mark data or coordinates/)
  }
  content = JSON.stringify(Array(33).fill(mark))
  await assert.rejects(run(), /Invalid mark data or coordinates/)
  content = '{"marks":[]}'
  assert.deepEqual(await run(), [])
  const arrow = { ...mark, type: 'arrow', x1: 800, x2: 100, y2: 0 }
  content = JSON.stringify([arrow])
  assert.deepEqual(await run(), [arrow])
})

test('cancellation, malformed responses and provider failures never expose raw details', async (t) => {
  const cancelled = AbortSignal.abort()
  await assert.rejects(annotate(config, 'test', image, cancelled), /cancelled/)
  let response: Response
  t.mock.method(globalThis, 'fetch', async () => response)
  response = new Response('secret', { status: 401 })
  await assert.rejects(run(), /Authentication failed/)
  for (response of [new Response('secret'), reply('secret')]) {
    await assert.rejects(run(), (err: Error) => !err.message.includes('secret'))
  }
  response = new Response('X'.repeat(130 * 1024))
  await assert.rejects(run(), /too large/)
})

test('mixed pen settings survive edits and can revert to inherited defaults', async () => {
  const custom = { ...mark, style: 'chalk', weight: 'bold', effect: 'fade', color: 'white' }
  const [first, second] = await annotate(config, 'Mark both', image, new AbortController().signal,
    async () => reply(JSON.stringify({ marks: [custom, mark] })))
  assert.deepEqual(first, custom)
  const changed = await annotate(config, 'Reset only the first style', image, new AbortController().signal,
    async () => reply(JSON.stringify({ add: [], update: [{ id: 1, style: null }], remove: [] })), [first, second])
  assert.deepEqual(changed[0], { ...mark, weight: 'bold', effect: 'fade', color: 'white' })
  assert.equal(changed[1], second)
  for (const invalid of [{ style: 'unknown' }, { weight: 'wide' }, { effect: 'loop' }]) {
    await assert.rejects(annotate(config, 'Mark it', image, new AbortController().signal,
      async () => reply(JSON.stringify([{ ...mark, ...invalid }]))), /Invalid mark/)
  }
})

test('privacy marks discard copied text and do not accept delayed appearance', async () => {
  for (const type of ['mosaic', 'redact']) {
    const mask = { ...mark, type, label: 'private value', effect: 'draw', style: 'neon' }
    const marks = await annotate(config, 'Hide contact details', image, new AbortController().signal,
      async () => reply(JSON.stringify([mask])))
    assert.deepEqual(marks, [{ ...mark, type, color: 'black' }])
  }
})
