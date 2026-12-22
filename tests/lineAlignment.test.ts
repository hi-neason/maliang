import assert from 'node:assert/strict'
import test from 'node:test'
import { labelGaps, lineAligner } from '../src/main/lineAlignment'
import { layoutLabel, project } from '../src/renderer/geometry'
import { annotate } from '../src/main/vision'
import type { Mark } from '../src/shared'

const mark: Mark = { type: 'highlight', color: 'yellow', x1: 400, y1: 300, x2: 560, y2: 328 }

// Alternating strokes model the edges of a line, without a font or real screen.
function sample(scale = 1, dark = false) {
  const width = 1000 * scale
  const pixels = Buffer.alloc(width * width * 4, dark ? 0 : 255)
  let reads = 0
  const frame = {
    getSize: () => ({ width, height: width }),
    toBitmap: () => { reads++; return pixels }
  }
  function line(x: number, y: number, w: number, h: number, solid = false) {
    for (let row = y * scale; row < (y + h) * scale; row++) {
      for (let col = x * scale; col < (x + w) * scale; col++) {
        if (!solid && (col - x * scale) % (6 * scale) >= 3 * scale) continue
        const i = (row * width + col) * 4
        pixels.fill(dark ? 255 : 0, i, i + 3)
      }
    }
  }
  return { line, align: lineAligner(frame), gaps: labelGaps(frame, 1000), reads: () => reads }
}

test('a wrapped caption clears adjacent code, scales with the screen and avoids other marks', () => {
  const screen = { width: 1000, height: 1000 }
  const item = project({ ...mark, type: 'underline', x1: 160, label: '定义一个函数，调用时查询当前屏幕录制权限状态。' }, screen)
  const measure = (text: string) => text.length * 14
  for (const scale of [1, 2]) {
    const { line, gaps, reads } = sample(scale, scale === 2)
    line(160, 308, 400, 12)
    line(160, 328, 496, 12)
    assert.deepEqual(gaps({ ...item.mark, type: 'mosaic' }), [])
    assert.equal(reads(), 0)
    const blank = gaps(item.mark)
    const { box, lines } = layoutLabel(item, screen, [item.bounds], measure, blank)!
    assert.equal(lines.length, 2)
    assert.ok(box.x > 656 && box.x + box.width < screen.width)
    const other = layoutLabel(item, screen, [item.bounds, box], measure, blank)!
    assert.ok(other.box.x + other.box.width < box.x || other.box.y + other.box.height < box.y ||
      other.box.y > box.y + box.height)
  }
})

test('a displaced table highlight fits the overlapping cell, ignoring the rule and shorter adjacent entry', () => {
  for (const scale of [1, 2]) {
    const { line, align, reads } = sample(scale, scale === 2)
    line(360, 286, 54, 12)
    line(100, 315, 800, 1, true)
    line(360, 332, 96, 12)
    const fixed = align(mark)
    assert.ok(Math.abs(fixed.x1 - 360) <= 4 && Math.abs(fixed.x2 - 456) <= 4)
    assert.ok(fixed.y1 < 332 && fixed.y1 >= 328 && fixed.y2 > 344 && fixed.y2 <= 348)
    assert.equal(align({ ...mark, type: 'underline' }).y2, fixed.y2)
    assert.equal(reads(), 1)
  }
})

test('clips excess whitespace but keeps the horizontal extent of a phrase within a longer line', () => {
  const short = sample()
  short.line(406, 314, 120, 14)
  const fixed = short.align(mark)
  assert.ok(fixed.x2 < 535 && fixed.y1 > 308 && fixed.y2 > 328)
  const long = sample()
  long.line(180, 314, 560, 14)
  const phrase = long.align(mark)
  assert.equal(phrase.x1, mark.x1)
  assert.equal(phrase.x2, mark.x2)
  assert.equal(phrase.y2, fixed.y2)
})

test('blank space, ambiguous rows, multiline areas, privacy covers and other shapes stay put', () => {
  const { align, line, reads } = sample()
  for (const type of ['mosaic', 'redact', 'rect', 'arrow', 'circle', 'text', 'spotlight', 'number'] as const) {
    const other = { ...mark, type }
    assert.equal(align(other), other)
  }
  assert.equal(reads(), 0)
  assert.equal(align(mark), mark)
  line(400, 288, 156, 12)
  line(400, 328, 156, 12)
  assert.equal(align(mark), mark)
  const area = { ...mark, y1: 286, y2: 342 }
  assert.equal(align(area), area)
})

test('padding stays on screen and a missing bitmap leaves the mark usable', () => {
  const { line, align } = sample()
  line(0, 987, 156, 13)
  const edge = align({ ...mark, x1: 0, x2: 160, y1: 980, y2: 999 })
  assert.equal(edge.x1, 0)
  assert.equal(edge.y2, 1000)
  const empty = lineAligner({ getSize: () => ({ width: 1000, height: 1000 }), toBitmap: () => Buffer.alloc(0) })
  assert.equal(empty(mark), mark)
})

test('initial and added marks align before deduplication, while style edits and moves stay exact', async () => {
  const { align, line } = sample()
  line(406, 314, 120, 14)
  const frame = { imageUrl: 'data:image/jpeg;base64,AQ==', align }
  const run = (result: unknown, current: Mark[] = []) => annotate(
    { baseUrl: 'https://example.org/v1', model: 'test', apiKey: '' }, 'test', frame, new AbortController().signal,
    async () => Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] }), current
  )
  const [first] = await run({ marks: [mark] })
  assert.notEqual(first.y1, mark.y1)
  const repeated = await run({ add: [mark], update: [], remove: [] }, [first])
  assert.equal(repeated.length, 1)
  assert.equal(repeated[0], first)
  const [moved] = await run({ add: [], update: [{ id: 1, y1: 300 }], remove: [] }, [first])
  assert.deepEqual(moved, { ...first, y1: 300 })
  const [colored] = await run({ add: [], update: [{ id: 1, color: 'blue' }], remove: [] }, [moved])
  assert.deepEqual(colored, { ...moved, color: 'blue' })
})
