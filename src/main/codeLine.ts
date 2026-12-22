import type { Mark } from '../shared'

export type CodeLine = { first: number; number: number; gutterX: number }
type Bitmap = { pixels: Buffer; width: number; height: number }
type Row = { center: number; size: number }

// Look for a regular column of strokes near the proposed gutter. Each printed
// line number contributes one band, including rows where the code is blank.
function locateRow(frame: Bitmap, hint: CodeLine, expectedY: number) {
  const { width, height, pixels } = frame
  const index = hint.number - hint.first
  const anchor = Math.round(hint.gutterX * width / 1000)
  const radius = Math.ceil(width * .05)
  const strip = Math.max(7, Math.round(height / 160))
  let best: { x: number; y: number; pitch: number; score: number } | undefined
  for (let x = Math.max(0, anchor - radius); x < Math.min(width - strip, anchor + radius); x += 2) {
    const rows: Row[] = []
    let start = -1
    for (let y = 0; y < height; y++) {
      let i = (y * width + x) * 4
      let low = 765, high = 0
      for (let j = 0; j < strip; j++, i += 4) {
        const v = pixels[i] + pixels[i + 1] + pixels[i + 2]
        low = Math.min(low, v)
        high = Math.max(high, v)
      }
      if (high - low >= 72) {
        if (start < 0) start = y
      } else if (start >= 0) {
        if (y - start >= 4) rows.push({ center: (start + y) / 2, size: y - start })
        start = -1
      }
    }

    for (let i = 0; i + 4 < rows.length; i++) {
      let pitch = (rows[i + 4].center - rows[i].center) / 4
      if (pitch < 9 || pitch > height * .08) continue
      const matches = (n: number) => rows[n].size > pitch * .23 && rows[n].size < pitch * .83 &&
        Math.abs(rows[n].center - rows[i].center - (n - i) * pitch) < Math.max(2, pitch * .13)
      if (i > 0 && matches(i - 1)) continue
      let end = i
      while (end < rows.length && matches(end)) {
        // Re-estimate over the full sequence to avoid accumulating pixel
        // rounding errors at fractional DPI and browser zoom levels.
        if (end - i >= 4) pitch = (rows[end].center - rows[i].center) / (end - i)
        end++
      }
      if (end - i < 5 || i + index >= end) continue
      const y = rows[i + index].center
      const distance = Math.abs(y - expectedY)
      // The vertical model estimate can drift by several rows on tall files.
      // Allow more drift only when many consecutive numbers support the count.
      if (distance > Math.max(3 * pitch, height * (end - i >= 16 ? .09 : .045))) continue
      const center = x + strip / 2
      const score = end - i - distance / pitch - Math.abs(center - anchor) / pitch
      if (!best || score > best.score) best = { x: center, y, pitch, score }
    }
  }
  return best
}

function contrast(pixels: Buffer, i: number, j: number) {
  return Math.abs(pixels[i] - pixels[j]) + Math.abs(pixels[i + 1] - pixels[j + 1]) +
    Math.abs(pixels[i + 2] - pixels[j + 2])
}

// Measure the ink in a single row independently of the model's estimated
// width. A flat column (background, pane divider or indent guide) has no ink.
export function alignCodeLine(frame: Bitmap, mark: Mark, hint: CodeLine): Mark | undefined {
  if (!Number.isSafeInteger(hint.first) || !Number.isSafeInteger(hint.number) ||
    hint.first < 1 || hint.number < hint.first || !Number.isFinite(hint.gutterX) ||
    hint.gutterX < 0 || hint.gutterX > 1000) return
  const { width, height, pixels } = frame
  const row = locateRow(frame, hint, (mark.y1 + mark.y2) * height / 2000)
  if (!row) return
  const { pitch, y } = row
  const top = Math.max(0, Math.round(y - pitch * .48))
  const bottom = Math.min(height, Math.round(y + pitch * .5))
  let first = -1, last = -1, inkTop = bottom, inkBottom = top
  for (let x = Math.ceil(row.x + pitch * .55); x < width; x++) {
    if (first >= 0 && x - last > pitch * 2) break
    const base = (top * width + x) * 4
    let a = bottom, b = top
    for (let r = top + 1; r < bottom; r++) {
      const i = (r * width + x) * 4
      if (contrast(pixels, i, base) < 90) continue
      // Ignore horizontal rules and solid background fills.
      if (x > 0 && x + 1 < width && contrast(pixels, i, i - 4) + contrast(pixels, i, i + 4) < 40) continue
      a = Math.min(a, r)
      b = r + 1
    }
    if (a >= b || b - a > pitch * .9) continue
    // A small isolated fold chevron sits between the gutter and the code.
    if (first >= 0 && first - row.x < pitch * 1.2 && last - first < pitch * .7 &&
        inkBottom - inkTop < pitch * .5 && x - last > pitch * .5) {
      first = -1
      inkTop = bottom
      inkBottom = top
    }
    if (first < 0) first = x
    last = x
    inkTop = Math.min(inkTop, a)
    inkBottom = Math.max(inkBottom, b)
  }
  if (first < 0 || first - row.x > width * .12) return
  const norm = (p: number, size: number) => Math.round(Math.max(0, Math.min(size, p)) * 10000 / size) / 10
  const pad = Math.max(2, pitch * .12)
  const baseline = mark.type === 'underline' ? Math.max(inkBottom + pad, y + pitch * .5) : inkBottom + pad
  return { ...mark, x1: norm(first - 1, width), x2: norm(last + 2, width),
    y1: norm(inkTop - pad, height), y2: norm(baseline, height) }
}
