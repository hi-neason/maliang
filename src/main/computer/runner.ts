import { app as desktop, shell, systemPreferences, type Display, type NativeImage } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { isMask, type Mark, type Preferences, type TaskStatus } from '../../shared'
import { messages } from '../../i18n'
import { maskBounds } from '../../masking'
import { AppError } from '../errors'
import { screenEvidence, windowEvidence } from './evidence'
import { browserBody, hasNewDetail, lookupBody, lookupOnly, pixelChanges } from './navigation'
import { startQueue } from './queue'
import type { TaskTrace } from './taskLog'
import { captureImage, encodeFrame, startTaskCapture } from '../capture'
import type { Transport } from '../vision'
import { getDriver, type ChangeWatch, type Driver, type Target } from './driver'
import { requestedAbout, showAbout, supportsAbout } from './about'
import { searchURL } from './web'
import { calculatorKey, matchingControls } from './choices'
import { activateApplication, requestedLaunch, resolveApplication, searchName, withDefaultBrowser } from './launch'
import { expressionLimit, identify, interpretChoice, InvalidCompletion, InvalidDecision, plan, UnsupportedKey, type ActionStep, type Decision, type OpenApp, type Step } from './planner'
import { applyApprovalMode, assess, hasLabel, iconThreshold, isEditor, requestsNewTextFile, restrictedApp, type Assessment, type Denial } from './policy'

export class TaskError extends Error {
  constructor(readonly code: Denial | 'unsupportedKey' | 'selectAllUnsupported' | 'focus' | 'unavailable' | 'stale' | 'interrupted' | 'failed' | 'limit' |
    'timeout' | 'duplicate' | 'unverified' | 'masked' | 'noStop' | 'ambiguousApp' | 'appNotFound' | 'launchFailed' | 'access' | 'foreignTarget' |
    'targetChanged' | 'unstableResult' | 'obscured',
    readonly action?: { number: number; kind: Step['kind'] }) {
    super(code)
  }
}

interface TaskOptions {
  config: Preferences
  goal: string
  display: Display
  marks: Mark[]
  signal: AbortSignal
  transport: Transport
  trace?: TaskTrace
  hide: (keepCursor?: boolean) => void
  present: (status: TaskStatus, point?: Step) => void
  confirm: (status: TaskStatus, point?: Step) => Promise<void>
  chooseApp: (status: TaskStatus, labels: string[]) => Promise<number>
  choose: (status: TaskStatus, options: Step[], interpret: (answer: string) => Promise<number>) => Promise<number>
}

const limit = 12
const calculatorPath = '/System/Applications/Calculator.app'
const pixel = (n: number, length: number) => Math.min(length - 1, Math.round(n * length / 1000))

function patch(image: NativeImage, step: Step, w: number, h: number) {
  const size = image.getSize()
  const width = Math.min(w, size.width)
  const height = Math.min(h, size.height)
  const x = Math.max(0, Math.min(size.width - width, pixel(step.x, size.width) - width / 2))
  const y = Math.max(0, Math.min(size.height - height, pixel(step.y, size.height) - height / 2))
  return {
    image: image.crop({ x, y, width, height }),
    x: Math.round((pixel(step.x, size.width) - x) * 1000 / width),
    y: Math.round((pixel(step.y, size.height) - y) * 1000 / height)
  }
}

// Compare both the icon and its wider context. Ignore small JPEG differences.
function changes(a: NativeImage, b: NativeImage, width: number, height: number) {
  return pixelChanges(a.resize({ width, height }).toBitmap(), b.resize({ width, height }).toBitmap())
}

function difference(a: NativeImage, b: NativeImage, step: Step) {
  return {
    near: changes(patch(a, step, 96, 80).image, patch(b, step, 96, 80).image, 72, 60),
    page: changes(a, b, 384, 240)
  }
}

const runtime = {
  getDriver, captureImage, trusted: () => process.platform === 'win32' || systemPreferences.isTrustedAccessibilityClient(false),
  defaultBrowser: () => desktop.getApplicationInfoForProtocol('https://localhost/').then(info => info.path).catch(() => ''),
  appIcon: (path: string) => desktop.getFileIcon(path).then(icon => icon.toDataURL()).catch(() => undefined),
  open: (path: string) => shell.openPath(path)
}

type TaskResources = {
  frames?: Awaited<ReturnType<typeof startTaskCapture>>
  watch?: ChangeWatch
  queue?: ReturnType<typeof startQueue>
}

export async function runComputerTask(options: TaskOptions, host = runtime) {
  const resources: TaskResources = {}
  const { trace, signal, display, config } = options
  trace?.('start', { mode: config.approvalMode, width: display.bounds.width, height: display.bounds.height,
    model: config.model.trim() === 'deepseek-v4-flash' ? 'deepseek-v4-flash' : 'other' })
  try {
    const result = await execute(options, host, resources)
    trace?.('end', { result: result.kind })
    return result
  } catch (error) {
    const code = error instanceof TaskError ? error.code : error instanceof AppError ? error.key : 'unknown'
    trace?.('end', { result: signal.aborted ? 'cancelled' : 'failed', code: signal.aborted ? 'cancelled' : code,
      status: error instanceof AppError ? error.status : undefined,
      step: error instanceof TaskError ? error.action?.number : undefined,
      action: error instanceof TaskError ? error.action?.kind : undefined })
    throw error
  } finally {
    resources.queue?.close()
    resources.watch?.close()
    resources.frames?.close()
  }
}

