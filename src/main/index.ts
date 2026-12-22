import {
  app, BrowserWindow, globalShortcut, ipcMain, Menu, net, screen, shell, Tray, nativeImage,
  type Display, type IpcMainEvent
} from 'electron'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAppearance, isMask, promptOverhang, type Action, type Mark, type Preferences, type PanelState, type View } from '../shared'
import { annotate, testConnection } from './vision'
import { capture, PermissionError } from './capture'
import { load, preferences, save, systemLanguage } from './config'
import { messages, resolveLanguage } from '../i18n'
import { AppError, errorMessage } from './errors'

// Respect the OS proxy for remote providers. Keep the renderer offline.
const transport = (url: string, init: RequestInit) => net.fetch(url, init)
const mac = process.platform === 'darwin'
let panel: BrowserWindow
let overlay: BrowserWindow
let tray: Tray
let trayMenu: Menu
let config: Preferences | undefined
let marks: Mark[] = []
const history: Mark[][] = []
const future: Mark[][] = []
const hasSession = () => marks.length > 0 || history.length > 0 || future.length > 0
let promptPosition: Electron.Point | undefined
let target: Display
let pending: AbortController | undefined
let testing: AbortController | undefined
let quitting = false
let saving = false
let initialized = false
const state: PanelState = {
  view: 'settings', busy: false, count: 0, revision: 0, canUndo: false, canRedo: false,
  message: '', shortcut: '', clearShortcut: '', permission: false,
  config: { baseUrl: 'https://api.openai.com/v1', model: '', ...defaultAppearance, language: 'en', configured: false, hasKey: false }
}

function publish() {
  state.busy = !!pending
  state.count = marks.length
  state.canUndo = history.length > 0
  state.canRedo = future.length > 0
  if (config) state.config = {
    baseUrl: config.baseUrl, model: config.model, language: config.language, configured: true, hasKey: !!config.apiKey,
    style: config.style, weight: config.weight, effect: config.effect
  }
  panel.webContents.send('state', state)
}

function draw(visible = marks, animate: number[] = []) {
  const { style, weight, effect } = config ?? defaultAppearance
  overlay.webContents.send('marks', { marks: visible, style, weight, effect, animate })
}

function displayMarks(animate?: number[]) {
  if (marks.length) overlay.setBounds(target.bounds)
  draw(marks, animate)
  if (marks.length) overlay.showInactive()
  else overlay.hide()
}

function createWindow(layer: boolean) {
  const win = new BrowserWindow({
    show: false, enableLargerThanScreen: layer, transparent: true, frame: false, resizable: false,
    hasShadow: false, skipTaskbar: true, alwaysOnTop: true, focusable: !layer,
    fullscreenable: false, maximizable: false, minimizable: false,
    ...(mac ? { type: 'panel' as const } : {}),
    ...(!layer ? { roundedCorners: false } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  win.setAlwaysOnTop(true, layer ? 'pop-up-menu' : 'screen-saver')
  if (mac) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  if (layer) win.setIgnoreMouseEvents(true)
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.on('will-attach-webview', event => event.preventDefault())
  win.webContents.on('render-process-gone', () => {
    if (!quitting) { dismissSession(); win.reload() }
  })
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing || input.key !== 'Escape') return
    event.preventDefault()
    if (pending) cancelRequest()
    else if (state.view === 'toolbar') dismissSession()
    else hide()
  })
  win.on('close', event => {
    if (!quitting) { event.preventDefault(); hide() }
  })
  return win
}

async function loadWindow(win: BrowserWindow, kind: 'panel' | 'overlay') {
  const url = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  if (url) await win.loadURL(url + '/#' + kind)
  else await win.loadFile(join(__dirname, '../renderer/index.html'), { hash: kind })
}

const atPointer = () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
function show(view: View, focus = true) {
  state.view = view
  const area = target.workArea
  const inset = view === 'prompt' ? promptOverhang : 0
  const [width, height] = view === 'settings' ? [480, 636]
    : view === 'toolbar' ? [state.config.language === 'en' ? 275 : 245, 70] : [490, state.message ? 74 : 30]
  const w = Math.min(width + inset, area.width)
  const h = Math.min(height + inset, area.height)
  const position = view === 'prompt' && promptPosition
  const anchor = view === 'settings' ? .45 : view === 'toolbar' ? .97 : .84
  const left = position ? position.x : area.x + Math.round((area.width - width) / 2)
  const top = position ? position.y : area.y + Math.round((area.height - height) * anchor) - inset
  const x = Math.max(area.x, Math.min(left, area.x + area.width - w))
  const y = Math.max(area.y, Math.min(top, area.y + area.height - h))
  // Native vibrancy would also tint the transparent space around the close icon.
  panel.setBounds({ x, y, width: w, height: h })
  publish()
  if (focus) { panel.show(); panel.focus() }
  else panel.showInactive()
}

