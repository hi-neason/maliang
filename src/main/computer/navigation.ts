import type { NativeImage, Rectangle } from 'electron'

function contrast(left: Buffer, i: number, right: Buffer, j: number) {
  return Math.abs(left[i] - right[j]) + Math.abs(left[i+1] - right[j+1]) + Math.abs(left[i+2] - right[j+2])
}

export function pixelChanges(left: Buffer, right: Buffer) {
  let count = 0
  for (let i = 0; i < left.length; i += 4) {
    if (contrast(left, i, right, i) > 72) count++
  }
  return count
}

// Compare only the visible interior of the browser, excluding tabs, address
// bar, bookmarks and scrollbars. Coordinates are in DIPs, captures in pixels.
export function browserBody(image: NativeImage, window: Rectangle | null, display: Rectangle) {
  const box = window ?? display
  const size = image.getSize()
  const x = (n: number) => Math.round((n - display.x) * size.width / display.width)
  const y = (n: number) => Math.round((n - display.y) * size.height / display.height)
  const left = Math.max(0, x(box.x + 12))
  const top = Math.max(0, y(box.y + Math.min(150, box.height * .35)))
  const width = Math.min(size.width, x(box.x + box.width - 22)) - left
  const height = Math.min(size.height, y(box.y + box.height - 18)) - top
  const body = width > 0 && height > 0 ? image.crop({ x: left, y: top, width, height }) : image
  return body.resize({ width: 384, height: 240 }).toBitmap()
}

// Blank frames, unchanged overlays and a static page header are insufficient.
// Wait for new detail across several rows. Only the model verifies success.
export function hasNewDetail(before: Buffer, pixels: Buffer) {
  const stride = 384 * 4
  let rows = 0
  for (let start = 0; start + stride <= pixels.length; start += stride) {
    let edges = 0
    for (let i = start + 4; i < start + stride; i += 4) {
      if (contrast(pixels, i, pixels, i-4) > 72 && contrast(pixels, i, before, i) > 72 && ++edges >= 8) {
        if (++rows >= 6) return true
        break
      }
    }
  }
  return false
}
