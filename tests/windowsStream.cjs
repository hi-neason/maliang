// Run with: electron tests/windowsStream.cjs. All frames come from a local
// synthetic canvas. Neither monitor enumeration nor display capture is used.
const assert = require('node:assert/strict')
const { app, BrowserWindow, desktopCapturer, session } = require('electron')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const profile = mkdtempSync(join(tmpdir(), 'maliang-stream-'))
app.setPath('userData', profile)
app.on('window-all-closed', () => {})
app.on('quit', () => rmSync(profile, { recursive: true, force: true }))
require('tsx/cjs')
const { startWindowsStream } = require('../src/main/windowsStream.ts')

async function test() {
  await app.whenReady()
  app.dock?.hide()
  const display = { id: 77, scaleFactor: 1, bounds: { width: 320, height: 240 } }
  desktopCapturer.getSources = async () => [{ display_id: '77', id: 'fake' }]
  let contents
  app.on('web-contents-created', (_, wc) => {
    contents = wc
    const execute = wc.executeJavaScript.bind(wc)
    wc.executeJavaScript = async (code, gesture) => {
      if (code.includes('getDisplayMedia')) {
        await execute(`
          if (!isSecureContext || typeof require !== 'undefined') throw Error('unsafe context')
          const canvas = document.createElement('canvas')
          canvas.width = 320
          canvas.height = 240
          const ctx = canvas.getContext('2d')
          const capture = canvas.captureStream(0)
          navigator.mediaDevices.getDisplayMedia = async () => capture
          window.draw = color => {
            ctx.fillStyle = color
            ctx.fillRect(0,0,320,240)
            capture.getVideoTracks()[0].requestFrame()
          }
          void 0
        `)
      }
      return execute(code, gesture)
    }
  })
  const task = new AbortController()
  await assert.rejects(startWindowsStream({ ...display, id: 0 }, 160, task.signal), /unavailable/)
  const stream = await startWindowsStream(display, 160, task.signal)
  assert.notEqual(contents.session, session.defaultSession)
  assert.equal(contents.session.isPersistent(), false)
  assert.equal(BrowserWindow.fromWebContents(contents).isVisible(), false)
  assert.equal(await contents.executeJavaScript('fetch("https://remote.invalid").then(()=>true,()=>false)'), false)
  for (const [color, channel] of [['red', 2], ['blue', 0]]) {
    const pending = stream.read(true)
    await contents.executeJavaScript('draw("black")')
    await new Promise(resolve => setTimeout(resolve, 32))
    await contents.executeJavaScript('draw("' + color + '")')
    const image = await pending
    assert.ok(image, 'expected a new frame')
    assert.deepEqual(image.getSize(), { width: 160, height: 120 })
    assert.ok(image.toBitmap()[channel] > 240)
  }
  assert.equal(await stream.read(true), undefined, 'a stale frame cannot verify input')
  const pending = stream.read(true)
  const destroyed = new Promise(resolve => contents.once('destroyed', resolve))
  task.abort()
  assert.equal(await pending, undefined)
  await destroyed
  assert.equal(contents.isDestroyed(), true)
  assert.equal(await stream.read(false), undefined)
  stream.close()
  console.log('Isolated frame stream passed')
}

setTimeout(() => app.exit(2), 8000)
test().then(() => app.quit(), err => { console.error(err); app.exit(1) })
