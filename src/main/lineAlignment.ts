import type { NativeImage } from 'electron'
import type { LabelGap, Mark } from '../shared'
import { alignCodeLine, type CodeLine } from './codeLine'

// Half-open runs of ink, allowing small gaps between strokes or words.
function runs(counts: Uint16Array, minimum: number, gap: number) {
  const result: { start: number; end: number }[] = []
  for (let i = 0; i < counts.length; i++) {
    if (counts[i] < minimum) continue
    const last = result.at(-1)
    if (last && i - last.end <= gap) last.end = i + 1
    else result.push({ start: i, end: i + 1 })
  }
  return result
}

// Find flat space beside a line over the full height of a wrapped caption.
// Only normalized gaps go to the overlay, never pixels from the capture.
export function labelGaps(frame: Pick<NativeImage, 'getSize' | 'toBitmap'>, screenHeight: number) {
  const { width, height } = frame.getSize()
  let bitmap: Buffer | undefined
  return (mark: Mark) => {
    const gaps: LabelGap[] = []
    if (!mark.label || !['underline', 'highlight', 'rect', 'circle'].includes(mark.type)) return gaps
    const pixels = bitmap ??= frame.toBitmap()
    if (pixels.length !== width * height * 4) return gaps
    const rows = mark.label.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 19)), 0)
    const half = Math.ceil((rows * 10 + 9) * height / screenHeight)
    const center = Math.round((mark.y1 + mark.y2) * height / 2000)
    const top = Math.max(0, Math.min(height - half * 2, center - half))
    const bottom = Math.min(height, top + half * 2)
    let start = 0
    for (let x = 1; x <= width; x++) {
      let edge = x === width
      for (let y = top; !edge && y < bottom; y++) {
        const i = (y * width + x) * 4
        edge = Math.abs(pixels[i] - pixels[i - 4]) + Math.abs(pixels[i + 1] - pixels[i - 3]) +
          Math.abs(pixels[i + 2] - pixels[i - 2]) >= 48
      }
      if (!edge) continue
      if (x - start >= 40) gaps.push({ start: start * 1000 / width, end: x * 1000 / width })
      start = x
    }
    return gaps
  }
}

// Work only on the same, already masked frame that went to the model. Keep
// coordinates normalized so the overlay can use its own logical pixel size.
export function lineAligner(frame: Pick<NativeImage, 'getSize' | 'toBitmap'>, fitResultBoxes = false) {
  const { width, height } = frame.getSize()
  let bitmap: Buffer | undefined
  return (mark: Mark, codeLine?: CodeLine): Mark => {
    const box = fitResultBoxes && mark.type === 'rect'
    if (!box && mark.type !== 'highlight' && mark.type !== 'underline') return mark
    const x = Math.round(mark.x1 * width / 1000)
    const y = Math.round(mark.y1 * height / 1000)
    const w = Math.round(mark.x2 * width / 1000) - x
    const h = Math.round(mark.y2 * height / 1000) - y
    // A very short result such as “ok” can be almost square. Keep the
    // stricter aspect ratio for ordinary line annotations.
    const compact = box && w < h * 1.5
    if (!codeLine && (h < 5 || h > height * (box ? .09 : .06) || w < h * (compact ? .6 : 1.5))) return mark
    const pixels = bitmap ??= frame.toBitmap()
    if (pixels.length !== width * height * 4) return mark
    if (codeLine) return alignCodeLine({ pixels, width, height }, mark, codeLine) ?? mark

    // Count horizontal contrast transitions. A table rule has almost none,
    // even when it goes right through the proposed highlight.
    const margin = Math.min(2 * h, Math.floor(w / 2))
    const left = Math.max(0, x - margin)
    const right = Math.min(width, x + w + margin)
    const top = Math.max(0, y - h)
    const bottom = Math.min(height, y + 2 * h)
    const stride = right - left
    const edges = new Uint8Array(stride * (bottom - top))
    const rows = new Uint16Array(bottom - top)
    for (let row = top; row < bottom; row++) {
      let i = (row * width + left) * 4
      let prev = pixels[i] + pixels[i + 1] + pixels[i + 2]
      for (let col = left + 1; col < right; col++) {
        i += 4
        const value = pixels[i] + pixels[i + 1] + pixels[i + 2]
        if (Math.abs(value - prev) > 120) {
          edges[(row - top) * stride + col - left] = 1
          if (col >= x && col < x + w) rows[row - top]++
        }
        prev = value
      }
    }

    const candidates = []
    for (const band of runs(rows, Math.max(compact ? 4 : 5, Math.min(15, w / 28)), 1)) {
      const size = band.end - band.start
      const dy = Math.abs(top + band.start + size / 2 - (y + h / 2))
      if (size < Math.max(5, h * .28) || size > h * 1.6 || dy > h * (box ? .5 : 1)) continue
      if ((!band.start && top > 0) || (band.end === rows.length && bottom < height)) continue
      const cols = new Uint16Array(stride)
      for (let row = band.start; row < band.end; row++) {
        for (let col = 0; col < stride; col++) cols[col] += edges[row * stride + col]
      }
      for (const span of runs(cols, Math.max(1, Math.round(size * .1)), Math.round(size * .8))) {
        const start = left + span.start, end = left + span.end
        const overlap = Math.min(end, x + w) - Math.max(start, x)
        if (end - start < w * .45 || overlap < w * .30 || overlap < Math.min(w, end - start) / 2) continue
        const score = dy / h + .5 * (1 - overlap / w)
        candidates.push({ start, end, y: top + band.start, size, score, dy })
      }
    }
    candidates.sort((a, b) => a.score - b.score)
    const [best, next] = candidates
    // Preserve multi-line selections and ties between neighboring rows.
    if (!best || (next && next.score - best.score < .2) || candidates.filter(c => c.dy < h / 2).length > 1) return mark

    const pad = box ? 1 : Math.max(2, Math.round(best.size * .22))
    // A phrase inside a longer line has no reliable horizontal boundaries.
    const whole = best.end - best.start <= w * 1.2 && best.start > left + 1 && best.end < right - 1
    const norm = (n: number, total: number) => Math.round(Math.max(0, Math.min(total, n)) * 10000 / total) / 10
    return {
      ...mark,
      x1: whole ? norm(best.start - pad, width) : mark.x1,
      x2: whole ? norm(best.end + pad, width) : mark.x2,
      y1: norm(best.y - pad, height),
      y2: norm(best.y + best.size + pad, height)
    }
  }
}
