import assert from 'node:assert/strict'
import test from 'node:test'
import type { NativeImage } from 'electron'
import { browserBody, hasNewDetail, lookupBody, lookupOnly } from '../src/main/computer/navigation'

test('only a literal final lookup enters read-only mode', () => {
  for (const goal of ['打开钉钉，找到测试用户', '查找联系人测试用户。', 'Open Chat and find 测试用户']) {
    assert.equal(lookupOnly(goal, '测试用户'), true)
  }
  for (const goal of ['打开钉钉，找到测试用户并发送你好', '给他发测试用户', 'Find 测试用户 and open the conversation']) {
    assert.equal(lookupOnly(goal, '测试用户'), false)
  }
})

test('lookup sampling ignores input repaint on a scaled display and preserves the captured pixels', () => {
  const display = { x: -1600, y: 100, width: 1600, height: 1000 }
  const window = { x: -1400, y: 200, width: 800, height: 500 }
  const bitmap = Buffer.alloc(384 * 240 * 4, 255)
  const image = {
    getSize: () => ({ width: 800, height: 500 }),
    crop: (region: Electron.Rectangle) => {
      assert.deepEqual(region, { x: 100, y: 50, width: 400, height: 250 })
      return image
    },
    resize: () => image, toBitmap: () => bitmap
  }
  const body = lookupBody(image as unknown as NativeImage, window, display, 200)
  assert.equal(body[48 * 384 * 4], 0)
  assert.equal(body[70 * 384 * 4], 255)
  assert.equal(bitmap[48 * 384 * 4], 255)
})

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
