import assert from 'node:assert/strict'
import test from 'node:test'
import type { Display, NativeImage } from 'electron'
import { createFrameReader } from '../src/main/macStream'

function fixture() {
  const controller = new AbortController()
  const display = { id: 77, scaleFactor: 2, bounds: { x: -800, y: -200, width: 800, height: 600 } } as Display
  const image = { isEmpty: () => false } as NativeImage
  const handle = {}
  const starts: number[][] = []
  const reads: bigint[] = []
  let closes = 0
  const frames: (Buffer | string | null | undefined)[] = []
  const api = {
    start: (...args: number[]) => { starts.push(args); return handle },
    mark: () => 42n,
    read: (token: object, threshold: bigint) => {
      assert.equal(token, handle)
      reads.push(threshold)
      return frames.length ? frames.shift() : null
    },
    close: (token: object) => { assert.equal(token, handle); closes++ }
  }
  const backend = {
    load: async () => api,
    permitted: () => true,
    image: (bytes: Buffer, size: Electron.Size) => {
      assert.equal(bytes.length, size.width * size.height * 4)
      return image
    }
  }
  const reader = (edge = 1200) => createFrameReader(display, edge, controller.signal, backend)
  return { reader, starts, reads, closes: () => closes, controller, backend, frames, image }
}

test('task stream scales the selected display, waits for fresh samples and closes once', async () => {
  const f = fixture()
  const stream = f.reader()
  const pixels = Buffer.alloc(1200 * 900 * 4)
  f.frames.push(pixels, null, pixels)
  assert.equal(await stream.read(false), f.image)
  assert.equal(await stream.read(true), f.image)
  assert.deepEqual(f.starts, [[77, 1200, 900]])
  assert.deepEqual(f.reads, [0n, 42n, 42n])
  f.controller.abort()
  stream.close()
  assert.equal(f.closes(), 1)
  assert.equal(await stream.read(false), undefined)
})

test('a cold cancelled stream and a denied display never open native capture', async () => {
  for (const denied of [false, true]) {
    const f = fixture()
    f.backend.permitted = () => !denied
    const stream = f.reader()
    if (!denied) f.controller.abort()
    assert.equal(await stream.read(false), undefined)
    assert.deepEqual(f.starts, [])
    assert.equal(f.closes(), 0)
  }
})

test('invalid geometry, access revocation and a stopped stream cannot supply a frame', async () => {
  for (const reason of ['short', 'denied', 'stopped']) {
    const f = fixture()
    const stream = f.reader(3000)
    await Promise.resolve()
    assert.deepEqual(f.starts, [[77, 1600, 1200]])
    f.backend.permitted = () => reason !== 'denied'
    f.frames.push(reason === 'short' ? Buffer.alloc(1) : reason === 'stopped' ? undefined : Buffer.alloc(1600 * 1200 * 4))
    assert.equal(await stream.read(false), undefined)
    assert.equal(f.closes(), 1)
  }
})

test('a quiet stream returns control for a single-frame fallback and can later recover', async () => {
  const f = fixture()
  const stream = f.reader()
  assert.equal(await stream.read(true), undefined)
  assert.equal(f.closes(), 0)
  f.frames.push(Buffer.alloc(1200 * 900 * 4))
  assert.equal(await stream.read(true), f.image)
  const pending = stream.read(true)
  f.controller.abort()
  assert.equal(await pending, undefined)
  assert.equal(f.closes(), 1)
})

test('only a real stream failure logs one category, without loader error details', async t => {
  const log = t.mock.method(console, 'warn', () => {})
  for (const cancelled of [true, false]) {
    const f = fixture()
    f.backend.load = async () => { throw new Error('private-path') }
    const stream = f.reader()
    if (cancelled) f.controller.abort()
    await stream.read(false)
    await stream.read(true)
    assert.equal(log.mock.callCount(), cancelled ? 0 : 1)
  }
  const missingHost = fixture()
  missingHost.frames.push('host-not-listed')
  const stream = missingHost.reader()
  await stream.read(true)
  await stream.read(false)
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['[Maliang] ScreenCaptureKit unavailable:', 'addon-load'],
    ['[Maliang] ScreenCaptureKit unavailable:', 'host-not-listed']
  ])
})