async function execute(options: TaskOptions, host: typeof runtime, task: TaskResources) {
  const { config, goal, display, marks, signal, transport, hide, present, choose } = options
  const t = messages[config.language].computer
  const masks = marks.filter(isMask)
  const newTextFile = process.platform === 'win32' && requestsNewTextFile(goal)
  const history: ActionStep[] = []
  const log: TaskTrace = (event, fields) => options.trace?.(event, { step: history.length + 1, ...fields })
  let frameId = 0, planId = 0
  const targetIds = new Map<string, number>()
  // Separate time to HTTP headers from time to a complete decision. A
  // provider may reject streaming and receive a second, non-streaming call.
  function trackedTransport(source: 'planner' | 'choice' | 'icon', plan?: number): Transport {
    if (!options.trace) return transport
    const step = history.length + 1
    return async (url, init) => {
      const started = performance.now()
      try {
        const response = await transport(url, init)
        log('http', { step, plan, source, status: response.status, durationMs: performance.now() - started,
          stream: response.headers.get('content-type')?.includes('text/event-stream') })
        return response
      } catch (error) {
        log('http', { step, plan, source, result: 'failed', durationMs: performance.now() - started })
        throw error
      }
    }
  }
  const confirm: TaskOptions['confirm'] = async (status, point) => {
    log('approval', { action: status.kind, reason: 'requested' })
    await options.confirm(status, point)
    log('approval', { action: status.kind, result: 'approved' })
  }
  const bounds = display.bounds
  // Keep only the step number and action kind. Never echo proposed text,
  // control names, credentials or paths in a policy error.
  function blocked(reason: Denial, step: Step) {
    return new TaskError(reason, { number: history.length + 1, kind: step.kind })
  }
  const pause = (ms: number) => delay(ms, undefined, { signal })
  const initial: TaskStatus = { phase: 'observing', step: 1, limit, purpose: goal, target: '', app: '', value: '' }
  present(initial)
  const driver = await host.getDriver(signal).catch(() => { throw new TaskError('unavailable') })
  signal.throwIfAborted()
  let pid = await driver.front() || await driver.previous()
  if (!pid) {
    // The adapter may have loaded only after Maliang received keyboard focus.
    hide()
    await pause(75)
    pid = await driver.front() || await driver.previous()
  }

  async function checkFocus() {
    signal.throwIfAborted()
    let current = await driver.front()
    // During an activation transition the OS can briefly report no owner.
    // Never wait through a different application or pull focus back from it.
    for (let i = 0; pid && !current && i < 6; i++) {
      await pause(25)
      current = await driver.front()
    }
    if (current !== pid) {
      log('guard', { reason: 'focusChanged', pid: current })
      throw new TaskError('stale')
    }
  }

  let streamAttempted = false, reportedFallback = false
  let notification = 0
  let continuation: { target: Target; hands: number; at: number } | undefined
  let clickedEditor: { target: Target; hands: number } | undefined
  let hidePreview = false

  function waitForChange(ms: number) {
    if (!task.watch) return pause(ms)
    return task.watch.wait(notification, ms, signal).then(() => { notification = task.watch?.version() ?? 0 })
  }

  async function uncover(keepCursor = false) {
    signal.throwIfAborted()
    hide(keepCursor && !hidePreview && !!task.frames && process.platform === 'darwin')
    if (pid && !(await driver.front()) && await driver.previous() === pid) await driver.restore(pid)
    // Capture streams wait for a new frame. Only the fallback needs a
    // compositor delay. Never wait for the cursor animation to finish.
    for (let i = 0; pid && !(await driver.front()) && i < 24; i++) await pause(i < 4 ? 12 : 45)
    await checkFocus()
  }

  async function observe() {
    const started = performance.now()
    await checkFocus()
    if (!pid && process.platform === 'win32') throw new TaskError('focus')
    if (restrictedApp(await driver.frontName())) throw new TaskError('restrictedApp')
    const first = !streamAttempted
    if (first && host === runtime) {
      streamAttempted = true
      task.frames = await startTaskCapture(display, masks, signal).catch(() => undefined)
    }
    let image = await task.frames?.read(!first || process.platform === 'win32')
    const source = image ? 'stream' : 'fallback'
    if (!image) {
      if (host === runtime) {
        if (!reportedFallback) {
          console.info('[Maliang] Using single-frame capture:', task.frames ? 'no fresh stream frame' : 'stream unavailable')
          reportedFallback = true
        }
        hide()
        await pause(34)
        await checkFocus()
      }
      image = await host.captureImage(display, masks, 1600)
    }
    await checkFocus()
    log('capture', { frame: ++frameId, pid, source, durationMs: performance.now() - started })
    return image
  }

  async function approveTool(status: TaskStatus) {
    if (applyApprovalMode(config.approvalMode, 'allow') !== 'confirm') return
    await confirm({ ...status, phase: 'confirm' })
    await uncover()
  }

  // A changed address bar and two identical blank frames are not a result.
  // Poll locally, stopping early once a changed, nonempty body settles.
  async function navigationFrame(before: NativeImage) {
    const deadline = performance.now() + 10_000
    await uncover()
    const hands = await driver.inputCount()
    const window = await driver.frontBounds()
    const original = browserBody(before, window, bounds)
    let next = await observe()
    let previous = browserBody(next, window, bounds)
    for (let wait = 65; performance.now() < deadline; wait = Math.min(wait + 85, 500)) {
      await waitForChange(Math.min(wait, deadline - performance.now()))
      next = await observe()
      const body = browserBody(next, window, bounds)
      if (hasNewDetail(original, body) && pixelChanges(previous, body) < 90) break
      previous = body
    }
    if (await driver.inputCount() !== hands) verifyOnly = true
    return next
  }

  let lookup: { fieldY: number; rechecked: boolean } | undefined

  // Text can be acknowledged before the asynchronous list has rendered.
  // Wait locally for new detail outside the editor and a stable follow-up
  // frame. Even a timeout only authorizes a read, never another keystroke.
  async function waitForLookup(before: NativeImage, current: NativeImage, fieldY: number, hands: number) {
    const started = performance.now()
    const window = await driver.frontBounds()
    const sample = (image: NativeImage) => lookupBody(image, window, bounds, fieldY)
    const original = sample(before)
    let previous = sample(current)
    let settled = false
    for (let wait = 80; performance.now() - started < 3000; wait = Math.min(350, wait + 65)) {
      const ready = hasNewDetail(original, previous)
      if (ready) await pause(100)
      else await waitForChange(wait)
      if (await driver.inputCount() !== hands) throw new TaskError('interrupted')
      current = await observe()
      const next = sample(current)
      if (ready && pixelChanges(previous, next) < 90 && hasNewDetail(original, next)) {
        settled = true
        break
      }
      previous = next
    }
    log('wait', { reason: settled ? 'settled' : 'timeout', durationMs: performance.now() - started, verifyOnly: true })
    return current
  }

  // A previous page or a nonempty loading placeholder can also look stable.
  // If results arrived during inference, discard the stale negative verdict.
  async function updatedBody(before: NativeImage, fieldY?: number) {
    const window = await driver.frontBounds()
    const sample = (image: NativeImage) => fieldY === undefined
      ? browserBody(image, window, bounds) : lookupBody(image, window, bounds, fieldY)
    const original = sample(before)
    for (const wait of [0, 350, 650, 1000]) {
      if (wait) await pause(wait)
      const latest = await observe()
      const body = sample(latest)
      if (hasNewDetail(original, body)) return latest
    }
  }

  function position(step: Pick<Step, 'x' | 'y'>) {
    const x = pixel(step.x, bounds.width)
    const y = pixel(step.y, bounds.height)
    if (masks.some(mark => {
      const box = maskBounds(mark, bounds)
      return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
    })) throw new TaskError('masked')
    return { x: bounds.x + x, y: bounds.y + y }
  }

  async function focusedField() {
    const field = await driver.focusedField()
    if (!field) return
    const x = field.x - bounds.x
    const y = field.y - bounds.y
    if (x < 0 || x >= bounds.width || y < 0 || y >= bounds.height || masks.some(mark => {
      const box = maskBounds(mark, bounds)
      return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
    })) return
    return { x: Math.round(x * 1000 / bounds.width), y: Math.round(y * 1000 / bounds.height), role: field.role }
  }

  let feedback: string | undefined
  let misses = 0
  let noEffect = false
  let verifyOnly = false
  let observation = initial
  let installed: ReturnType<Driver['applications']> | undefined
  async function matchingApps(name: string) {
    installed ??= withDefaultBrowser(await driver.applications(), await host.defaultBrowser())
    return resolveApplication(name, installed)
  }

  // A frontmost process can still be sliding onto the display. Wait for
  // matching bounds before marking it or planning against its first frame.
  async function settledWindow() {
    const hands = await driver.inputCount()
    let previous = await driver.frontBounds()
    for (let i = 0; i < 12; i++) {
      await pause(40)
      await checkFocus()
      if (await driver.inputCount() !== hands) throw new TaskError('interrupted')
      const live = await driver.frontBounds()
      if (live && previous && live.x === previous.x && live.y === previous.y &&
          live.width === previous.width && live.height === previous.height) return live
      previous = live
    }
    return null
  }

  async function launch(decision: OpenApp, current: TaskStatus, apps: ReturnType<typeof resolveApplication>,
    intent: 'planner' | 'local' | 'only' = 'planner') {
    const started = performance.now()
    const launchOnly = intent === 'only'
    const source = intent === 'planner' ? 'planner' : 'local'
    log('launch', { action: 'open_app', matches: apps.length, launchOnly, source, reason: 'requested' })
    present({ ...current, phase: 'searchApps', app: decision.name, purpose: '' })
    if (apps.length > 4) throw new TaskError('ambiguousApp')
    if (!apps.length) {
      log('guard', { reason: 'notFound', misses: misses + 1 })
      if (++misses > 2) throw new TaskError('appNotFound')
      feedback = JSON.stringify({ unavailableApp: decision.name, hint: 'Try another exact installed name or use visible controls.' })
      return
    }
    let selected = apps[0]
    if (apps.length > 1) {
      const labels = apps.map(candidate => candidate.path)
      log('choice', { action: 'open_app', matches: apps.length, reason: 'requested' })
      const index = await options.chooseApp({ ...current, phase: 'choosing', purpose: t.chooseApp, choices: labels }, labels)
      log('choice', { action: 'open_app', choice: index + 1 })
      await uncover()
      selected = apps[index]
    }
    if (!selected) throw new TaskError('appNotFound')
    if (selected.names.some(restrictedApp)) throw new TaskError('restrictedApp')
    const query = searchName(selected, decision.name, goal)
    const alias = selected.aliases?.some(label => label.toLowerCase() === query.toLowerCase())
    const displayName = alias ? query + ' → ' + selected.names[0] : query
    async function opened() {
      await uncover()
      const frame = await settledWindow()
      await checkFocus()
      if (await driver.frontPath() !== selected.path) throw new TaskError('stale')
      const summary = t.opened.replace('{app}', () => displayName)
      return { kind: 'done' as const, summary, marks: [windowEvidence(frame, bounds, summary)], gaps: [] }
    }
    const activation = JSON.stringify({
      ...(alias && { requestedApp: decision.name, activeApp: selected.names[0], matchedBy: 'declared alias' }),
      progress: 'The app is in front. Continue the remaining steps of the original goal. Do not repeat the app switch.'
    })
    if (await driver.frontPath() === selected.path) {
      log('launch', { pid, reason: 'alreadyActive', launchOnly, source, misses })
      if (launchOnly) return opened()
      // An explicit launch can already be satisfied before the first plan.
      if (source === 'planner') {
        log('guard', { reason: 'repeatedApp', misses: misses + 1 })
        if (++misses > 1) throw new TaskError('duplicate')
      }
      feedback = activation
      return
    }
    await approveTool({ ...current, kind: 'open_app', purpose: '', target: selected.names[0], value: selected.path })
    const hands = await driver.inputCount()
    const appIcon = await host.appIcon(selected.path)
    const match = { ...current, app: query, target: selected.names[0], purpose: '', appIcon }
    present({ ...match, phase: 'searchApps' })
    await checkFocus()
    if (await driver.inputCount() !== hands) throw new TaskError('interrupted')
    present({ ...match, phase: 'opening' })
    log('dispatch', { action: 'open_app' })
    const result = await activateApplication(driver, selected.path, signal, host.open)
    if (typeof result !== 'number') throw new TaskError(result)
    task.watch?.close()
    task.watch = undefined
    pid = result
    log('launch', { reason: 'activated', source, pid, durationMs: performance.now() - started })
    history.push(decision)
    noEffect = false
    if (launchOnly) return opened()
    await settledWindow()
    feedback = activation
    misses = 0
    observation = { ...current, phase: 'checking' }
  }

  await uncover()
  const about = driver.openAbout && driver.aboutVisible && requestedAbout(goal)
  if (about) {
    const matches = await matchingApps(about)
    if (matches.length === 1 && supportsAbout(matches[0].path)) {
      if (!host.trusted()) throw new TaskError('access')
      await launch({ kind: 'open_app', name: about }, initial, matches, 'local')
      await uncover()
      const label = t.about.replace('{app}', () => about)
      if (!driver.aboutVisible?.(pid)) {
        const current: TaskStatus = { ...initial, step: history.length + 1, app: about, kind: 'click', target: label }
        await approveTool(current)
        present({ ...current, phase: 'executing' })
        await uncover()
        log('dispatch', { action: 'click', source: 'local' })
        const result = await showAbout(driver, pid, matches[0].path, signal)
        log('dispatched', { action: 'click', source: 'local', result: result === 'unverified' ? result : result === 'verified' })
        if (result !== 'verified') throw new TaskError(result)
      }
      const panel = await settledWindow()
      await checkFocus()
      if (!panel || !driver.aboutVisible?.(pid)) throw new TaskError('unverified')
      log('verify', { source: 'local', result: 'ok' })
      return { kind: 'done' as const, summary: label, marks: [windowEvidence(panel, bounds, label)], gaps: [] }
    }
  }
  const explicit = requestedLaunch(goal)
  if (explicit) {
    const matches = await matchingApps(explicit.name)
    if (matches.length) {
      const { finishOnActivation, ...action } = explicit
      const opened = await launch(action, initial, matches, finishOnActivation ? 'only' : 'local')
      if (opened) return opened
      await uncover()
    } else if (!pid) throw new TaskError('appNotFound')
  }
  let frame = await observe()
  let plannedWindow: ReturnType<Driver['frontBounds']> = null
  // A notification or video in a different window can trip the full-display
  // threshold. Ignore it only if the relevant area is inside the same bounds.
  async function contextChanged(latest: NativeImage, points: { x: number; y: number }[]) {
    const box = plannedWindow
    if (!box || !points.length) return true
    const live = await driver.frontBounds()
    await checkFocus()
    if (!live || box.x !== live.x || box.y !== live.y || box.width !== live.width || box.height !== live.height) return true
    const left = (box.x - bounds.x) / bounds.width
    const top = (box.y - bounds.y) / bounds.height
    const right = left + box.width / bounds.width
    const bottom = top + box.height / bounds.height
    if (points.some(({ x, y }) => x < left * 1000 || x >= right * 1000 || y < top * 1000 || y >= bottom * 1000)) return true
    const { width, height } = frame.getSize()
    if (latest.getSize().width !== width || latest.getSize().height !== height) return true
    const x = Math.max(0, Math.floor(left * width)), y = Math.max(0, Math.floor(top * height))
    const rect = { x, y, width: Math.min(width, Math.ceil(right * width)) - x, height: Math.min(height, Math.ceil(bottom * height)) - y }
    if (rect.width <= 0 || rect.height <= 0) return true
    return changes(frame.crop(rect), latest.crop(rect), 384, 240) > 450
  }
  let formatRetry = false
  let plannedAt = 0
  let ahead: { hands: number; app: string; browser: boolean } | undefined
  async function beginPlan(app: string, browser: boolean) {
    const focus = pid ? await focusedField() : undefined
    const keypad = app === '计算器' && config.approvalMode !== 'always' && !misses && !masks.length &&
      (history.length === 0 || (history.length === 1 && history[0].kind === 'open_app')) &&
      /计算器|\bcalculator\b/i.test(goal) && await driver.frontPath() === calculatorPath &&
      driver.calculatorMatches?.(pid, '')
    plannedWindow = pid ? await driver.frontBounds() : null
    await checkFocus()
    const imageUrl = encodeFrame(frame, 80)
    plannedAt = history.length
    const id = ++planId, step = plannedAt + 1, started = performance.now()
    log('plan', { plan: id, frame: frameId, pid, browser, verifyOnly, focused: !!focus, role: focus?.role, misses })
    return startQueue(signal, async (local, emit) => {
      try {
        const result = await plan(config, goal, imageUrl, marks, history, local, trackedTransport('planner', id),
          { app, feedback, browser, focusedField: focus, imageSize: frame.getSize(), ...(keypad && { keypad: true }), ...(newTextFile && { newTextFile }),
            ...(lookup && { lookup: true }) },
          verifyOnly, emit)
        log('response', { step, plan: id, result: 'ok', durationMs: performance.now() - started })
        return result
      } catch (error) {
        log('response', { step, plan: id, result: local.aborted ? 'discarded' : 'failed', durationMs: performance.now() - started,
          code: error instanceof AppError ? error.key : 'unknown', status: error instanceof AppError ? error.status : undefined })
        throw error
      }
    })
  }
  while (true) {
    await checkFocus()
    if (task.queue?.failed && history.length > plannedAt) {
      log('guard', { reason: 'streamFailed', plan: planId })
      verifyOnly = true
      continuation = undefined
      feedback = 'The action stream failed after input. Verify the result only. Do not repeat any input.'
    }
    const previous = continuation
    const editor = clickedEditor
    clickedEditor = undefined
    continuation = undefined // Every exit other than a verified step drops the tail.
    const predicted = ahead
    ahead = undefined
    if (!previous && !predicted) {
      task.queue?.close()
      task.queue = undefined
    }
    const app = pid ? await driver.frontName() : ''
    const browser = !!pid && await driver.isBrowser()
    const handsBeforePlan = await driver.inputCount()
    if ((previous && previous.hands !== handsBeforePlan) || (predicted && predicted.hands !== handsBeforePlan)) {
      throw new TaskError('interrupted')
    }
    if (predicted && (app !== predicted.app || predicted.browser !== browser)) throw new TaskError('stale')
    let decision: Decision
    try {
      if (!previous) present({ ...observation, app, phase: observation.phase === 'observing' ? 'planning' : observation.phase })
      task.queue ??= await beginPlan(app, browser)
      const item = await task.queue.next()
      if (!item) continue
      if (lookup && item.kind === 'done') {
        // A box around the query itself cannot substantiate a match.
        const [row] = item.marks
        const margin = 12 * 1000 / bounds.height
        if (item.marks.length !== 1 || row.type !== 'rect' ||
            (row.y1 <= lookup.fieldY + margin && row.y2 >= lookup.fieldY - margin)) throw new InvalidCompletion()
      }
      decision = item
      log('decision', { plan: planId, action: item.kind, batch: task.queue.batch, queued: !!previous, speculative: !!predicted,
        ...('x' in item && { x: item.x, y: item.y, risk: item.risk }),
        ...(item.kind === 'shortcut' && { shortcut: item.value }) })
    } catch (error) {
      signal.throwIfAborted()
      if (previous) {
        log('guard', { reason: 'streamFailed', plan: planId })
        // Never start a broken response again after dispatching a prefix.
        verifyOnly = true
        feedback = 'The plan was interrupted. Verify the current screen only. Do not repeat any input.'
        frame = await observe()
        continue
      }
      if (!(error instanceof AppError) || !['invalidResult', 'invalidReply'].includes(error.key)) throw error
      if (error instanceof InvalidCompletion) verifyOnly = true
      const issue = error instanceof InvalidDecision ? error.issue : error.key === 'invalidReply' ? 'reply' : 'batch'
      log('retry', { reason: 'format', issue, code: error.key, verifyOnly, repeated: formatRetry })
      if (formatRetry) {
        if (verifyOnly) throw new TaskError('unverified')
        if (error instanceof UnsupportedKey) throw new TaskError(error.selectAll ? 'selectAllUnsupported' : 'unsupportedKey')
        throw error
      }
      await checkFocus()
      if (await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
      await uncover()
      frame = await observe()
      formatRetry = true
      feedback = lookup ? 'Check the result row outside the input. Return only done with one valid rectangle or blocked with marks: [].'
        : verifyOnly ? 'Verify the result again. Enclose the visible result with a rect or circle, all four numeric coordinates and a short descriptive label.'
        : error instanceof UnsupportedKey ? 'Unsupported key. Nothing was sent. Use only a listed key or a visible control. Do not replace existing text.'
        : `Invalid ${issue}. No action was sent for this step. Return a single action or outcome with exactly the required fields and normalized numeric coordinates. Do not repeat prior input.`
      continue
    }
    await checkFocus()
    // A cursor movement during inference cancels further input. It need not
    // invalidate a completed task if the same app still shows the same result.
    const interrupted = await driver.inputCount() !== handsBeforePlan
    if (interrupted && decision.kind !== 'done') throw new TaskError('interrupted')
    await uncover(true)
    if ('summary' in decision) {
      const last = history.at(-1)
      if (decision.kind === 'blocked' && lookup && !lookup.rechecked) {
        lookup.rechecked = true
        const updated = await updatedBody(frame, lookup.fieldY)
        if (await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
        if (updated) {
          log('retry', { reason: 'lateResults', verifyOnly })
          frame = updated
          feedback = 'The results changed during verification. Check this latest frame only.'
          continue
        }
      }
      if (decision.kind === 'blocked' && browser && !verifyOnly &&
          (last?.kind === 'web_search' || last?.kind === 'click' || (last?.kind === 'key' && last.value === 'enter'))) {
        const updated = await updatedBody(frame)
        if (await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
        if (updated) {
          frame = updated
          verifyOnly = true
          noEffect = false
          feedback = 'The browser content changed. Check this new screenshot for the requested result. Do not resubmit.'
          continue
        }
      }
      if (decision.kind === 'done') {
        const latest = await observe()
        const changed = changes(frame, latest, 384, 240) > 450 && await contextChanged(latest,
          decision.marks.flatMap(m => [{ x: m.x1, y: m.y1 }, { x: m.x2, y: m.y2 }]))
        log('verify', { changed, verifyOnly, reason: noEffect ? 'noEffect' : changed ? 'movingFrame' : undefined, misses })
        if (changed || noEffect) {
          if (interrupted) throw new TaskError('interrupted')
          if (++misses > 2) throw new TaskError(noEffect ? 'duplicate' : 'unstableResult')
          verifyOnly = true
          frame = latest
          if (changed) noEffect = false
          feedback = noEffect ? 'No effect was observed. Do not claim success or repeat the action.'
            : 'The screen changed during planning. Verify the result on this frame.'
          continue
        }
        const evidence = screenEvidence(latest, decision.marks, masks, bounds.height)
        if (!evidence.marks.length) {
          if (interrupted || formatRetry) throw new TaskError('masked')
          verifyOnly = formatRetry = true
          feedback = 'The proposed result overlaps a privacy mask. Mark only visible evidence outside masked regions.'
          frame = latest
          continue
        }
        return { ...decision, ...evidence }
      }
      return decision
    }
    formatRetry = false
    // An unacknowledged native press can have taken effect. Only a final observation
    // is permitted now, even in full access mode.
    if (verifyOnly) throw new TaskError('unverified')
    const expression = decision.kind === 'click' && decision.keypadIndex !== undefined
    const budget = expression ? expressionLimit + 2 : limit // optional launch and final equals
    if (history.length >= budget) throw new TaskError('limit')
    const current = { ...initial, app, step: history.length + 1, limit: budget }
    const last = history.at(-1)
    const active = task.queue
    async function replan(rejected?: Step, latest?: NativeImage, reason: 'targetChanged' | 'obscured' = 'targetChanged') {
      log('retry', { reason: latest ? 'layoutChanged' : reason, action: rejected?.kind, misses: misses + 1 })
      active.close()
      if (++misses > 2) throw new TaskError(reason, rejected && { number: current.step, kind: rejected.kind })
      feedback = 'No input was sent for this step. The previous target or layout could not be verified. Inspect the latest frame and return a single action. Never repeat a completed input.'
      frame = latest ?? await observe()
      observation = current
    }
    if (decision.kind === 'open_app') {
      await launch(decision, current, await matchingApps(decision.name))
      await uncover()
      frame = await observe()
      continue
    }

    if (!pid) {
      if (++misses > 1) throw new TaskError('focus')
      feedback = 'Cannot send input without a foreground application. Select the appropriate app with open_app.'
      frame = await observe()
      continue
    }
    if (decision.kind === 'web_search') {
      const address = searchURL(decision.engine, decision.query, goal)
      const repeated = history.some(h => h.kind === 'web_search' && h.query === decision.query && h.engine === decision.engine)
      if (!address || address.length > 512 || !browser || repeated) {
        log('guard', { action: decision.kind, reason: !browser ? 'nonBrowser' : repeated ? 'repeatedSearch' : 'invalidSearch', misses: misses + 1 })
        if (++misses > 2) throw new TaskError('duplicate')
        feedback = !browser ? 'Activate the requested browser with open_app first.'
          : repeated ? 'This search has already been opened. Inspect the existing result instead of opening another tab.'
          : 'Search requires an explicitly named engine and a literal query from the goal.'
        frame = await observe()
        continue
      }
      await approveTool({ ...current, kind: 'web_search', target: new URL(address).hostname, value: decision.query, purpose: '' })
      log('dispatch', { action: decision.kind })
      const opened = await driver.openSearch(pid, address)
      log('dispatched', { action: decision.kind, result: opened })
      if (!opened) throw new TaskError('failed')
      history.push(decision)
      misses = 0
      present({ ...current, phase: 'webSearch', target: new URL(address).hostname, value: decision.query, purpose: '' })
      const next = await navigationFrame(frame)
      noEffect = changes(frame, next, 384, 240) < 12
      log('effect', { step: current.step, action: decision.kind, changed: !noEffect })
      frame = next
      feedback = noEffect ? 'No visible result yet. Inspect this frame. Do not send the same search twice.' : undefined
      observation = { ...current, phase: 'checking', purpose: decision.query }
      continue
    }
    if (!host.trusted()) throw new TaskError('access')
    task.watch ??= driver.watchChanges?.()
    notification = task.watch?.version() ?? 0
    if (decision.kind === 'shortcut') {
      const prior = active.batch ? await focusedField() : undefined
      const repeated = last?.kind === 'shortcut' && last.value === decision.value
      if (browser && !repeated) await approveTool({ ...current, kind: 'shortcut', value: decision.value, purpose: decision.purpose })
      active.check()
      if (config.approvalMode !== 'always' && await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
      if (browser && !repeated) log('dispatch', { action: decision.kind, shortcut: decision.value })
      const sent = browser && !repeated && await driver.shortcut(pid, decision.value)
      if (browser && !repeated) log('dispatched', { action: decision.kind, result: sent })
      if (!sent) {
        log('guard', { action: decision.kind, reason: !browser ? 'nonBrowser' : repeated ? 'repeatedShortcut' : 'shortcutRejected', misses: misses + 1 })
        if (++misses > 2) throw new TaskError('duplicate')
        feedback = 'Browser shortcut unavailable or already attempted. Use a visible control instead.'
        frame = await observe()
        continue
      }
      history.push(decision)
      misses = 0
      const hands = await driver.inputCount()
      await waitForChange(36)
      const next = await observe()
      const field = await focusedField()
      const effect = changes(frame, next, 384, 240) >= 12 || !!field
      const moved = field && (!prior || prior.x !== field.x || prior.y !== field.y)
      if (active.batch && active.more && moved && config.approvalMode !== 'always') {
        const point = position(field)
        const target = await driver.inspect(point.x, point.y, true)
        // A swallowed shortcut must never turn into typing in a web form.
        const purpose = decision.value.endsWith('+l') ? /address|location bar|地址栏|网址/i : /find in page|find on page|页内查找|在页面中查找/i
        if (target?.focused && target.identity && target.pid === pid && !target.secure &&
            target.toolbar && isEditor(target.role) && purpose.test(target.name)) {
          continuation = { target, hands, at: performance.now() }
        }
      }
      noEffect = !effect
      log('effect', { step: current.step, action: decision.kind, changed: effect, focused: !!field })
      feedback = effect ? undefined : 'Shortcut had no visible effect. Check the screen and try a different approach.'
      frame = next
      observation = { ...current, phase: 'checking', kind: 'key', value: decision.value, purpose: decision.purpose }
      continue
    }
    let candidates: Step[] = []
    let keypadKey: string | undefined
    if (decision.kind === 'choose') candidates = decision.options
    else if (decision.kind === 'click') {
      if (app === '计算器' && await driver.frontPath() === calculatorPath) {
        keypadKey = calculatorKey(decision.target)
      }
      if (expression && (!keypadKey || (decision.keypadIndex !== 0 && !previous))) throw new TaskError('targetChanged')
      const target = keypadKey ?? decision.target
      let hits = await driver.find(target)
      // A newly opened window can exceed the first AX traversal budget.
      // Retry only an incomplete read, never a press or an ambiguous result.
      if (keypadKey && hits === null) {
        await pause(25)
        await checkFocus()
        if (await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
        hits = await driver.find(target)
      }
      candidates = matchingControls({ ...decision, target }, bounds, hits)
    }
    await checkFocus()
    // A keypad press is identified by one live button, never by the
    // estimated position of an adjacent key or a partial AX traversal.
    if (keypadKey && candidates.length !== 1) {
      log('guard', { reason: candidates.length ? 'ambiguousTarget' : 'missingTarget', matches: candidates.length })
      await replan()
      continue
    }
    let step: Step
    if (previous) {
      // Predicted coordinates never authorize the next click. Rebind to a
      // unique live name or to the same editor that just acquired focus.
      if (decision.kind === 'click' && candidates.length === 1 && last?.kind === 'click' &&
          (expression || last.target !== decision.target) && !isEditor(previous.target.role)) {
        step = candidates[0]
      } else if (decision.kind === 'type' && previous.target.identity && isEditor(previous.target.role)) {
        let field = await focusedField()
        // Some apps publish focus a frame or two after the click animation.
        // A different editor must still fail the identity checks below.
        for (const wait of [30, 65, 110]) {
          if (field) break
          await pause(wait)
          await checkFocus()
          if (await driver.inputCount() !== handsBeforePlan) throw new TaskError('interrupted')
          field = await focusedField()
        }
        if (!field || field.role !== previous.target.role) {
          log('guard', { reason: field ? 'differentField' : 'missingFocus', role: field?.role })
          await replan(); continue
        }
        step = { ...decision, x: field.x, y: field.y }
      } else {
        log('guard', { reason: candidates.length > 1 ? 'ambiguousTarget' : 'missingTarget', matches: candidates.length })
        await replan(); continue
      }
    } else if (candidates.length > 1) {
      const originals = []
      for (const option of candidates) {
        const point = position(option)
        const target = await driver.inspect(point.x, point.y)
        if (target) {
          const verdict = assess(goal, option, target)
          if (verdict !== 'allow' && verdict !== 'confirm') throw blocked(verdict, option)
        }
        originals.push(target)
      }
      const question = decision.kind === 'choose' ? decision.question : candidates.length === 2 ? t.chooseTwo : t.chooseMany
      const choices = candidates.map(item => item.target)
      log('choice', { matches: candidates.length, reason: 'requested' })
      const index = await choose({ ...current, phase: 'choosing', purpose: question, choices }, candidates, async answer => {
        const started = performance.now()
        const choice = await interpretChoice(config, encodeFrame(frame, 80), candidates, answer, signal, trackedTransport('choice'))
        log('response', { source: 'choice', durationMs: performance.now() - started, reason: choice < 0 ? 'invalidChoice' : undefined })
        return choice
      })
      log('choice', { choice: index + 1 })
      await uncover()
      step = candidates[index]
      const original = originals[index]
      const point = position(step)
      const live = await driver.inspect(point.x, point.y)
      if (original && (!live || original.window !== live.window || original.role !== live.role ||
          original.pid !== live.pid || original.name !== live.name)) throw new TaskError('targetChanged', { number: current.step, kind: step.kind })
    } else {
      if (decision.kind === 'choose') throw new TaskError('failed')
      // Outside the verified keypad, a distant namesake is insufficient.
      const exact = candidates[0]
      step = exact && (keypadKey || Math.hypot(exact.x - decision.x, exact.y - decision.y) < 45) ? exact : decision
    }

    // Navigation can move the focused field. A new coordinate alone cannot
    // justify resubmitting Enter while the browser is loading the result.
    const browserEnter = browser && step.kind === 'key' && step.value === 'enter'
    // Consecutive equal digits are deliberate only within the same validated
    // expression, after a verified change and a fresh unique button lookup.
    const nextDigit = expression && previous && last?.kind === 'click' && last.keypadIndex !== undefined &&
      step.keypadIndex === last.keypadIndex + 1 && /^[0-9]$/.test(step.target) && last.target === step.target
    if (!nextDigit && last && 'x' in last && step.kind !== 'scroll' && last.kind === step.kind &&
        last.value === step.value && (browserEnter || Math.hypot(step.x - last.x, step.y - last.y) < 10)) {
      log('guard', { reason: 'repeatedInput', action: step.kind, x: step.x, y: step.y, misses: misses + 1 })
      if (++misses > 1) throw new TaskError('duplicate')
      feedback = 'Repeated action was not dispatched. Verify the screen or try a different control.'
      frame = await observe()
      continue
    }
    const point = position(step)
    const keyboardTarget = step.kind === 'type' || step.kind === 'key'
    const target = await driver.inspect(point.x, point.y, keyboardTarget)
    if (target?.identity && !targetIds.has(target.identity)) targetIds.set(target.identity, targetIds.size + 1)
    log('target', { action: step.kind, x: step.x, y: step.y, matches: candidates.length, role: target?.role,
      targetId: target?.identity ? targetIds.get(target.identity) : undefined,
      pid: target?.pid, focused: target?.focused, secure: target?.secure, readOnly: target?.readOnly,
      hasLabel: !!target && hasLabel(target.name), sameWindow: previous && previous.target.window === target?.window,
      sameTarget: previous && !!target?.identity && previous.target.identity === target.identity })
    if (previous && (!target || target.pid !== pid || target.window !== previous.target.window ||
        (keyboardTarget ? !target.focused || target.identity !== previous.target.identity || target.role !== previous.target.role
          : !hasLabel(target.name) || target.name !== step.target))) {
      await replan()
      continue
    }
    if (!target || target.pid !== pid) {
      log('guard', { reason: 'missingTarget', misses: misses + 1 })
      // No input happened. Ground a new plan in the actual owner and a fresh
      // frame, without authorizing an unverified click or reusing coordinates.
      if (++misses > 2) throw new TaskError('foreignTarget')
      const owner = await driver.windowAt(point.x, point.y)
      feedback = JSON.stringify({ rejected: step, owner: owner?.app, reason: owner && owner.pid !== pid
        ? 'Target belongs to another application. Use open_app to activate it if relevant.'
        : 'Could not verify the target. Try a different visible control or open_app.' })
      observation = current
      frame = await observe()
      continue
    }
    if (keyboardTarget && !target.secure && !target.focused) {
      log('guard', { reason: 'missingFocus', misses: misses + 1 })
      if (++misses > 2) throw blocked('fieldNotFocused', step)
      feedback = 'No key was sent. The proposed point is not focused. Focus the field first or use its observed focus coordinates.'
      frame = await observe()
      continue
    }
    const initialVerdict = assess(goal, step, target)
    if (keypadKey && !target.secure && (target.role !== 'AXButton' || target.name !== keypadKey)) {
      await replan()
      continue
    }
    if (active.batch && (initialVerdict === 'confirm' || (initialVerdict === 'allow' && step.kind === 'click' && !isEditor(target.role) &&
        (!hasLabel(target.name) || target.name !== step.target)))) {
      log('guard', { reason: 'unsafeBatch', result: initialVerdict })
      await replan()
      continue
    }
    if (initialVerdict === 'newTabRequired' && !history.some(h => h.kind === 'key' && h.value === 'ctrl+t') && ++misses <= 1) {
      feedback = 'No input was sent. A new file needs a new Notepad tab. Use kind "key", value "ctrl+t" at focusedField first.'
      frame = await observe()
      continue
    }
    if (initialVerdict !== 'allow' && initialVerdict !== 'confirm') throw blocked(initialVerdict, step)
    const status: TaskStatus = {
      ...current, phase: 'preview', kind: step.kind, value: step.value,
      target: target.role !== 'AXStaticText' && hasLabel(target.name) ? target.name : step.target, purpose: step.purpose
    }
    let icon: Assessment | undefined
    if (step.kind === 'click' && !hasLabel(target.name) && !isEditor(target.role)) {
      const started = performance.now()
      present({ ...status, phase: 'identifying' }, step)
      const crop = patch(frame, step, 192, 144)
      const detail = { x: crop.x, y: crop.y, url: crop.image.resize({ width: 576 }).toDataURL() }
      try {
        icon = await identify(config, goal, encodeFrame(frame, 80), detail, step, signal, trackedTransport('icon'))
      } catch {
        signal.throwIfAborted()
      }
      await checkFocus()
      log('response', { source: 'icon', durationMs: performance.now() - started, result: icon ? 'ok' : 'failed', risk: icon?.risk })
      status.iconReview = !icon || icon.confidence < iconThreshold || icon.risk === 'uncertain' ? 'uncertain' : 'identified'
      if (icon) status.iconName = icon.name
    }

    const assessment = icon ? assess(goal, step, target, icon) : initialVerdict
    const verdict = applyApprovalMode(config.approvalMode, assessment)
    log('policy', { action: step.kind, result: verdict, risk: step.risk })
    if (verdict !== 'allow' && verdict !== 'confirm') throw blocked(verdict, step)
    if (verdict === 'confirm') {
      await confirm({ ...status, phase: 'confirm' }, step)
    } else {
      present(status, step)
    }
    await uncover(true)
    // A queued target already passed live AX/UIA rebinding. The driver
    // rechecks that element again at dispatch. Reuse its recent frame, and
    // don't mistake a focus ring repaint for a different editor.
    // Single-action plans can straddle the same focus animation as a batch.
    // Only the immediately preceding click on this exact editor qualifies.
    const sameField = step.kind === 'type' && (!!previous || (editor?.hands === handsBeforePlan &&
      !!target.identity && editor.target.identity === target.identity && editor.target.pid === target.pid &&
      editor.target.window === target.window && editor.target.role === target.role && target.focused))
    const reuse = previous && verdict === 'allow' && performance.now() - previous.at < 120
    const handsBeforeCheck = verdict === 'confirm' || candidates.length > 1 ? await driver.inputCount() : handsBeforePlan
    const layoutChanged = async (image: NativeImage) => {
      const delta = difference(frame, image, step)
      return (!sameField && delta.near > 30) || (delta.page > 450 && await contextChanged(image, [step]))
    }
    let before = reuse ? frame : await observe()
    let changedBeforeInput = !reuse && await layoutChanged(before)
    if (changedBeforeInput) {
      // A focus animation may be present in the first frame after hiding the
      // approval panel. Always compare the second frame to the original plan.
      await pause(45)
      before = await observe()
      changedBeforeInput = await layoutChanged(before)
    }

    await checkFocus()
    if (await driver.inputCount() !== handsBeforeCheck) throw new TaskError('interrupted')
    if (changedBeforeInput) {
      // Nothing was dispatched. Discard the plan along with any approval.
      await replan(step, before)
      continue
    }
    // Native perform consumes and rechecks the inspected target exactly once.
    active.check()
    if (step.keypadIndex !== undefined && !driver.calculatorMatches?.(pid, step.purpose.slice(0, step.keypadIndex))) {
      throw new TaskError('targetChanged')
    }
    notification = task.watch?.version() ?? 0
    const focusEditor = active.batch && active.more && step.kind === 'click' && isEditor(target.role)
    const action = { number: current.step, kind: step.kind }
    const dispatchStart = performance.now()
    log('dispatch', { action: step.kind, x: step.x, y: step.y })
    let dispatched: ReturnType<Driver['perform']>
    try {
      dispatched = await driver.perform(step.kind, point.x, point.y, step.value, focusEditor)
    } catch {
      log('dispatched', { action: step.kind, reason: 'driverError', result: 'failed' })
      signal.throwIfAborted()
      throw new TaskError('failed', action)
    }
    log('dispatched', { action: step.kind, result: dispatched, durationMs: performance.now() - dispatchStart,
      obstruction: dispatched === 'obscured' ? driver.clickBlockReason?.() : undefined })
    if (dispatched === 'changed' || dispatched === 'obscured') {
      if (dispatched === 'obscured') {
        // The window server refused the hit before posting any events.
        // Remove our preview for the retry, never click through another app.
        hidePreview = true
        await uncover()
        await pause(45)
        if (await driver.inputCount() !== handsBeforeCheck) throw new TaskError('interrupted')
      }
      await replan(step, undefined, dispatched === 'obscured' ? 'obscured' : 'targetChanged')
      continue
    }
    if (typeof dispatched === 'string' && dispatched !== 'unverified') throw new TaskError(dispatched, action)
    if (step.kind === 'key' && step.value === 'ctrl+t' && dispatched !== true) throw blocked('newTabRequired', step)
    if (!dispatched) throw new TaskError('failed', action)
    hidePreview = false
    // The native driver distinguishes a posted HID click from AXPress.
    // Count exactly our own mouse-down even if macOS delivers it later.
    const handsAfter = driver.postedClick && step.kind === 'click'
      ? (handsBeforeCheck + Number(driver.postedClick())) | 0 : await driver.inputCount()
    verifyOnly = dispatched === 'unverified'
    history.push(step)
    feedback = undefined
    misses = 0
    observation = { ...status, phase: 'checking' }

    if (browserEnter && !verifyOnly) {
      frame = await navigationFrame(before)
      const progress = difference(before, frame, step)
      log('effect', { step: current.step, action: step.kind, ...progress, changed: progress.near >= 8 || progress.page >= 12 })
      if (progress.near < 8 && progress.page < 12) throw new TaskError('unverified')
      noEffect = false
      feedback = 'Enter was sent. Check the result. Do not submit again.'
      continue
    }

    if (step.kind === 'click') {
      present({ ...status, phase: 'executing' }, step)
      await uncover(true)
    }

    // A matching display prefix is stronger evidence than a button repaint.
    // Only the result after '=' needs a fresh screenshot for the next plan.
    if (step.keypadIndex !== undefined && !verifyOnly && active.more && step.keypadIndex < step.purpose.length) {
      const expected = step.purpose.slice(0, step.keypadIndex + 1)
      let matched = false
      for (const ms of [0, 20, 50, 100, 200]) {
        if (ms) await pause(ms)
        await checkFocus()
        if (await driver.inputCount() !== handsAfter) throw new TaskError('interrupted')
        if (driver.calculatorMatches?.(pid, expected)) { matched = true; break }
      }
      log('effect', { step: current.step, action: step.kind, source: 'local', changed: matched,
        durationMs: performance.now() - dispatchStart })
      if (!matched) throw new TaskError('unverified', action)
      noEffect = false
      continuation = { target, hands: handsAfter, at: performance.now() }
      continue
    }

    // Reuse the first changed frame for planning. A slow app gets more time,
    // never another input. No JPEG encoding or uploads for local comparisons.
    let changed = false
    let progress
    for (const wait of [task.frames ? 0 : 16, 32, 65, 140, 300, 600, 950]) {
      if (wait) await waitForChange(wait)
      frame = await observe()
      progress = difference(before, frame, step)
      if (progress.near >= 8 || progress.page >= 12) {
        changed = true
        // Let scrolling or a screen transition settle before the next upload.
        if (step.kind === 'scroll' || (progress.page > 450 && !(active.batch && active.more))) {
          for (let i = 0; i < 3; i++) {
            // Start the next horizon while checking stability after the last
            // verified click. A moving page invalidates all speculative work.
            if (!i && active.batch && !active.more && !verifyOnly && verdict === 'allow' &&
                candidates.length <= 1 && step.kind === 'click' && !isEditor(target.role) &&
                await driver.inputCount() === handsAfter) {
              active.close()
              task.queue = await beginPlan(app, browser)
              ahead = { hands: handsAfter, app, browser }
            }
            await waitForChange(35)
            const next = await observe()
            const motion = changes(frame, next, 192, 120)
            if (ahead && changes(frame, next, 384, 240) > 0) {
              log('guard', { plan: planId, reason: 'movingFrame', result: 'discarded' })
              task.queue?.close()
              ahead = undefined
            }
            frame = next
            if (motion < 95) break
          }
        }
        break
      }
      if (step.kind === 'click' && !target.focused) {
        const now = await driver.inspect(point.x, point.y)
        if (now?.focused && now.window === target.window) {
          // The focus event may have arrived before the first painted frame.
          if (isEditor(now.role)) frame = await observe()
          changed = true
          break
        }
      }
    }
    noEffect = !changed
    log('effect', { step: current.step, action: step.kind, changed, ...progress, verifyOnly, durationMs: performance.now() - dispatchStart })
    if (changed && !browser && step.kind === 'type' && lookupOnly(goal, step.value)) {
      verifyOnly = true
      lookup = { fieldY: step.y, rechecked: false }
      frame = await waitForLookup(before, frame, step.y, handsAfter)
      continue
    }
    if (changed && !verifyOnly && step.kind === 'click' && isEditor(target.role) && target.identity) {
      clickedEditor = { target, hands: handsAfter }
    }
    if (changed && !verifyOnly && active.batch && active.more && step.kind === 'click' &&
        verdict === 'allow' && candidates.length <= 1) {
      continuation = { target, hands: handsAfter, at: performance.now() }
    }
    if (verifyOnly) {
      if (!changed) throw new TaskError('unverified')
      feedback = 'The app did not acknowledge the last input. Inspect this frame and return done only with visible evidence. Otherwise return blocked. No more input is allowed.'
      continue
    }
    if (!changed) {
      // A missed visual change is not proof that a click or submit failed.
      // Return the latest frame to the planner without replaying the input.
      if (assessment === 'confirm' || step.kind === 'type' || step.kind === 'key') throw new TaskError('unverified')
      feedback = 'No visible effect after the last action. Inspect the new frame and try a different control. Do not repeat it.'
    }
  }
}
