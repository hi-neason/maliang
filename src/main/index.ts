import {
  app, BrowserWindow, globalShortcut, ipcMain, Menu, net, screen, shell, Tray, nativeImage, systemPreferences,
  type Display, type IpcMainEvent
} from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { choiceIndex, needsInterpretation } from './computer/choices'
import { getDriver, supportsComputer } from './computer/driver'
import { windowsFocus } from './computer/windows'
import { runComputerTask, TaskError } from './computer/runner'
import { createTaskLog, ensureTaskLogFolder } from './computer/taskLog'
import type { Step } from './computer/planner'
import { defaultAppearance, isMask, promptOverhang, type Action, type AgentCursor, type LabelGap, type Mark, type Preferences, type PanelState, type TaskStatus, type TargetPoint, type View } from '../shared'
import { annotate, testConnection } from './vision'
import { prepareMacStream } from './macStream'
import { capture, PermissionError } from './capture'
import { load, preferences, save, systemLanguage } from './config'
import { messages, resolveLanguage } from '../i18n'
import { AppError, errorMessage } from './errors'

// Respect the OS proxy for remote providers. Keep the renderer offline.
const transport = (url: string, init: RequestInit) => net.fetch(url, init)
const mac = process.platform === 'darwin'
const taskLogFolder = () => join(app.getPath('userData'), 'logs', 'computer-use')
const taskLogs = new Set<ReturnType<typeof createTaskLog>>()
let focusOwner: ReturnType<typeof windowsFocus> | undefined
let panel: BrowserWindow
let overlay: BrowserWindow
let tray: Tray
let trayMenu: Menu
let config: Preferences | undefined
let marks: Mark[] = []
// Layout follows the mark through undo/redo and stays out of model requests.
const captionGaps = new WeakMap<Mark, LabelGap[]>()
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
  computerAvailable: supportsComputer(process.platform, process.getSystemVersion()), accessibility: false,
  view: 'settings', busy: false, count: 0, revision: 0, canUndo: false, canRedo: false,
  message: '', shortcut: '', clearShortcut: '', permission: false,
  config: { baseUrl: 'https://api.openai.com/v1', model: '', ...defaultAppearance, language: 'en', approvalMode: 'smart', configured: false, hasKey: false }
}

function publish() {
  state.busy = !!pending
  state.count = marks.length
  state.canUndo = history.length > 0
  state.canRedo = future.length > 0
  if (config) state.config = {
    baseUrl: config.baseUrl, model: config.model, language: config.language, configured: true, hasKey: !!config.apiKey,
    style: config.style, weight: config.weight, effect: config.effect, approvalMode: config.approvalMode
  }
  panel.webContents.send('state', state)
}

function draw(visible = marks, animate: number[] = [], targets?: TargetPoint[], cursor?: AgentCursor) {
  const { style, weight, effect } = config ?? defaultAppearance
  const labelGaps = visible.map(mark => captionGaps.get(mark))
  overlay.webContents.send('marks', { marks: visible, labelGaps, style, weight, effect, animate, targets, cursor })
}