function cancel() {
  pending?.abort()
  pending = undefined
  testing?.abort()
  testing = undefined
  state.message = ''
  state.permission = false
}

function cancelRequest() {
  if (!pending) return
  cancel()
  displayMarks()
  show('prompt')
}

function resetAnnotations() {
  cancel()
  marks = []
  history.length = 0
  future.length = 0
  state.revision++
  overlay.hide()
  draw()
}

function clear() {
  if (!pending && !hasSession()) return
  if (state.view === 'prompt' && panel.isVisible()) {
    const bounds = panel.getBounds()
    promptPosition = bounds
    target = screen.getDisplayMatching(bounds)
  }
  resetAnnotations()
  if (state.view === 'settings') publish()
  else show('prompt')
}

function dismissSession() {
  resetAnnotations()
  promptPosition = undefined
  panel.hide()
  publish()
}

function hide() {
  if (pending) return cancelRequest()
  cancel()
  if (hasSession()) show('toolbar', false)
  else {
    promptPosition = undefined
    if (config) state.view = 'prompt'
    panel.hide()
    publish()
  }
}

function open(view: 'settings' | 'prompt' = 'prompt') {
  if (!initialized || pending || saving) return
  cancel()
  if (!hasSession()) target = atPointer()
  show(config ? view : 'settings')
}

function moveInHistory(action: 'undo' | 'redo') {
  if (pending || state.view !== 'prompt') return
  const [source, destination] = action === 'undo' ? [history, future] : [future, history]
  const snapshot = source.pop()
  if (!snapshot) return
  destination.push(marks)
  promptPosition = panel.getBounds()
  marks = snapshot
  state.message = ''
  state.permission = false
  displayMarks()
  show('prompt')
}

async function submit(text: string) {
  if (!config || pending || !panel.isVisible() || state.view !== 'prompt' || typeof text !== 'string' || !text.trim() || text.length > 1200) return
  const { language } = config
  const { errors } = messages[language]
  const bounds = panel.getBounds()
  const display = screen.getDisplayMatching(bounds)
  cancel()
  if (hasSession() && display.id !== target.id) {
    promptPosition = undefined
    state.message = errors.screenChanged
    show('prompt')
    return
  }
  target = display
  promptPosition = bounds
  const request = new AbortController()
  pending = request
  try {
    // Keep existing privacy covers visible while hiding all other annotations.
    const masks = marks.filter(isMask)
    panel.hide()
    if (masks.length) draw(masks)
    else overlay.hide()
    await delay(140)
    if (request.signal.aborted) return
    const frame = await capture(target, masks)
    if (request.signal.aborted) return
    if (masks.length) draw()
    if (marks.length) overlay.showInactive()
    show('toolbar', false)
    // Unchanged marks retain their object identity across snapshots.
    const previous = history.at(-1)
    const recentIds = marks.flatMap((mark, index) => previous?.includes(mark) ? [] : [index + 1])
    const result = await annotate(config, text.trim(), frame, request.signal, transport, marks, recentIds)
    if (request.signal.aborted) return
    pending = undefined
    if (result.length === marks.length && result.every((mark, i) => mark === marks[i])) {
      state.message = marks.length ? errors.unchanged : errors.noMatch
      show('prompt')
      return
    }
    const changed = result.flatMap((mark, i) => marks.includes(mark) || isMask(mark) ? [] : [i])
    future.length = 0
    history.push(marks)
    if (history.length > 10) history.shift()
    marks = result
    state.revision++
    displayMarks(changed)
    show('prompt')
  } catch (error) {
    if (request.signal.aborted) return
    pending = undefined
    state.permission = error instanceof PermissionError
    state.message = errorMessage(error, language, 'annotation')
    displayMarks()
    show('prompt')
  }
}

function fromPanel(event: IpcMainEvent | Electron.IpcMainInvokeEvent) {
  return event.sender === panel.webContents && event.senderFrame === panel.webContents.mainFrame
}

