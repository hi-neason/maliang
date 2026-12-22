import { app as desktop, shell, systemPreferences, type Display, type NativeImage } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'
import { isMask, type Mark, type Preferences, type TaskStatus } from '../../shared'
import { messages } from '../../i18n'
import { maskBounds } from '../../masking'
import { captureImage, encodeFrame } from '../capture'
import type { Transport } from '../vision'
import { getDriver, type Driver } from './driver'
import { searchURL } from './web'
import { matchingControls } from './choices'
import { activateApplication, resolveApplication, searchName } from './launch'
import { identify, interpretChoice, plan, type ActionStep, type Step } from './planner'
import { applyApprovalMode, assess, hasLabel, iconThreshold, isEditor, restrictedApp, type Assessment } from './policy'

export class TaskError extends Error {
  constructor(readonly code: 'focus' | 'unavailable' | 'stale' | 'denied' | 'failed' | 'limit' |
    'timeout' | 'duplicate' | 'unverified' | 'masked' | 'noStop' | 'ambiguousApp' | 'appNotFound' | 'launchFailed' | 'access' | 'foreignTarget') {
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
  hide: () => void
  present: (status: TaskStatus, point?: Step) => void
  confirm: (status: TaskStatus, point?: Step) => Promise<void>
  chooseApp: (status: TaskStatus, labels: string[]) => Promise<number>
  choose: (status: TaskStatus, options: Step[], interpret: (answer: string) => Promise<number>) => Promise<number>
}

const limit = 12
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
  const left = a.resize({ width, height }).toBitmap()
  const right = b.resize({ width, height }).toBitmap()
  let count = 0
  for (let i = 0; i < left.length; i += 4) {
    if (Math.abs(left[i] - right[i]) + Math.abs(left[i+1] - right[i+1]) + Math.abs(left[i+2] - right[i+2]) > 72) count++
  }
  return count
}

function difference(a: NativeImage, b: NativeImage, step: Step) {
  return {
    near: changes(patch(a, step, 96, 80).image, patch(b, step, 96, 80).image, 72, 60),
    page: changes(a, b, 384, 240)
  }
}

const runtime = {
  getDriver, captureImage, trusted: () => systemPreferences.isTrustedAccessibilityClient(false),
  appIcon: (path: string) => desktop.getFileIcon(path).then(icon => icon.toDataURL()).catch(() => undefined),
  open: (path: string) => shell.openPath(path)
}

