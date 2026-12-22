import assert from 'node:assert/strict'
import test from 'node:test'
import { screenEvidence, windowEvidence } from '../src/main/computer/evidence'
import type { Mark } from '../src/shared'

test('a verified window is outlined inside its own display, never around the wrong app', () => {
  const screen = { x: -1000, y: 30, width: 1000, height: 500 }
  const frame = { x: -1010, y: 45, width: 800, height: 550 }
  assert.deepEqual(windowEvidence(frame, screen, 'Open'), {
    type: 'rect', color: 'green', label: 'Open', weight: 'bold', x1: 5, y1: 40, x2: 785, y2: 990
  })
  for (const missing of [null, { ...frame, x: 100 }]) {
    assert.equal(windowEvidence(missing, screen, 'Open').type, 'text')
  }
})

test('result rectangles follow four control edges and leave incomplete outlines alone', () => {
  const pixels = Buffer.alloc(400 * 240 * 4, 255)
  const frame = { getSize: () => ({ width: 400, height: 240 }), toBitmap: () => pixels }
  const proposed: Mark = { type: 'rect', color: 'green', x1: 110, x2: 610, y1: 310, y2: 480 }
  for (let y = 80; y < 120; y++) pixels.fill(0, (y * 400 + 40) * 4, (y * 400 + 240) * 4)
  const actual = screenEvidence(frame, [proposed], [], 240).marks[0]
  assert.equal(actual.x1, 37 * 1000 / 400)
  assert.equal(actual.x2, 243 * 1000 / 400)
  assert.equal(actual.y1, 77 * 1000 / 240)
  assert.equal(actual.y2, 123 * 1000 / 240)
  // The lower edge of the previous button is closer to the proposal.
  for (let y = 50; y < 73; y++) pixels.fill(0, (y * 400 + 40) * 4, (y * 400 + 240) * 4)
  assert.deepEqual(screenEvidence(frame, [proposed], [], 240).marks, [actual])
  for (let y = 80; y < 120; y++) pixels.fill(0, y * 400 * 4, (y * 400 + 40) * 4)
  const loose = screenEvidence(frame, [proposed], [], 240).marks[0]
  assert.equal(loose.x1, proposed.x1 - 6 * 1000 / 400)
  assert.equal(loose.x2, proposed.x2 + 6 * 1000 / 400)
})

test('small completion marks clear the text, use blank caption space and respect privacy masks', () => {
  const pixels = Buffer.alloc(800 * 450 * 4, 255)
  let reads = 0
  const frame = { getSize: () => ({ width: 800, height: 450 }), toBitmap: () => { reads++; return pixels } }
  const text: Mark = { type: 'rect', color: 'green', label: '已输入 ok', x1: 20, y1: 78, x2: 29, y2: 90 }
  const { marks: [box], gaps } = screenEvidence(frame, [text], [], 900)
  assert.equal(reads, 1)
  assert.ok(box.x1 < text.x1 && box.x2 > text.x2 && box.y1 < text.y1 && box.y2 > text.y2)
  assert.ok((box.x2 - box.x1) * 1.6 >= 32 && (box.y2 - box.y1) * .9 >= 25.99)
  assert.deepEqual(gaps[0], [{ start: 0, end: 1000 }])
  const mask: Mark = { ...text, type: 'redact', x1: 32, x2: 50 }
  assert.equal(screenEvidence(frame, [text], [mask], 900).marks.length, 0)
  const circle: Mark = { ...text, type: 'circle', x1: 980, x2: 1000, y1: 980, y2: 1000 }
  const result = screenEvidence(frame, [circle], [], 900)
  assert.equal(result.marks[0].x2, 1000)
  assert.equal(result.marks[0].y2, 1000)
  assert.equal(result.marks[0].type, 'circle')
  assert.ok(result.gaps[0].length)
})

test('a nearly square prediction is centered on a short visible word', () => {
  const pixels = Buffer.alloc(1000 * 500 * 4, 255)
  for (let y = 62; y < 74; y++) {
    for (let x = 20; x <= 36; x += 4) pixels.fill(0, (y * 1000 + x) * 4, (y * 1000 + x + 2) * 4)
  }
  const frame = { getSize: () => ({ width: 1000, height: 500 }), toBitmap: () => pixels }
  const mark: Mark = { type: 'rect', color: 'green', label: '已输入 ok', x1: 19, x2: 51, y1: 90, y2: 150 }
  const [box] = screenEvidence(frame, [mark], [], 500).marks
  assert.ok(Math.abs((box.x1 + box.x2) / 2 - 29) <= 1)
  assert.ok(Math.abs((box.y1 + box.y2) / 4 - 68) <= 1)
})
