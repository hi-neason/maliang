import { desktopCapturer, nativeImage, systemPreferences, type Display, type NativeImage } from 'electron'
import { startMacStream } from './macStream'
import { startWindowsStream } from './windowsStream'
import { maskBounds } from '../masking'
import type { Mark } from '../shared'
import { AppError } from './errors'
import { labelGaps, lineAligner } from './lineAlignment'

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
    const frame = sources.find(source => source.display_id === String(display.id))?.thumbnail
    return protectFrame(frame, display, masks)
  } catch {
    if (mac && status() !== 'granted') throw new PermissionError()
    throw new AppError('capture')
  }
}

// Both capture backends must erase privacy covers before encoding or cropping.
function protectFrame(frame: NativeImage | undefined, display: Display, masks: Mark[]) {
  const { width, height } = display.bounds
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
}

export async function startTaskCapture(display: Display, masks: Mark[], signal: AbortSignal) {
  const open = process.platform === 'darwin' ? startMacStream : startWindowsStream
  const source = await open(display, 1600, signal)
  return {
    close: source.close,
    async read(fresh: boolean) {
      const frame = await source.read(fresh)
      signal.throwIfAborted()
      if (frame) return protectFrame(frame, display, masks)
    }
  }
}

// Local execution checks compare native pixels. Encode only outbound frames.
export function encodeFrame(frame: NativeImage, quality: number) {
  return 'data:image/jpeg;base64,' + frame.toJPEG(quality).toString('base64')
}

// Only the marked region of the already masked capture leaves the device on
// a single-target explanation. Keep adjacent lines outside the crop.
export function focusMark(frame: NativeImage, mark: Mark) {
  const { width, height } = frame.getSize()
  const x = Math.max(0, Math.floor(mark.x1 * width / 1000) - 4)
  const right = Math.min(width, Math.ceil(mark.x2 * width / 1000) + 4)
  const bottom = Math.min(height, Math.ceil(mark.y2 * height / 1000) + 1)
  const y = Math.max(0, Math.min(Math.floor(mark.y1 * height / 1000) - 1, bottom - 16))
  const crop = frame.crop({ x, y, width: right - x, height: bottom - y })
  const scale = Math.min(3, 1600 / Math.max(right - x, bottom - y))
  return encodeFrame(scale > 1 ? crop.resize({ width: Math.round((right - x) * scale) }) : crop, 95)
}

export async function capture(display: Display, masks: Mark[] = []) {
  const frame = await captureImage(display, masks)
  return {
    get imageUrl() { return encodeFrame(frame, 92) },
    align: lineAligner(frame),
    labelGaps: labelGaps(frame, display.bounds.height),
    focus: (mark: Mark) => focusMark(frame, mark)
  }
}