export async function runComputerTask(options: TaskOptions, host = runtime) {
  const { config, goal, display, marks, signal, transport, hide, present, confirm, choose } = options
  const t = messages[config.language].computer
  const masks = marks.filter(isMask)
  const history: ActionStep[] = []
  const bounds = display.bounds
  const pause = (ms: number) => delay(ms, undefined, { signal })
  const initial: TaskStatus = { phase: 'observing', step: 1, limit, purpose: goal, target: '', app: '', value: '' }
  present(initial)
  const driver = await host.getDriver().catch(() => { throw new TaskError('unavailable') })
  signal.throwIfAborted()
  let pid = driver.front() || driver.previous()
  if (!pid) {
    // The adapter may have loaded only after Maliang received keyboard focus.
    hide()
    await pause(75)
    pid = driver.front() || driver.previous()
  }

  function checkFocus() {
    signal.throwIfAborted()
    if (driver.front() !== pid) throw new TaskError('stale')
  }

  async function uncover() {
    signal.throwIfAborted()
    hide()
    if (pid && !driver.front() && driver.previous() === pid) driver.restore(pid)
    // Let the compositor remove our windows. Wait longer only for activation.
    await pause(55)
    for (let i = 0; pid && !driver.front() && i < 20; i++) await pause(45)
    checkFocus()
  }

  async function observe() {
    checkFocus()
    if (restrictedApp(driver.frontName())) throw new TaskError('denied')
    const image = await host.captureImage(display, masks, 1600)
    checkFocus()
    return image
  }

  async function approveTool(status: TaskStatus) {
    if (applyApprovalMode(config.approvalMode, 'allow') !== 'confirm') return
    await confirm({ ...status, phase: 'confirm' })
    await uncover()
  }

  function position(step: Step) {
    const x = pixel(step.x, bounds.width)
    const y = pixel(step.y, bounds.height)
    if (masks.some(mark => {
      const box = maskBounds(mark, bounds)
      return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
    })) throw new TaskError('masked')
    return { x: bounds.x + x, y: bounds.y + y }
  }

  function focusedField() {
    const field = driver.focusedField()
    if (!field) return
    const x = field.x - bounds.x
    const y = field.y - bounds.y
    if (x < 0 || x >= bounds.width || y < 0 || y >= bounds.height || masks.some(mark => {
      const box = maskBounds(mark, bounds)
      return x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height
    })) return
    return { x: Math.round(x * 1000 / bounds.width), y: Math.round(y * 1000 / bounds.height), role: field.role }
  }

  await uncover()
  let frame = await observe()
  let feedback = pid ? undefined : 'No external app has focus yet. Activate the relevant application with open_app before input.'
  let misses = 0
  let noEffect = false
  let verifyOnly = false
  let observation = initial
  let installed: ReturnType<Driver['applications']> | undefined
  while (true) {
    checkFocus()
    const app = pid ? driver.frontName() : ''
    const browser = !!pid && driver.isBrowser()
    const focus = pid ? focusedField() : undefined
    present({ ...observation, app, phase: observation.phase === 'observing' ? 'planning' : observation.phase })
    const handsBeforePlan = driver.inputCount()
    const imageUrl = encodeFrame(frame, 80)
    const decision = await plan(config, goal, imageUrl, marks, history, signal, transport, { app, feedback, browser, focusedField: focus })
    checkFocus()
    if (driver.inputCount() !== handsBeforePlan) throw new TaskError('stale')
    await uncover()
    if ('summary' in decision) {
      if (decision.kind === 'done') {
        const latest = await observe()
        const changed = changes(frame, latest, 384, 240)
        if (changed > 450 || noEffect) {
          if (++misses > 2) throw new TaskError(noEffect ? 'duplicate' : 'stale')
          frame = latest
          if (changed > 450) noEffect = false
          feedback = noEffect ? 'No effect was observed. Do not claim success or repeat the action.'
            : 'The screen changed during planning. Verify the result on this frame.'
          continue
        }
      }
      return decision
    }
    // A timed-out AXPress can have taken effect. Only a final observation
    // is permitted now, even in full access mode.
    if (verifyOnly) throw new TaskError('unverified')
    if (history.length >= limit) throw new TaskError('limit')
    const current = { ...initial, app, step: history.length + 1 }
    const last = history.at(-1)
    if (decision.kind === 'open_app') {
      present({ ...current, phase: 'searchApps', app: decision.name, purpose: '' })
      const apps = resolveApplication(decision.name, installed ??= driver.applications())
      if (apps.length > 4) throw new TaskError('ambiguousApp')
      if (!apps.length) {
        if (++misses > 2) throw new TaskError('appNotFound')
        feedback = JSON.stringify({ unavailableApp: decision.name, hint: 'Try another exact installed name or use visible controls.' })
        await uncover()
        frame = await observe()
        continue
      }
      let selected = apps[0]
      if (apps.length > 1) {
        const labels = apps.map(candidate => candidate.path)
        const index = await options.chooseApp({ ...current, phase: 'choosing', purpose: t.chooseApp, choices: labels }, labels)
        await uncover()
        selected = apps[index]
      }
      if (!selected || selected.names.some(restrictedApp)) throw new TaskError('denied')
      const query = searchName(selected, decision.name, goal)
      const alias = selected.aliases?.some(label => label.toLowerCase() === query.toLowerCase())
      const displayName = alias ? query + ' → ' + selected.names[0] : query
      const opened = { kind: 'done' as const, summary: t.opened.replace('{app}', () => displayName), marks: [] }
      const activation = alias ? JSON.stringify({ requestedApp: decision.name, activeApp: selected.names[0], matchedBy: 'declared alias' }) : undefined
      if (driver.frontPath() === selected.path) {
        if (decision.finishOnActivation) return opened
        if (++misses > 1) throw new TaskError('duplicate')
        feedback = activation ?? 'That application is already active. Inspect the screen and continue the goal.'
        await uncover()
        frame = await observe()
        continue
      }
      await approveTool({ ...current, kind: 'open_app', purpose: '', target: selected.names[0], value: selected.path })
      const hands = driver.inputCount()
      const appIcon = await host.appIcon(selected.path)
      const match = { ...current, app: query, target: selected.names[0], purpose: '', appIcon }
      present({ ...match, phase: 'searchApps' })
      await pause(360)
      checkFocus()
      if (driver.inputCount() !== hands) throw new TaskError('stale')
      present({ ...match, phase: 'opening' })
      const result = await activateApplication(driver, selected.path, signal, host.open)
      if (typeof result !== 'number') throw new TaskError(result)
      pid = result
      history.push(decision)
      noEffect = false
      if (decision.finishOnActivation) {
        hide()
        return opened
      }
      await uncover()
      frame = await observe()
      feedback = activation
      misses = 0
      observation = { ...current, phase: 'checking' }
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
        if (++misses > 2) throw new TaskError('duplicate')
        feedback = !browser ? 'Activate the requested browser with open_app first.'
          : repeated ? 'This search has already been opened. Inspect the existing result instead of opening another tab.'
          : 'Search requires an explicitly named engine and a literal query from the goal.'
        frame = await observe()
        continue
      }
      await approveTool({ ...current, kind: 'web_search', target: new URL(address).hostname, value: decision.query, purpose: '' })
      if (!driver.openSearch(pid, address)) throw new TaskError('failed')
      history.push(decision)
      misses = 0
      present({ ...current, phase: 'webSearch', target: new URL(address).hostname, value: decision.query, purpose: '' })
      await pause(500)
      await uncover()
      let next = await observe()
      for (const wait of [200, 320, 450, 600, 900, 1200]) {
        await pause(wait)
        const sample = await observe()
        const stable = changes(next, sample, 192, 120) < 90 && changes(frame, sample, 384, 240) > 100
        next = sample
        if (stable) break
      }
      noEffect = changes(frame, next, 384, 240) < 12
      frame = next
      feedback = noEffect ? 'No visible result yet. Inspect this frame. Do not send the same search twice.' : undefined
      observation = { ...current, phase: 'checking', purpose: decision.query }
      continue
    }
    if (!host.trusted()) throw new TaskError('access')
    if (decision.kind === 'shortcut') {
      const repeated = last?.kind === 'shortcut' && last.value === decision.value
      if (browser && !repeated) await approveTool({ ...current, kind: 'shortcut', value: decision.value, purpose: decision.purpose })
      if (!browser || repeated || !driver.shortcut(pid, decision.value)) {
        if (++misses > 2) throw new TaskError('duplicate')
        feedback = 'Browser shortcut unavailable or already attempted. Use a visible control instead.'
        frame = await observe()
        continue
      }
      history.push(decision)
      misses = 0
      await pause(140)
      const next = await observe()
      const effect = changes(frame, next, 384, 240) >= 12 || !!focusedField()
      noEffect = !effect
      feedback = effect ? undefined : 'Shortcut had no visible effect. Check the screen and try a different approach.'
      frame = next
      observation = { ...current, phase: 'checking', kind: 'key', value: decision.value, purpose: decision.purpose }
      continue
    }
    let candidates: Step[] = []
    if (decision.kind === 'choose') candidates = decision.options
    else if (decision.kind === 'click') candidates = matchingControls(decision, bounds, driver)
    checkFocus()
    let step: Step
    if (candidates.length > 1) {
      const originals = candidates.map(option => {
        const point = position(option)
        const target = driver.inspect(point.x, point.y)
        if (target && assess(goal, option, target) === 'deny') throw new TaskError('denied')
        return target
      })
      const question = decision.kind === 'choose' ? decision.question : candidates.length === 2 ? t.chooseTwo : t.chooseMany
      const choices = candidates.map(item => item.target)
      const index = await choose({ ...current, phase: 'choosing', purpose: question, choices }, candidates,
        answer => interpretChoice(config, imageUrl, candidates, answer, signal, transport))
      await uncover()
      step = candidates[index]
      const original = originals[index]
      const point = position(step)
      const live = driver.inspect(point.x, point.y)
      if (original && (!live || original.window !== live.window || original.role !== live.role ||
          original.pid !== live.pid || original.name !== live.name)) throw new TaskError('stale')
    } else {
      if (decision.kind === 'choose') throw new TaskError('failed')
      // Never move to a distant namesake based only on a text match.
      const exact = candidates[0]
      step = exact && Math.hypot(exact.x - decision.x, exact.y - decision.y) < 45 ? exact : decision
    }

    if (last && 'x' in last && step.kind !== 'scroll' && last.kind === step.kind &&
        last.value === step.value && Math.hypot(step.x - last.x, step.y - last.y) < 10) {
      if (++misses > 1) throw new TaskError('duplicate')
      feedback = 'Repeated action was not dispatched. Verify the screen or try a different control.'
      frame = await observe()
      continue
    }
    const point = position(step)
    const keyboardTarget = step.kind === 'type' || step.kind === 'key'
    const target = driver.inspect(point.x, point.y, keyboardTarget)
    if (!target || target.pid !== pid) {
      // No input happened. Ground a new plan in the actual owner and a fresh
      // frame, without authorizing an unverified click or reusing coordinates.
      if (++misses > 2) throw new TaskError('foreignTarget')
      const owner = driver.windowAt(point.x, point.y)
      feedback = JSON.stringify({ rejected: step, owner: owner?.app, reason: owner && owner.pid !== pid
        ? 'Target belongs to another application. Use open_app to activate it if relevant.'
        : 'Could not verify the target. Try a different visible control or open_app.' })
      observation = current
      frame = await observe()
      continue
    }
    if (keyboardTarget && !target.secure && !target.focused) {
      if (++misses > 2) throw new TaskError('focus')
      feedback = 'No key was sent. The proposed point is not focused. Focus the field first or use its observed focus coordinates.'
      frame = await observe()
      continue
    }
    if (assess(goal, step, target) === 'deny') throw new TaskError('denied')
    const status: TaskStatus = {
      ...current, phase: 'preview', kind: step.kind, value: step.value,
      target: target.role !== 'AXStaticText' && hasLabel(target.name) ? target.name : step.target, purpose: step.purpose
    }
    let icon: Assessment | undefined
    if (step.kind === 'click' && !hasLabel(target.name) && !isEditor(target.role)) {
      present({ ...status, phase: 'identifying' }, step)
      const crop = patch(frame, step, 192, 144)
      const detail = { x: crop.x, y: crop.y, url: crop.image.resize({ width: 576 }).toDataURL() }
      try {
        icon = await identify(config, goal, imageUrl, detail, step, signal, transport)
      } catch {
        signal.throwIfAborted()
      }
      checkFocus()
      status.iconReview = !icon || icon.confidence < iconThreshold || icon.risk === 'uncertain' ? 'uncertain' : 'identified'
      if (icon) status.iconName = icon.name
    }

    const assessment = assess(goal, step, target, icon)
    const verdict = applyApprovalMode(config.approvalMode, assessment)
    if (verdict === 'deny') throw new TaskError('denied')
    if (verdict === 'confirm') {
      await confirm({ ...status, phase: 'confirm' }, step)
    } else {
      present(status, step)
      await pause(205)
    }
    await uncover()
    const before = await observe()
    const delta = difference(frame, before, step)
    if (delta.near > 30 || delta.page > 450) {
      // A page may have finished loading during inference. A previous choice
      // or approval never carries over to a new observation.
      if (++misses > 2 || candidates.length > 1 || verdict === 'confirm') throw new TaskError('stale')
      feedback = 'The layout changed before input. Re-evaluate the latest screen.'
      frame = before
      observation = current
      continue
    }

    // Native perform consumes and rechecks the inspected target exactly once.
    checkFocus()
    const dispatched = driver.perform(step.kind, point.x, point.y, step.value)
    if (dispatched === 'changed') {
      if (++misses > 2 || verdict === 'confirm' || candidates.length > 1) throw new TaskError('stale')
      feedback = 'The control was redrawn. Nothing was sent. Locate the target again in the current frame.'
      frame = await observe()
      observation = current
      continue
    }
    if (!dispatched) throw new TaskError('failed')
    verifyOnly = dispatched === 'unverified'
    history.push(step)
    feedback = undefined
    misses = 0
    observation = { ...status, phase: 'checking' }

    if (step.kind === 'click') {
      present({ ...status, phase: 'executing' }, step)
      await pause(135)
      await uncover()
    }

    // Reuse the first changed frame for planning. A slow app gets more time,
    // never another input. No JPEG encoding or uploads for local comparisons.
    let changed = false
    for (const wait of [step.kind === 'click' ? 0 : 105, 150, 360, 700, 950]) {
      await pause(wait)
      frame = await observe()
      const progress = difference(before, frame, step)
      if (progress.near >= 8 || progress.page >= 12) {
        changed = true
        // Let scrolling or a screen transition settle before the next upload.
        if (step.kind === 'scroll' || progress.page > 450) {
          for (let i = 0; i < 3; i++) {
            await pause(85)
            const next = await observe()
            const motion = changes(frame, next, 192, 120)
            frame = next
            if (motion < 95) break
          }
        }
        break
      }
      if (step.kind === 'click' && !target.focused) {
        const now = driver.inspect(point.x, point.y)
        if (now?.focused && now.window === target.window) {
          changed = true
          break
        }
      }
    }
    noEffect = !changed
    if (verifyOnly) {
      if (!changed) throw new TaskError('unverified')
      feedback = 'The app did not acknowledge the last click. Inspect this frame and return done only with visible evidence. Otherwise return blocked. No more input is allowed.'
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
