import assert from 'node:assert/strict'
import test from 'node:test'
import type { NativeImage } from 'electron'
import { browserBody, hasNewDetail } from '../src/main/computer/navigation'

test('browser sampling accounts for display origin, window size and capture scale', () => {
  const display = { x: -2000, y: -100, width: 2000, height: 1200 }
  const window = { x: -1800, y: 0, width: 1000, height: 700 }
  const image = {
    getSize: () => ({ width: 1000, height: 600 }),
    crop: (rect: Electron.Rectangle) => {
      assert.deepEqual(rect, { x: 106, y: 125, width: 483, height: 266 })
      return image
    },
    resize: () => image, toBitmap: () => Buffer.alloc(384 * 240 * 4)
  }
  browserBody(image as unknown as NativeImage, window, display)
})

test('uniform pages and unchanged overlays cannot stand in for the new content', () => {
  const empty = Buffer.alloc(384 * 240 * 4, 255)
  const dark = Buffer.alloc(empty.length)
  const header = Buffer.from(empty)
  for (let i = 0; i < 384 * 15 * 4; i += 20) header.fill(0, i, i + 8)
  assert.equal(hasNewDetail(empty, dark), false)
  assert.equal(hasNewDetail(dark, empty), false)
  assert.equal(hasNewDetail(header, empty), false)
  assert.equal(hasNewDetail(header, Buffer.from(header)), false)
  const result = Buffer.from(header)
  header.copy(result, 384 * 120 * 4, 0, 384 * 15 * 4)
  assert.equal(hasNewDetail(header, result), true)
})
