import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutLabel, project } from '../src/renderer/geometry'
import zhCN from '../src/locales/zh-CN.json'
import { maskBounds } from '../src/masking'
import type { Mark } from '../src/shared'

const mark: Mark = {
  type: 'rect', x1: 250, y1: 500, x2: 750, y2: 600, color: 'red', label: 'Note'
}
const screen = { width: 1280, height: 800 }
const measure = (s: string) => s.length * 14

test('normalized positions use logical viewport dimensions on both axes', () => {
  assert.deepEqual(project(mark, screen).bounds, { x: 320, y: 400, width: 640, height: 80 })
  assert.deepEqual(project(mark, { width: 1080, height: 1920 }).bounds,
    { x: 270, y: 960, width: 540, height: 192 })
})

test('arrow direction survives projection and endpoints stay on screen', () => {
  const arrow = project({ ...mark, type: 'arrow', x1: 1050, y2: -2, x2: 125 }, screen)
  assert.deepEqual([arrow.x1, arrow.y1, arrow.x2, arrow.y2], [1280, 400, 160, 0])
  assert.deepEqual(arrow.bounds, { x: 160, y: 0, width: 1120, height: 400 })
})

test('an occupied right edge shifts the caption away from both the mark and its neighbor', () => {
  const item = project(mark, screen)
  const neighbor = { x: 960, y: 400, width: 200, height: 80 }
  const label = layoutLabel(item, screen, [item.bounds, neighbor], measure)!
  assert.ok(label.box.x + label.box.width < item.bounds.x)
})

test('a short code explanation uses a wider blank area without leaving a word on its own line', () => {
  const item = project({ ...mark, type: 'underline', x2: 450, label: '定义一个函数，用于获取屏幕媒体访问权限的状态。' }, screen)
  const layout = (end: number) => layoutLabel(item, screen, [item.bounds], measure, [{ start: 500, end }])!
  assert.equal(layout(770).lines.length, 2)
  const wide = layout(900)
  assert.deepEqual(wide.lines, [item.mark.label])
  assert.ok(wide.box.x > screen.width / 2 && wide.box.x + wide.box.width < screen.width * .9)
})

test('a horizontal arrow leaves room for the label behind its tail', () => {
  const item = project({ ...mark, type: 'arrow', y2: mark.y1 }, screen)
  const { box } = layoutLabel(item, screen, [item.bounds], measure)!
  assert.ok(box.x + box.width < item.x1)
})

test('Chinese text wraps and stays inside the bottom-right display edge', () => {
  const item = project({ ...mark, type: 'text', x1: 990, y1: 999, label: zhCN.styleTitle.repeat(8) }, screen)
  const { box, lines } = layoutLabel(item, screen, [], measure)!
  assert.ok(lines.length > 1)
  assert.equal(lines.join(''), item.mark.label)
  assert.ok(box.x + box.width < screen.width && box.y + box.height < screen.height)
  assert.ok(box.x >= 0 && box.y >= 0)
})

test('privacy regions expand outwards and stay within each target image', () => {
  const edge = { ...mark, type: 'mosaic' as const, x1: 0, y1: 0, x2: 999, y2: 999 }
  assert.deepEqual(maskBounds(edge, screen), { x: 0, y: 0, ...screen })
  for (const size of [screen, { width: 2560, height: 1600 }]) {
    const box = maskBounds(mark, size)
    const target = project(mark, size)
    assert(box.x < target.x1 && box.y < target.y1)
    assert(box.x + box.width > target.x2 && box.y + box.height > target.y2)
  }
})