function wire() {
  ipcMain.on('ready', (event, channel) => {
    if (channel === 'state' && fromPanel(event)) publish()
    if (channel === 'marks' && event.sender === overlay.webContents) draw()
  })
  ipcMain.on('submit', (event, text) => { if (fromPanel(event)) void submit(text) })
  ipcMain.on('action', (event, action: Action) => {
    if (!fromPanel(event)) return
    switch (action) {
      case 'clear': clear(); break
      case 'undo': case 'redo': moveInHistory(action); break
      case 'cancel': cancelRequest(); break
      case 'hide': hide(); break
      case 'prompt': case 'settings': open(action); break
      case 'permission':
        if (mac) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    }
  })
  ipcMain.handle('configure', async (event, mode, draft: Preferences, reuse: boolean) => {
    const language = resolveLanguage(draft?.language, state.config.language)
    if (!fromPanel(event) || saving || state.view !== 'settings') return messages[language].errors.reopen
    try {
      const next = preferences(draft)
      if (reuse && config?.apiKey && !next.apiKey) {
        if (next.baseUrl !== config.baseUrl) throw new AppError('keyRequired')
        next.apiKey = config.apiKey
      }
      if (mode === 'test') {
        testing?.abort()
        testing = new AbortController()
        await testConnection(next, testing.signal, transport)
      } else if (mode === 'save') {
        saving = true
        testing?.abort()
        await save(next)
        if (state.config.language !== next.language) updateMenus(next.language)
        config = next
        state.message = ''
        if (marks.length) draw()
        show('prompt')
      }
      return ''
    } catch (err) {
      return errorMessage(err, language, 'configuration')
    } finally {
      if (mode === 'save') saving = false
    }
  })
}

function shortcuts() {
  const bind = (key: string, cb: () => void) => {
    if (!globalShortcut.register('CommandOrControl+Shift+' + key, cb)) return ''
    return (mac ? '⌘ ⇧ ' : 'Ctrl+Shift+') + key
  }
  state.shortcut = bind('M', () => {
    if (pending) return
    if (panel.isFocused() && state.view === 'prompt') hide()
    else open()
  })
  state.clearShortcut = bind('K', clear)
  const icon = mac ? 'trayTemplate.png' : 'tray.png'
  const img = nativeImage.createFromPath(join(app.getAppPath(), 'resources', icon))
  if (mac) img.setTemplateImage(true)
  tray = new Tray(img)
  updateMenus(state.config.language)
  if (mac) {
    tray.on('click', () => open('settings'))
    tray.on('right-click', () => tray.popUpContextMenu(trayMenu))
  } else tray.on('click', () => open())
}

function updateMenus(language: Preferences['language']) {
  const t = messages[language]
  tray.setToolTip(mac ? t.trayTip : t.appName)
  const actions = [
    { label: t.currentScreen + '   ' + state.shortcut, click: () => open() },
    { label: t.clearMarks + '   ' + state.clearShortcut, click: clear },
    { label: t.modelStyle + '…', click: () => open('settings') }
  ]
  trayMenu = Menu.buildFromTemplate([
    ...actions, { type: 'separator' },
    { label: t.quit, click: () => app.quit() }
  ])
  if (mac) app.dock?.setMenu(Menu.buildFromTemplate(actions))
  else tray.setContextMenu(trayMenu)

  Menu.setApplicationMenu(mac ? Menu.buildFromTemplate([
    { label: t.appName, submenu: [
      { label: t.settings + '…', accelerator: 'Command+,', click: () => open('settings') },
      { type: 'separator' }, { role: 'hide', label: t.hide }, { role: 'quit', label: t.quit }
    ] },
    { label: t.edit, submenu: [
      { role: 'undo', label: t.undoText }, { role: 'redo', label: t.redo },
      { type: 'separator' }, { role: 'cut', label: t.cut }, { role: 'copy', label: t.copy },
      { role: 'paste', label: t.paste }, { role: 'selectAll', label: t.selectAll }
    ] }
  ]) : null)
}

async function start() {
  state.config.language = systemLanguage()
  try {
    config = await load()
    if (config) state.config.language = config.language
  } catch {
    state.message = messages[state.config.language].errors.load
  }
  target = atPointer()
  panel = createWindow(false)
  overlay = createWindow(true)
  wire()
  shortcuts()
  await Promise.all([loadWindow(panel, 'panel'), loadWindow(overlay, 'overlay')])
  // All-Spaces panels can re-register the Dock tile. Apply artwork only after
  // both have finished initializing and macOS has made the tile visible.
  if (mac && app.dock) {
    if (!app.dock.isVisible()) await app.dock.show()
    app.dock.setIcon(nativeImage.createFromPath(join(app.getAppPath(), 'resources', 'icon.png')))
  }
  initialized = true
  show(config ? 'prompt' : 'settings')
  function refreshDisplays() {
    if (pending || hasSession()) dismissSession()
    target = atPointer()
  }
  screen.on('display-added', refreshDisplays)
  screen.on('display-removed', refreshDisplays)
  screen.on('display-metrics-changed', refreshDisplays)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('before-quit', () => { quitting = true; cancel() })
  app.on('will-quit', () => globalShortcut.unregisterAll())
  app.on('second-instance', () => open())
  app.on('activate', () => { if (!panel?.isVisible()) open() })
  app.whenReady().then(start).catch(error => { console.error(error); app.quit() })
}
