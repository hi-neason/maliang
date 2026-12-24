import type { Decision, Step, Shortcut } from './planner'
import { AppError } from '../errors'

export type PlannedAction = Step | Shortcut
export const horizon = 4

// A short plan is an ordered stream of separately validated proposals. Release
// only complete, comma-delimited flat objects. Hold the last until the provider
// finishes and the entire envelope (including its length) has been validated.
export function actionStream(parse: (raw: unknown, index: number) => PlannedAction, emit: (action: PlannedAction) => void) {
  const sent: PlannedAction[] = []
  let prefix = '', opened = false
  function append(delta: string) {
    prefix += delta
    if (!opened) {
      // A single event may already contain the entire envelope.
      if (prefix.length > 8192 || /\}\s*$/.test(prefix)) return
      const header = /^\s*\{\s*(?:"kind"\s*:\s*"actions"\s*,\s*)?"actions"\s*:\s*\[/.exec(prefix)
      if (!header) return
      opened = true
      prefix = prefix.slice(header[0].length)
    }
    if (prefix.length > 8192) throw new AppError('invalidResult')
    // A comma inside a quoted purpose or a brace in literal text is data.
    const item = /^\s*(\{(?:[^"{}[\]]|"(?:[^"\\]|\\.)*")*\})\s*,/
    let match
    while ((match = item.exec(prefix))) {
      if (sent.length >= horizon - 1) throw new AppError('invalidResult')
      let raw: unknown
      try { raw = JSON.parse(match[1]) } catch { throw new AppError('invalidResult') }
      const step = parse(raw, sent.length)
      if (step.kind === 'type') throw new AppError('invalidResult')
      sent.push(step)
      emit(step)
      prefix = prefix.slice(match[0].length)
    }
  }
  function finish(raw: unknown) {
    if (!raw || typeof raw !== 'object' || !('actions' in raw)) {
      if (opened) throw new AppError('invalidResult')
      return
    }
    const { actions } = raw
    const allowed = 'kind' in raw && raw.kind === 'actions' ? 2 : 1
    if (Object.keys(raw).length !== allowed || !Array.isArray(actions) || !actions.length || actions.length > horizon ||
        actions.length <= sent.length) throw new AppError('invalidResult')
    const batch = actions.map(parse)
    if (batch.slice(0, -1).some(step => step.kind === 'type')) throw new AppError('invalidResult')
    if (sent.some((step, i) => JSON.stringify(step) !== JSON.stringify(batch[i]))) throw new AppError('invalidResult')
    for (const action of batch.slice(sent.length)) emit(action)
    return batch[0]
  }
  return { append, finish }
}

// One producer, one consumer. The producer keeps planning while the runner
// dispatches and verifies the previous action. A discarded tail never retries.
export function startQueue(signal: AbortSignal,
  produce: (signal: AbortSignal, emit: (action: PlannedAction) => void) => Promise<Decision>) {
  const controller = new AbortController()
  const pending = AbortSignal.any([signal, controller.signal])
  const buffer: Decision[] = []
  let complete = false, batch = false, failure: unknown
  let wake: (() => void) | undefined
  function emit(action: PlannedAction) {
    if (pending.aborted) return
    batch = true
    buffer.push(action)
    wake?.()
  }
  void produce(pending, emit).then(result => {
    if (!batch) buffer.push(result)
  }, error => {
    buffer.length = 0
    if (!controller.signal.aborted) failure = error
  }).finally(() => {
    complete = true
    wake?.()
  })
  return {
    get batch() { return batch },
    get more() { return !complete || !!buffer.length || !!failure },
    get failed() { return !!failure },
    check() {
      pending.throwIfAborted()
      if (failure) throw failure
    },
    async next() {
      while (!complete && !buffer.length) {
        pending.throwIfAborted()
        await new Promise<void>(resolve => {
          wake = () => resolve()
          pending.addEventListener('abort', wake, { once: true })
        })
        pending.removeEventListener('abort', wake!)
      }
      this.check()
      return buffer.shift()
    },
    close() { controller.abort(); buffer.length = 0 }
  }
}