function displayMarks(animate?: number[], extra: Mark[] = []) {
  const visible = [...marks, ...extra]
  if (visible.length) overlay.setBounds(target.bounds)
  draw(visible, animate)
  if (visible.length) overlay.showInactive()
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
function show(view: View, focus = true, points: TargetPoint[] = [], avoid: Mark[] = []) {
  // A completed task can leave a different app in front. Snapshot it even
  // when showing the prompt without taking focus, before its next activation.
  if (focus || view === 'prompt' || view === 'toolbar') focusOwner?.remember()
  state.view = view
  const area = target.workArea
  const inset = view === 'prompt' ? promptOverhang : 0
  const [width, height] = view === 'settings' ? [480, 636]
    : view === 'task' ? [490, state.task?.phase === 'confirm' || state.task?.phase === 'choosing' ? 192 : 118]
    : view === 'toolbar' ? [state.config.language === 'en' ? 275 : 245, 70] : [490, state.message ? 74 : 30]
  const w = Math.min(width + inset, area.width)
  const h = Math.min(height + inset, area.height)
  const position = view === 'prompt' && promptPosition
  const anchor = view === 'task' ? ((points[0]?.y ?? 0) > 500 ? .04 : .96) : view === 'settings' ? .45 : view === 'toolbar' ? .97 : .84
  const left = position ? position.x : area.x + Math.round((area.width - width) / 2)
  const top = position ? position.y : area.y + Math.round((area.height - height) * anchor) - inset
  let x = Math.max(area.x, Math.min(left, area.x + area.width - w))
  let y = Math.max(area.y, Math.min(top, area.y + area.height - h))
  if (points.length > 1 || avoid.length) {
    // Keep the question and number badges from covering one another.
    const locations = [0.5, 0.03, 0.97].flatMap(u => [0.96, 0.04, 0.5].map(v => ({
      x: area.x + Math.round((area.width - w) * u), y: area.y + Math.round((area.height - h) * v)
    })))
    const free = [{ x, y }, ...locations].find(loc => points.every(point => {
      const px = target.bounds.x + point.x * target.bounds.width / 1000
      const py = target.bounds.y + point.y * target.bounds.height / 1000
      return px < loc.x - 64 || px > loc.x + w + 64 || py < loc.y - 64 || py > loc.y + h + 64
    }) && avoid.every(mark => {
      const b = target.bounds
      const left = b.x + Math.min(mark.x1, mark.x2) * b.width / 1000
      const right = b.x + Math.max(mark.x1, mark.x2) * b.width / 1000
      const top = b.y + Math.min(mark.y1, mark.y2) * b.height / 1000
      const bottom = b.y + Math.max(mark.y1, mark.y2) * b.height / 1000
      const marginX = mark.label ? 325 : 18
      const marginY = mark.label ? 80 : 36
      return right < loc.x - marginX || left > loc.x + w + marginX || bottom < loc.y - marginY || top > loc.y + h + marginY
    }))
    if (free) { x = free.x; y = free.y }
  }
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
  state.accessibility = false
  state.completed = false
  state.task = undefined
}

function cancelRequest(message?: string) {
  if (!pending) return
  const task = state.view === 'task'
  cancel()
  if (task) state.message = message ?? messages[state.config.language].computer.stopped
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
  cancel()
  displayMarks()
  show('prompt')
}

function begin(text: string) {
  if (pending || !panel.isVisible() || state.view !== 'prompt' || typeof text !== 'string' || !text.trim() || text.length > 1200) return false
  const bounds = panel.getBounds()
  const display = screen.getDisplayMatching(bounds)
  cancel()
  if (hasSession() && display.id !== target.id) {
    promptPosition = undefined
    state.message = messages[state.config.language].errors.screenChanged
    show('prompt')
    return false
  }
  target = display
  promptPosition = bounds
  return true
}

function recordMarks(result: Mark[]) {
  const changed = result.flatMap((mark, i) => marks.includes(mark) || isMask(mark) ? [] : [i])
  future.length = 0
  history.push(marks)
  if (history.length > 10) history.shift()
  marks = result
  return changed
}

async function submit(text: string) {
  if (!config || !begin(text)) return
  const { language } = config
  const { errors } = messages[language]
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
    const changed = recordMarks(result)
    for (const i of changed) {
      if (result[i].label) captionGaps.set(result[i], frame.labelGaps(result[i]))
    }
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

function taskReply(
  request: AbortController, status: TaskStatus, present: (state: TaskStatus) => void, choices?: (TargetPoint & { target: string })[],
  interpret?: (answer: string) => Promise<number>
) {
  const token = randomUUID()
  const channel = choices ? 'choose-task' : 'approve-task'
  const expiresAt = choices ? undefined : Date.now() + 45_000
  return new Promise<number>((resolve, reject) => {
    let closed = false
    const timer = expiresAt ? setTimeout(expire, 45_000) : undefined
    function finish(index: number, error?: Error) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      ipcMain.removeListener(channel, reply)
      request.signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(index)
    }
    function expire() { finish(-1, new TaskError('timeout')) }
    function abort() { finish(-1, request.signal.reason) }
    async function reply(event: IpcMainEvent, supplied: unknown, answer: unknown) {
      if (!fromPanel(event) || pending !== request || supplied !== token || state.task?.token !== token) return
      if (expiresAt && Date.now() >= expiresAt) return expire()
      if (!choices) return finish(0)
      if (typeof answer !== 'string' || answer.length > 120) return
      const index = choiceIndex(answer, choices)
      if (index >= 0) return finish(index)
      const task = state.task
      if (!task || task.readingChoice) return
      if (interpret && needsInterpretation(answer, choices)) {
        task.readingChoice = true
        publish()
        const resolved = await interpret(answer).catch(() => -1)
        if (closed || pending !== request || state.task !== task) return
        task.readingChoice = false
        if (resolved >= 0 && resolved < choices.length) return finish(resolved)
      }
      task.invalidChoice = true
      publish()
    }
    request.signal.addEventListener('abort', abort, { once: true })
    ipcMain.on(channel, reply)
    present({ ...status, token, expiresAt })
  })
}

async function runTask(text: string) {
  if (!config || !state.computerAvailable || !begin(text)) return
  const log = createTaskLog(taskLogFolder())
  const { language } = config
  const { computer } = messages[language]
  const request = new AbortController()
  const { signal } = request
  pending = request
  const masks = marks.filter(isMask)
  const origin = screen.getCursorScreenPoint()
  let previous = {
    x: Math.max(0, Math.min(1000, (origin.x - target.bounds.x) * 1000 / target.bounds.width)),
    y: Math.max(0, Math.min(1000, (origin.y - target.bounds.y) * 1000 / target.bounds.height))
  }
  let sequence = 0
  let pointing = false
  const hideControls = (keepCursor = false) => {
    focusOwner?.restore()
    panel.hide()
    if (keepCursor && pointing) return
    pointing = false
    if (masks.length) draw(masks)
    else overlay.hide()
  }
  const present = (status: TaskStatus, point?: Step) => {
    signal.throwIfAborted()
    state.task = status
    if (point) {
      overlay.setBounds(target.bounds)
      const { x, y } = point
      const phase = status.phase === 'confirm' ? 'confirm' : status.phase === 'executing' ? 'click' : 'move'
      draw(masks, [], undefined, { x, y, phase, from: previous, sequence: ++sequence })
      previous = { x, y }
      pointing = true
      overlay.showInactive()
      // Preview/pulse run independently of dispatch. Never flash a status
      // window for a single frame between two local inputs.
      if (status.phase === 'preview' || status.phase === 'executing') return
    } else if (!pointing) {
      if (masks.length) draw(masks)
      else overlay.hide()
    }
    show('task', status.phase === 'confirm', point ? [point] : [])
  }
  let animate: number[] = []
  let evidence: Mark[] = []
  let overflow: Mark[] = []
  taskLogs.add(log)
  try {
    const stop = () => { if (pending === request) cancelRequest() }
    if (!globalShortcut.register('Escape', stop)) {
      log.write('start', { mode: config.approvalMode })
      throw new TaskError('noStop')
    }
    const timeout = setTimeout(() => {
      if (pending === request) {
        log.write('end', { result: 'cancelled', reason: 'timeout', code: 'limit' })
        cancelRequest(computer.limit)
      }
    }, 240_000)
    signal.addEventListener('abort', () => {
      log.write('end', { result: 'cancelled', code: 'cancelled' })
      clearTimeout(timeout)
      globalShortcut.unregister('Escape')
    }, { once: true })

    const result = await runComputerTask({
      config, goal: text.trim(), display: target, marks, signal, transport, trace: log.write,
      hide: hideControls, present,
      confirm: async (status, point) => {
        await taskReply(request, status, next => present(next, point))
      },
      chooseApp: (status, labels) => taskReply(request, status, next => {
        signal.throwIfAborted()
        state.task = next
        show('task', true)
      }, labels.map((target, i) => ({ target, x: i % 2 * 100, y: Math.floor(i / 2) * 100 }))),
      choose: (status, choices, interpret) => taskReply(request, status, next => {
        signal.throwIfAborted()
        state.task = next
        overlay.setBounds(target.bounds)
        const points = choices.map(({ x, y }) => ({ x, y }))
        draw(masks, [], points)
        overlay.showInactive()
        show('task', true, points)
      }, choices, interpret)
    })
    if (signal.aborted) return
    if (result.kind === 'done') {
      evidence = result.marks
      evidence.forEach((mark, i) => {
        if (result.gaps[i]?.length) captionGaps.set(mark, result.gaps[i])
      })
      // Keep the 32 editable slots and all privacy masks intact. Excess
      // evidence remains visible until the next redraw, without mutating history.
      const available = 32 - marks.length
      overflow = evidence.slice(available)
      if (available) animate = recordMarks([...marks, ...evidence.slice(0, available)])
      animate.push(...overflow.map((_, i) => marks.length + i))
      state.revision++
      state.completed = true
    }
    state.message = result.summary
  } catch (error) {
    if (signal.aborted) return
    // Also cover failures during setup, before the runner takes over.
    log.write('end', { result: 'failed', code: error instanceof TaskError ? error.code : 'unknown' })
    state.accessibility = mac && error instanceof TaskError && error.code === 'access'
    state.permission = error instanceof PermissionError
    if (error instanceof TaskError) {
      const prefix = error.action ? (error.code === 'failed' ? computer.attemptedAction : computer.blockedAction)
        .replace('{step}', String(error.action.number)).replace('{action}', computer.actions[error.action.kind]) : ''
      state.message = prefix + (!mac && error.code === 'unavailable' ? computer.windowsUnavailable : computer[error.code])
    } else state.message = error instanceof AppError && error.key === 'invalidResult' ? computer.invalid
      : error instanceof AppError ? errorMessage(error, language, 'annotation') : computer.failed
  } finally {
    void log.flush().finally(() => taskLogs.delete(log))
    if (pending === request) {
      request.abort()
      pending = undefined
      state.task = undefined
      displayMarks(animate, overflow)
      // Leave a successfully activated application in front.
      show('prompt', !state.completed, [], evidence)
    }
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
  ipcMain.on('run-task', (event, goal) => { if (fromPanel(event)) void runTask(goal) })
  ipcMain.on('submit', (event, text) => { if (fromPanel(event)) void submit(text) })
  ipcMain.on('action', (event, action: Action) => {
    if (!fromPanel(event)) return
    switch (action) {
      case 'clear': clear(); break
      case 'undo': case 'redo': moveInHistory(action); break
      case 'cancel': cancelRequest(); break
      case 'hide': hide(); break
      case 'prompt': case 'settings': open(action); break
      case 'accessibility':
        if (mac && state.accessibility) void shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
        break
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
    { label: t.modelStyle + '…', click: () => open('settings') },
    { label: t.taskLogs, click: () => {
      const folder = taskLogFolder()
      void ensureTaskLogFolder(folder).then(() => shell.openPath(folder))
        .catch(() => console.warn('[Maliang] Could not open the task log folder.'))
    } }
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
  void ensureTaskLogFolder(taskLogFolder()).catch(() => console.warn('[Maliang] Task log directory unavailable.'))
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
  if (process.platform === 'win32' && state.computerAvailable) {
    try {
      focusOwner = windowsFocus(panel)
    } catch {
      state.computerAvailable = false
      state.message = messages[state.config.language].computer.windowsUnavailable
    }
  }
  wire()
  shortcuts()
  await Promise.all([loadWindow(panel, 'panel'), loadWindow(overlay, 'overlay')])
  // All-Spaces panels can re-register the Dock tile. Apply artwork only after
  // both have finished initializing and macOS has made the tile visible.
  if (mac && app.dock) {
    if (!app.dock.isVisible()) await app.dock.show()
    app.dock.setIcon(nativeImage.createFromPath(join(app.getAppPath(), 'resources', 'icon.png')))
  }
  // Observe external app activation before the user summons the prompt.
  if (mac && state.computerAvailable && process.env.ELECTRON_RENDERER_URL && systemPreferences.isTrustedAccessibilityClient(false)) {
    void getDriver().catch(() => {})
    void prepareMacStream()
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
  app.on('before-quit', event => {
    if (quitting) return
    quitting = true
    cancel()
    if (taskLogs.size) {
      event.preventDefault()
      const flushed = Promise.all([...taskLogs].map(log => log.flush()))
      void Promise.race([flushed, delay(500)]).then(() => app.quit())
    }
  })
  app.on('will-quit', () => globalShortcut.unregisterAll())
  app.on('second-instance', () => open())
  app.on('activate', () => { if (!panel?.isVisible()) open() })
  app.whenReady().then(start).catch(error => { console.error(error); app.quit() })
}
