import type { LabelGap, Mark } from '../shared'

type Size = { width: number; height: number }
type Rect = Size & { x: number; y: number }

const clamp = (value: number, max: number) => Math.max(0, Math.min(max, value))

// The overlay's viewport is already in logical pixels, even on a Retina display.
export function project(mark: Mark, screen: Size) {
  const x1 = clamp(mark.x1, 1000) * screen.width / 1000
  const y1 = clamp(mark.y1, 1000) * screen.height / 1000
  const x2 = clamp(mark.x2, 1000) * screen.width / 1000
  const y2 = clamp(mark.y2, 1000) * screen.height / 1000
  const bounds = {
    x: Math.min(x1, x2), y: Math.min(y1, y2),
    width: Math.abs(x2 - x1), height: Math.abs(y2 - y1)
  }
  return { mark, x1, y1, x2, y2, bounds }
}

function overlap(a: Rect, b: Rect) {
  // Include the stroke, even when a horizontal or vertical arrow has zero area.
  const dx = Math.min(a.x + a.width, b.x + b.width + 2) - Math.max(a.x, b.x - 2)
  const dy = Math.min(a.y + a.height, b.y + b.height + 2) - Math.max(a.y, b.y - 2)
  return Math.max(0, dx) * Math.max(0, dy)
}

export function layoutLabel(
  item: ReturnType<typeof project>, screen: Size, obstacles: Rect[],
  measure: (text: string) => number, gaps: LabelGap[] = []
) {
  const { mark, bounds, x1, y1 } = item
  if (!mark.label?.trim()) return
  // Keep a short caption on one line when the empty area can accommodate
  // the full text, horizontal padding and clearance on both sides.
  const textWidth = measure(mark.label.trim())
  const fits = textWidth <= 364 && gaps.some(({ start, end }) =>
    (end - Math.max(start, mark.x2)) * screen.width / 1000 >= textWidth + 24 + 18)
  const maxWidth = Math.max(1, Math.min(fits ? 364 : 280, screen.width - 36))
  const lines: string[] = []
  let line = ''
  for (const char of mark.label.trim()) {
    if (char === '\n' || (line && measure(line + char) > maxWidth)) {
      lines.push(line)
      line = ''
    }
    if (char !== '\n') line += char
  }
  lines.push(line)
  const maxLines = Math.max(1, Math.floor((screen.height - 22) / 20))
  if (lines.length > maxLines) {
    lines.length = maxLines
    lines[maxLines - 1] = Array.from(lines[maxLines - 1]!).slice(0, -1).join('') + '…'
  }
  const width = Math.max(...lines.map(measure)) + 24
  const height = lines.length * 20 + 10
  const fit = (x: number, y: number) => ({
    x: 6 + clamp(x - 6, screen.width - width - 12),
    y: 6 + clamp(y - 6, screen.height - height - 12),
    width, height
  })
  if (mark.type === 'text') return { box: fit(x1, y1), lines }

  // Keep the arrow head free. Other marks anchor to the edge of the target.
  const target = mark.type === 'arrow' ? { x: x1, y: y1, width: 0, height: 0 } : bounds
  const { x, y } = target
  const midY = y + (target.height - height) / 2
  const midX = x + (target.width - width) / 2
  const spaces = gaps.flatMap(gap => {
    const start = gap.start * screen.width / 1000 + 9
    const end = gap.end * screen.width / 1000 - 9
    const right = Math.max(start, x + target.width + 9)
    const left = Math.min(end, x - 9) - width
    if (right + width <= end) return [fit(right, midY)]
    if (left >= start) return [fit(left, midY)]
    return []
  })
  const distance = (box: Rect) => Math.abs(box.x - midX)
  spaces.sort((a, b) => distance(a) - distance(b) || b.x - a.x)
  // A maximized window leaves no room outside its outline. Put the
  // completion caption just inside the title bar, clear of the border.
  const windowCaption = mark.type === 'rect' && target.width > screen.width * .9 && target.height > screen.height * .9
    ? [fit(midX, y + 8)] : []
  const candidates = [
    ...spaces,
    ...windowCaption,
    fit(x + target.width + 9, midY), fit(x - width - 9, midY),
    fit(midX, y - height - 9), fit(midX, y + target.height + 9)
  ]
  const penalty = (box: Rect) => obstacles.reduce((sum, other) => sum + overlap(box, other), 0)
  const box = candidates.reduce((best, next) => penalty(next) < penalty(best) ? next : best)
  return { box, lines }
}
