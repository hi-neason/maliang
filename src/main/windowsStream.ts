import { BrowserWindow, desktopCapturer, nativeImage, session, type Display, type NativeImage } from 'electron'
import { randomUUID } from 'node:crypto'

// The only page in this temporary session is supplied in memory. Keep the most
// recent VideoFrame in Chromium and only copy pixels when the task requests one.
const origin = 'https://maliang-capture.invalid'
const page = origin + '/'
const start = `(async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false })
  const track = stream.getVideoTracks()[0]
  const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader()
  let latest, received, notify
  async function pump() {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        latest?.close()
        latest = value
        received = performance.now()
        notify?.()
      }
    } finally {
      latest?.close()
      latest = undefined
      notify?.()
      track.stop()
    }
  }
  pump().catch(() => {})
  let canvas
  window.readFrame = async (fresh, width, height) => {
    if (track.readyState !== 'live') return
    if (fresh || !latest || performance.now() - received > 100) {
      // One frame may already be in transit when the panel is hidden.
      // Discard it and require a newer presentation timestamp for fresh reads.
      const deadline = performance.now() + 135
      for (let i = 0; i < (fresh ? 2 : 1); ++i) {
        const previous = latest?.timestamp
        await new Promise(resolve => {
          const timer = setTimeout(resolve, Math.max(0, deadline - performance.now()))
          notify = () => { clearTimeout(timer); resolve() }
        })
        notify = undefined
        if (!latest || (previous !== undefined && latest.timestamp <= previous)) return
      }
    }
    if (Math.abs(latest.displayWidth * height / (latest.displayHeight * width) - 1) > 0.015) return
    let frame
    if (latest.displayWidth === width && latest.displayHeight === height) {
      frame = latest.clone()
    } else {
      canvas ??= new OffscreenCanvas(width, height)
      canvas.getContext('2d', { alpha: false }).drawImage(latest, 0, 0, width, height)
      frame = new VideoFrame(canvas, { timestamp: 0 })
    }
    try {
      const pixels = new Uint8Array(width * height * 4)
      await frame.copyTo(pixels, { format: 'BGRA', layout: [{ offset: 0, stride: width * 4 }] })
      return pixels
    } finally {
      frame.close()
    }
  }
})()`

export async function startWindowsStream(display: Display, maxEdge: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const ratio = Math.min(display.scaleFactor, maxEdge / Math.max(display.bounds.width, display.bounds.height))
  const width = Math.round(display.bounds.width * ratio)
  const height = Math.round(display.bounds.height * ratio)
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 4096)) throw Error('Invalid capture size')
  const task = session.fromPartition('maliang-capture-' + randomUUID(), { cache: false })
  const win = new BrowserWindow({
    show: false, skipTaskbar: true, focusable: false, width: 1, height: 1,
    webPreferences: { session: task, sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, devTools: false }
  })
  const contents = win.webContents
  let closed = false
  let stop!: () => void
  const stopped = new Promise<undefined>(resolve => { stop = () => resolve(undefined) })
  function close() {
    if (closed) return
    closed = true
    stop()
    signal.removeEventListener('abort', close)
    if (!win.isDestroyed()) win.destroy()
  }
  contents.once('destroyed', () => {
    task.setDisplayMediaRequestHandler(null)
    task.setPermissionCheckHandler(null)
    task.setPermissionRequestHandler(null)
    task.webRequest.onBeforeRequest(null)
    task.protocol.unhandle('https')
  })

  async function open() {
    task.protocol.handle('https', request => request.url === page
      ? new Response('<!doctype html>', { headers: {
        'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; form-action 'none'"
      } })
      : Response.error())
    task.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.url !== page || details.resourceType !== 'mainFrame' }))
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', event => event.preventDefault())
    contents.once('render-process-gone', close)
    win.once('closed', close)
    signal.addEventListener('abort', close, { once: true })
    task.setPermissionCheckHandler((wc, permission) => wc === contents && permission === 'display-capture' && wc.getURL() === page)
    task.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(wc === contents && permission === 'display-capture' && details.isMainFrame && wc.getURL() === page)
    })
    const [sources] = await Promise.all([
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
      win.loadURL(page)
    ])
    const selected = sources.find(source => source.display_id === String(display.id))
    if (closed || !selected || contents.getURL() !== page) throw Error('Capture display unavailable')
    let granted = false
    task.setDisplayMediaRequestHandler((request, callback) => {
      if (closed || granted || request.frame !== contents.mainFrame || contents.getURL() !== page ||
          (request.securityOrigin !== origin && request.securityOrigin !== page) || !request.videoRequested || request.audioRequested) {
        return callback(null)
      }
      granted = true
      callback({ video: selected })
    })
    await contents.executeJavaScript(start, true)
  }

  const timer = setTimeout(close, 2000)
  try {
    await Promise.race([open(), stopped])
    if (closed) throw Error('Capture stopped')
  } catch (error) {
    close()
    throw error
  } finally {
    clearTimeout(timer)
  }
  return {
    close,
    async read(afterInput: boolean): Promise<NativeImage | undefined> {
      if (closed) return
      const timer = setTimeout(close, 300)
      try {
        const pixels = await Promise.race([
          contents.executeJavaScript(`window.readFrame(${!!afterInput}, ${width}, ${height})`), stopped
        ])
        if (!closed && pixels instanceof Uint8Array && pixels.byteLength === width * height * 4) {
          const image = nativeImage.createFromBitmap(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), { width, height })
          if (!image.isEmpty()) return image
        }
      } catch {
        close()
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
