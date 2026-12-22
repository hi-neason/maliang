import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StyleSample } from '../src/renderer/Overlay'
import { project } from '../src/renderer/geometry'
import { Shape } from '../src/renderer/strokes'
import { drawingStyles as styles, strokeWeights } from '../src/shared'


test('each pen sample uses the corresponding live stroke and stays stable', () => {
  const size = { width: 68, height: 22 }
  const item = project({ type: 'underline', color: 'red', x1: 80, y1: 0, x2: 920, y2: 500 }, size)
  const samples = styles.map(style => {
    const sample = renderToStaticMarkup(createElement(StyleSample, { style }))
    const sampleItem = style === 'neon' ? { ...item, mark: { ...item.mark, color: 'cyan' as const } } : item
    const shape = renderToStaticMarkup(createElement(Shape, { style, item: sampleItem, height: size.height }))
    assert.ok(sample.includes(shape))
    return sample
  })
  assert.equal(new Set(samples).size, styles.length)
  assert.equal(samples[0].match(/<line /g)?.length, 2)
  assert.match(samples[1], /<path /)
  assert.match(samples[2], /opacity="0\.62"/)
  assert.match(samples[3], /fill="currentColor"/)
})

test('stroke weight changes each pen without moving the target', () => {
  const size = { width: 900, height: 600 }
  const item = project({ type: 'arrow', color: 'white', x1: 800, y1: 300, x2: 450, y2: 200 }, size)
  for (const style of styles) {
    const samples = strokeWeights.map(weight => renderToStaticMarkup(createElement(Shape, {
      style, item, height: size.height, weight
    })))
    assert.equal(new Set(samples).size, strokeWeights.length)
    for (const sample of samples) assert.match(sample, /translate\(720 180\)/)
  }
})

test('the standard underline and its outline fit between compact lines without moving the baseline', () => {
  const size = { width: 1000, height: 1000 }
  const item = project({ type: 'underline', color: 'red', x1: 125, y1: 300, x2: 420, y2: 316 }, size)
  const svg = renderToStaticMarkup(createElement(Shape, { style: 'standard', item, height: size.height }))
  const strokes = [...svg.matchAll(/stroke-width="([\d.]+)"/g)].map(m => Number(m[1]))
  assert.equal(strokes.length, 2)
  assert.ok(strokes[0] <= 3 && strokes[0] > strokes[1] && strokes[1] >= 1)
  assert.match(svg, /translate\(125 316\)/)
})

test('every pen also changes outline, arrow and highlight rendering', () => {
  for (const type of ['rect', 'circle', 'arrow', 'highlight'] as const) {
    const item = project({ type, color: 'green', x1: 990, y1: 950, x2: 100, y2: 80 }, { width: 1400, height: 900 })
    const shapes = styles.map(style => renderToStaticMarkup(createElement(Shape, { style, item, height: 900 })))
    assert.equal(new Set(shapes).size, styles.length)
    for (const shape of shapes) assert.doesNotMatch(shape, /NaN|undefined|Infinity/)
  }
})
