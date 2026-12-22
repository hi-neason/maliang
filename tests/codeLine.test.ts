import assert from 'node:assert/strict'
import test from 'node:test'
import { lineAligner } from '../src/main/lineAlignment'
import { annotate } from '../src/main/vision'
import type { Mark } from '../src/shared'

const proposal: Mark = { type: 'underline', color: 'red', x1: 136, x2: 790, y1: 374, y2: 386 }
const hint = { first: 1, number: 14, gutterX: 106 }

function editor(scale = 1, dark = true) {
  const width = 1000 * scale
  const pixels = Buffer.alloc(width * width * 4, dark ? 20 : 250)
  function strokes(x: number, y: number, length: number, height: number) {
    for (let i = 0; i < length; i += 5) {
      for (let row = (y - height / 2) * scale; row < (y + height / 2) * scale; row++) {
        const index = (row * width + (x + i) * scale) * 4
        pixels.fill(dark ? 220 : 40, index, index + 2 * scale * 4)
      }
    }
  }
  for (let n = 1; n <= 25; n++) {
    const y = 100 + (n - 1) * 20
    strokes(105, y, 10, 10)
    if (n === 14) {
      strokes(119, y, 8, 6) // fold button
      strokes(148, y, 75, 12)
      strokes(237, y, 100, 12)
      strokes(805, y, 100, 12) // adjacent pane
    } else if (n === 19) {
      strokes(163, y, 24, 12)
    } else if (n !== 5 && n !== 9) {
      strokes(148, y, 620, 12)
    }
  }
  return lineAligner({ getSize: () => ({ width, height: width }), toBitmap: () => pixels })
}

test('counts empty lines and fits line 14 despite a proposal one row too low and over three times too wide', () => {
  for (const align of [editor(), editor(2, false)]) {
    const result = align(proposal, hint)
    assert.ok(Math.abs(result.x1 - 148) <= 2 && Math.abs(result.x2 - 334) <= 2)
    // Include the contrast stroke in the clearance from both lines.
    assert.ok(result.y2 - 2.25 > 366 && result.y2 + 2.25 < 374)
  }
})

test('a scrolled gutter, a short indented line and a zero-height underline work together', () => {
  const result = editor()({ ...proposal, y1: 460, y2: 460 }, { first: 17, number: 35, gutterX: 130 })
  assert.ok(Math.abs(result.x1 - 163) <= 2 && Math.abs(result.x2 - 185) <= 2)
  assert.equal(result.y2, 470)
})

test('invalid or uncorroborated gutter hints cannot relocate marks', () => {
  const align = editor()
  for (const bad of [{ first: 0 }, { first: 15 }, { number: 15.5 }, { number: 500 }, { gutterX: 1001 }, { gutterX: 900 }]) {
    assert.equal(align(proposal, { ...hint, ...bad }), proposal)
  }
  const cover: Mark = { ...proposal, type: 'redact', color: 'black' }
  assert.equal(align(cover, hint), cover)
})

test('only requested line numbers use the hint and it stays out of saved marks', async () => {
  const run = (prompt: string) => annotate(
    { baseUrl: 'https://example.org/v1', apiKey: '', model: 'test' }, prompt,
    { imageUrl: 'data:image/jpeg;base64,AQ==', align: (mark, line) => line ? { ...mark, y2: 390 } : mark },
    new AbortController().signal, async () => Response.json({ choices: [{ message: {
      content: JSON.stringify({ marks: [{ ...proposal, codeLine: hint }] })
    } }] })
  )
  for (const prompt of ['第14行代码', '第 １４ 行', 'Underline line 14']) {
    assert.deepEqual(await run(prompt), [{ ...proposal, y2: 390 }])
  }
  assert.deepEqual(await run('标注第15行代码'), [proposal])
  assert.deepEqual(await run('Mark the date'), [proposal])
})
