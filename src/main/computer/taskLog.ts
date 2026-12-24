import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { messages } from '../../i18n'
import type { ApprovalMode } from '../../shared'
import type { Decision } from './planner'

const filePattern = /^task-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{12}\.jsonl$/
const events = [
  'start', 'launch', 'capture', 'plan', 'http', 'response', 'decision', 'target', 'policy', 'approval',
  'choice', 'dispatch', 'dispatched', 'effect', 'wait', 'retry', 'guard', 'verify', 'end'
] as const
const reasons = [
  'alreadyActive', 'notFound', 'activated', 'requested', 'repeatedApp', 'repeatedInput', 'repeatedShortcut',
  'repeatedSearch', 'invalidSearch', 'nonBrowser', 'shortcutRejected', 'noEffect', 'layoutChanged', 'targetChanged',
  'missingFocus', 'differentField', 'missingTarget', 'ambiguousTarget', 'unsafeBatch', 'streamFailed',
  'format', 'movingFrame', 'obscured', 'timeout', 'focusChanged', 'invalidChoice', 'driverError', 'settled', 'lateResults'
] as const
const issues = ['json', 'fields', 'kind', 'coordinates', 'risk', 'text', 'value', 'options', 'batch', 'evidence', 'key', 'reply'] as const

// The log accepts only structured diagnostics. Never serialize a decision,
// a target, a request/response, an exception or renderer state directly.
const numbers = ['step', 'plan', 'pid', 'durationMs', 'x', 'y', 'matches', 'misses', 'status', 'near', 'page',
  'width', 'height', 'choice', 'frame', 'targetId'] as const
const flags = ['browser', 'focused', 'secure', 'readOnly', 'batch', 'queued', 'verifyOnly', 'changed', 'stream',
  'speculative', 'hasLabel', 'sameWindow', 'sameTarget', 'launchOnly', 'repeated'] as const
type Fields = Partial<Record<typeof numbers[number], number> & Record<typeof flags[number], boolean>> & {
  action?: Decision['kind']
  reason?: typeof reasons[number]
  issue?: typeof issues[number]
  role?: string
  obstruction?: string
  model?: 'deepseek-v4-flash' | 'other'
  mode?: ApprovalMode
  code?: string
  result?: string | boolean
  risk?: 'routine' | 'uncertain' | 'sensitive'
  source?: 'stream' | 'fallback' | 'planner' | 'local' | 'icon' | 'choice'
  shortcut?: 'cmd+f' | 'cmd+l' | 'cmd+t' | 'ctrl+f' | 'ctrl+t' | 'ctrl+l'
}
export type TaskTrace = (event: typeof events[number], fields?: Fields) => void

const codes = new Set([...Object.keys(messages.en.computer), ...Object.keys(messages.en.errors), 'unknown', 'cancelled'])
const values = {
  obstruction: ['noWindow', 'windowChanged', 'ownWindow', 'windowLevel', 'windowBounds', 'protectedWindow', 'windowOwner', 'otherApp'],
  model: ['deepseek-v4-flash', 'other'],
  action: [...Object.keys(messages.en.computer.actions), 'choose', 'done', 'blocked'],
  reason: reasons, issue: issues, mode: ['smart', 'full', 'always'], risk: ['routine', 'uncertain', 'sensitive'],
  role: ['AXTextArea', 'AXTextField', 'AXSearchField', 'AXComboBox', 'AXButton', 'AXStaticText', 'AXWindow',
    'AXGroup', 'AXRow', 'AXImage', 'AXMenuItem', 'AXCheckBox', 'AXRadioButton', 'AXTab', 'AXLink', 'WindowPoint'],
  source: ['stream', 'fallback', 'planner', 'local', 'icon', 'choice'],
  shortcut: ['cmd+f', 'cmd+l', 'cmd+t', 'ctrl+f', 'ctrl+t', 'ctrl+l'],
  result: ['allow', 'confirm', 'denied', 'approved', 'changed', 'unverified', 'obscured', 'access', 'interrupted',
    'secureField', 'readOnlyField', 'done', 'blocked', 'failed', 'cancelled', 'ok', 'discarded']
}

function safeFields(input: Fields) {
  const out: Record<string, boolean | number | string> = {}
  for (const key of numbers) {
    const n = input[key]
    if (typeof n === 'number' && Number.isFinite(n)) out[key] = Math.round(n)
  }
  for (const key of flags) if (typeof input[key] === 'boolean') out[key] = input[key]
  for (const key of Object.keys(values) as (keyof typeof values)[]) {
    const value = input[key]
    if (typeof value === 'string') out[key] = (values[key] as readonly string[]).includes(value) ? value : 'other'
  }
  if (typeof input.result === 'boolean') out.result = input.result
  if (input.code) out.code = codes.has(input.code) ? input.code : 'unknown'
  return out
}

export async function ensureTaskLogFolder(folder: string) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
}

// One file per task, with an ordered asynchronous writer. Disk failures must
// not delay, cancel or retry a desktop action. Drop late producer events.
export function createTaskLog(folder: string) {
  const id = randomUUID().slice(-12)
  const started = performance.now()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const filename = 'task-' + stamp + '-' + id + '.jsonl'
  const file = join(folder, filename)
  let seq = 0, ended = false, failed = false
  let pending = Promise.resolve()
  const write: TaskTrace = (event, fields = {}) => {
    if (ended || failed || !events.includes(event)) return
    if (event === 'end') ended = true
    if (seq >= 1000 && !ended) return
    const first = !seq
    const line = JSON.stringify({
      time: new Date().toISOString(), task: id, seq: ++seq, elapsedMs: Math.round(performance.now() - started),
      event, ...(first && { version: 1, platform: process.platform }), ...safeFields(fields)
    }) + '\n'
    pending = pending.then(async () => {
      if (failed) return
      if (first) await ensureTaskLogFolder(folder)
      await appendFile(file, line, { flag: first ? 'wx' : 'a', mode: 0o600 })
      if (first) {
        const names = await readdir(folder).catch(() => [])
        const old = names.filter(name => filePattern.test(name) && name !== filename).sort().reverse().slice(29)
        await Promise.all(old.map(name => unlink(join(folder, name)).catch(() => {})))
      }
    }).catch(() => {
      failed = true
      console.warn('[Maliang] Could not write the local task log.')
    })
  }
  return { write, flush: () => pending, file }
}
