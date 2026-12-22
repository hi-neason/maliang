import type { Mark } from './shared'

// Use the same padded area for the visible overlay and outbound image.
export function maskBounds(mark: Mark, size: { width: number; height: number }) {
  const { width, height } = size
  const x = Math.max(0, Math.floor((mark.x1 - 3) * width / 1000))
  const y = Math.max(0, Math.floor((mark.y1 - 3) * height / 1000))
  const right = Math.min(width, Math.ceil((mark.x2 + 3) * width / 1000))
  const bottom = Math.min(height, Math.ceil((mark.y2 + 3) * height / 1000))
  return { x, y, width: right - x, height: bottom - y }
}
