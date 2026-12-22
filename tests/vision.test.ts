import assert from 'node:assert/strict'
import test from 'node:test'
import { annotate, testConnection, validateConfig } from '../src/main/vision'

const config = { baseUrl: 'https://example.org/v1/', apiKey: 'secret', model: 'vision' }
const mark = { type: 'underline', color: 'red', x1: 0, y1: 420, x2: 1000, y2: 440 }
const image = 'data:image/jpeg;base64,aW1hZ2U='
const run = () => annotate(config, 'Mark the date', image, new AbortController().signal)
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] })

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
