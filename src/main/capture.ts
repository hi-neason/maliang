import { desktopCapturer, nativeImage, systemPreferences, type Display, type NativeImage } from 'electron'
import { maskBounds } from '../masking'
import type { Mark } from '../shared'
import { AppError } from './errors'

export class PermissionError extends AppError {
  constructor() { super('permission') }
}

// Match the source by ID, never by its order in the list. The target may be
// unplugged between hiding the panel and obtaining a frame.
export async function captureImage(display: Display, masks: Mark[] = [], maxEdge = 2560): Promise<NativeImage> {
  const mac = process.platform === 'darwin'
  const status = () => systemPreferences.getMediaAccessStatus('screen')
  if (mac && ['denied', 'restricted'].includes(status())) throw new PermissionError()
  const { width, height } = display.bounds
  const ratio = Math.min(display.scaleFactor, maxEdge / Math.max(width, height))
  const thumbnailSize = { width: Math.round(width * ratio), height: Math.round(height * ratio) }
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
    if (mac && status() !== 'granted') throw new PermissionError()
    let frame = sources.find(source => source.display_id === String(display.id))?.thumbnail
    if (!frame || frame.isEmpty()) throw new Error()
    const size = frame.getSize()
    if (Math.abs(size.width * height / (size.height * width) - 1) > 0.015) throw new Error()
    if (masks.length) {
      // A capture backend may omit overlay windows. Overwrite the pixels before JPEG encoding.
      const pixels = frame.toBitmap()
      if (pixels.length !== size.width * size.height * 4) throw new Error()
      const block = Buffer.from([32, 32, 32, 255])
      for (const mask of masks) {
        const box = maskBounds(mask, size)
        for (let row = box.y; row < box.y + box.height; row++) {
          const start = (row * size.width + box.x) * 4
          pixels.fill(block, start, start + box.width * 4)
        }
      }
      frame = nativeImage.createFromBitmap(pixels, size)
      if (frame.isEmpty()) throw new Error()
    }
    return frame
  } catch {
    if (mac && status() !== 'granted') throw new PermissionError()
    throw new AppError('capture')
  }
}

// Local execution checks compare native pixels. Encode only outbound frames.
export function encodeFrame(frame: NativeImage, quality: number) {
  return 'data:image/jpeg;base64,' + frame.toJPEG(quality).toString('base64')
}

export async function capture(display: Display, masks: Mark[] = []) {
  return encodeFrame(await captureImage(display, masks), 92)
}
