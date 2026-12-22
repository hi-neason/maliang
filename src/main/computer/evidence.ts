import type { NativeImage, Rectangle } from 'electron'
import type { Mark } from '../../shared'
import { labelGaps, lineAligner } from '../lineAlignment'

// Window geometry is local. A launch-only task doesn't need a screenshot.
export function windowEvidence(frame: Rectangle | null, screen: Rectangle, summary: string): Mark {
  if (frame) {
    const left = Math.max(0, frame.x - screen.x) + 5
    const right = Math.min(screen.width, frame.x + frame.width - screen.x) - 5
    const top = Math.max(0, frame.y - screen.y) + 5
    const bottom = Math.min(screen.height, frame.y + frame.height - screen.y) - 5
    if (right - left > 20 && bottom - top > 20) return {
      type: 'rect', color: 'green', label: summary, weight: 'bold',
      x1: left * 1000 / screen.width, x2: right * 1000 / screen.width,
      y1: top * 1000 / screen.height, y2: bottom * 1000 / screen.height
    }
  }
  // A verified foreground window can be on another monitor. Never draw
  // a guessed box on an unrelated application on the selected display.
  return { type: 'text', color: 'green', label: Array.from(summary).slice(0, 40).join(''), x1: 20, y1: 50, x2: 20, y2: 50 }
}

// A bordered control has a sustained contrast change along all four sides.
// Keep the model's box for text, isolated dividers and partial outlines.
function controlAligner(frame: Pick<NativeImage, 'getSize' | 'toBitmap'>) {
  const { width, height } = frame.getSize()
  let bitmap: Buffer | undefined
  return (mark: Mark) => {
    const x1 = Math.round(mark.x1 * width / 1000), x2 = Math.round(mark.x2 * width / 1000)
    const y1 = Math.round(mark.y1 * height / 1000), y2 = Math.round(mark.y2 * height / 1000)
    const short = Math.min(x2 - x1, y2 - y1)
    if (short < 16 || y2 - y1 > height * .35) return mark
    const pixels = bitmap ??= frame.toBitmap()
    if (pixels.length !== width * height * 4) return mark
    const reach = Math.min(20, Math.round(short * .22))
    function edge(pos: number, from: number, to: number, horizontal: boolean, direction: number) {
      const margin = Math.ceil((to - from) * .15)
      const stride = horizontal ? width * 4 : 4
      // Start inside. In tightly stacked forms the next control's border may
      // be even closer to the prediction than the current control's border.
      let boundary: number | undefined
      for (let offset = reach; offset >= -reach; offset--) {
        const p = pos + offset * direction
        if (boundary !== undefined && Math.abs(p - boundary) > 5) break
        if (p < 1 || p >= (horizontal ? height : width)) continue
        let hits = 0
        for (let t = from + margin; t < to - margin; t++) {
          const i = 4 * (horizontal ? p * width + t : t * width + p)
          if (Math.abs(pixels[i] - pixels[i-stride]) + Math.abs(pixels[i+1] - pixels[i-stride+1]) +
              Math.abs(pixels[i+2] - pixels[i-stride+2]) > 96) hits++
        }
        if (hits >= (to - from - 2 * margin) * .8) boundary = p
      }
      return boundary
    }
    const top = edge(y1, x1, x2, true, 1)
    const bottom = edge(y2, x1, x2, true, -1)
    if (!top || !bottom) return mark
    const left = edge(x1, top, bottom, false, 1)
    const right = edge(x2, top, bottom, false, -1)
    if (!left || !right) return mark
    return {
      ...mark, x1: Math.max(0, left - 3) * 1000 / width, x2: Math.min(width, right + 3) * 1000 / width,
      y1: Math.max(0, top - 3) * 1000 / height, y2: Math.min(height, bottom + 3) * 1000 / height
    }
  }
}

export function screenEvidence(frame: Pick<NativeImage, 'getSize' | 'toBitmap'>, proposed: Mark[], masks: Mark[], height: number) {
  // Read a single masked bitmap for border, text and free-space checks.
  let pixels: Buffer | undefined
  const size = frame.getSize()
  const source = { getSize: () => size, toBitmap: () => pixels ??= frame.toBitmap() }
  const align = lineAligner(source, true)
  const control = controlAligner(source)
  const gaps = labelGaps(source, height)
  const dx = 1000 * size.height / (height * size.width)
  const dy = 1000 / height
  function outline(mark: Mark): Mark {
    if (mark.type !== 'rect' && mark.type !== 'circle') return align(mark)
    const circle = mark.type === 'circle'
    if (!circle) {
      const snapped = control(mark)
      if (snapped !== mark) return snapped
      // Recover a tight line of glyphs when the box has no control border.
      // A legacy horizontal line may have only a baseline.
      const y1 = mark.y2 === mark.y1 ? Math.max(0, mark.y2 - 16 * dy) : mark.y1
      mark = align({ ...mark, y1 })
    }
    // Reserve room for a bold stroke outside the glyphs, even for "ok".
    // Padding is in logical screen pixels, independent of capture scale.
    const w = (mark.x2 - mark.x1) / dx, h = (mark.y2 - mark.y1) / dy
    const padX = Math.max(6, (32 - w) / 2, circle ? w * .16 : 0) * dx
    const padY = Math.max(4, (26 - h) / 2, circle ? h * .16 : 0) * dy
    return { ...mark, x1: Math.max(0, mark.x1 - padX), y1: Math.max(0, mark.y1 - padY),
      x2: Math.min(1000, mark.x2 + padX), y2: Math.min(1000, mark.y2 + padY) }
  }
  const marks = proposed.map(outline).filter(mark => !masks.some(mask =>
    Math.min(mark.x1, mark.x2) <= mask.x2 + 3 && Math.max(mark.x1, mark.x2) >= mask.x1 - 3 &&
    Math.min(mark.y1, mark.y2) <= mask.y2 + 3 && Math.max(mark.y1, mark.y2) >= mask.y1 - 3))
  if (marks.every(mark => mark.type === 'text')) return { marks: [], gaps: [] }
  return { marks, gaps: marks.map(gaps) }
}
