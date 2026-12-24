import { nativeImage, systemPreferences, type Display, type NativeImage } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { loadMacAddon } from './macAddon'

interface MacFrames {
  start(displayId: number, width: number, height: number): object | undefined
  mark(): bigint
  // null means pending. Native failures are static categories, never error text.
  read(handle: object, after: bigint): Buffer | string | null | undefined
  close(handle: object): void
}

let addon: Promise<MacFrames> | undefined
function loadFrames() {
  return addon ??= loadMacAddon<MacFrames>('stream', ['ScreenCaptureKit', 'CoreMedia', 'CoreVideo'])
    .catch(error => { addon = undefined; throw error })
}

// Warm only the addon. Permission checks and capture begin inside a task.
export async function prepareMacStream() {
  if (process.platform === 'darwin') await loadFrames().catch(() => {})
}

export async function startMacStream(display: Display, maxEdge: number, signal: AbortSignal) {
  return createFrameReader(display, maxEdge, signal, {
    permitted: () => process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'granted',
    load: loadFrames,
    image: (bytes, size) => nativeImage.createFromBitmap(bytes, size)
  })
}

// Compile in the background on first use. If the stream isn't ready in time,
// this observation falls back to a single capture; later reads can still use it.
export function createFrameReader(display: Display, maxEdge: number, signal: AbortSignal, backend: {
  permitted(): boolean
  load(): Promise<MacFrames>
  image(bytes: Buffer, size: Electron.Size): NativeImage
}) {
  const { width, height } = display.bounds
  const ratio = Math.min(display.scaleFactor, maxEdge / Math.max(width, height))
  const size = { width: Math.round(width * ratio), height: Math.round(height * ratio) }
  let active: { api: MacFrames; handle: object } | undefined
  let closed = false
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    active?.api.close(active.handle)
    active = undefined
  }
  function failed(reason: string) {
    if (!closed && !signal.aborted) console.warn('[Maliang] ScreenCaptureKit unavailable:', reason)
    close()
  }
  async function open() {
    if (signal.aborted || !backend.permitted() || !Number.isInteger(display.id) || display.id <= 0 ||
        !(size.width > 0 && size.height > 0)) return close()
    signal.addEventListener('abort', close, { once: true })
    const api = await backend.load()
    if (closed || !backend.permitted()) return close()
    const handle = api.start(display.id, size.width, size.height)
    if (!handle) return failed('stream-handle')
    active = { api, handle }
  }
  void open().catch(() => failed('addon-load'))

  let first = true
  async function read(afterInput: boolean) {
    const deadline = performance.now() + (first ? 450 : 85)
    first = false
    try {
      let threshold: bigint | undefined
      while (!closed && performance.now() < deadline) {
        if (active) {
          const { api, handle } = active
          threshold ??= afterInput ? api.mark() : 0n
          const bytes = api.read(handle, threshold)
          if (typeof bytes === 'string') {
            failed(bytes)
            return
          }
          if (bytes !== null) {
            if (bytes?.length === size.width * size.height * 4 && backend.permitted()) {
              const image = backend.image(bytes, size)
              if (!image.isEmpty()) return image
            }
            close()
            return
          }
        }
        await delay(8, undefined, { signal })
      }
    } catch {
      failed('frame-read')
    }
  }
  return { read, close }
}
