import terms from '../../locales/action-terms.json'
import type { ApprovalMode } from '../../shared'
import type { Step } from './planner'
import type { Target } from './driver'

export type Assessment = { name: string; risk: Step['risk']; confidence: number }
export const iconThreshold = .92
export type Denial = 'secureField' | 'readOnlyField' | 'restrictedApp' | 'protectedControl' | 'protectedText' | 'fieldNotFocused' |
  'notEditable' | 'nonLiteralText' | 'unsupportedText' | 'notepadOnly' | 'saveNotRequested' | 'newFileRequired' |
  'newTabRequired'
export type Verdict = 'allow' | 'confirm' | Denial

// The local preference changes approval prompts only. It cannot authorize
// a blocked target, choose between candidates or override dispatch checks.
export function applyApprovalMode(mode: ApprovalMode, verdict: Verdict): Verdict {
  if (verdict !== 'allow' && verdict !== 'confirm') return verdict
  if (mode === 'always') return 'confirm'
  if (mode === 'full') return 'allow'
  return verdict
}

export function isEditor(role: string) {
  return role === 'AXTextField' || role === 'AXTextArea' || role === 'AXSearchField'
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim()
}

function matches(text: string, phrases: string[]) {
  return phrases.some(term => /^[a-z]/.test(term)
    ? new RegExp('(?:^|[^a-z])' + term + '(?:$|[^a-z])').test(text)
    : text.includes(term))
}

export function hasLabel(name: string) {
  const label = normalize(name)
  return /[\p{L}\p{N}]/u.test(label) && !terms.generic.includes(label)
}

export function restrictedApp(app: string) {
  return !app.trim() || matches(normalize(app), terms.restrictedApps)
}

// A request to create a named text file implies saving the new document.
// It never authorizes saving an existing document with a matching tab title.
const noSave = /(?:不|勿|别|禁止|无需|不要)\s*(?:保存|另存)|\b(?:not|never|don't|without)\s+sav/

export function requestsNewTextFile(goal: string) {
  const request = normalize(goal)
  if (noSave.test(request)) return false
  const prefix = /^(?:请\s*)?(?:帮我\s*)?(?:在桌面上?\s*)?(?:(?:新建|创建)\s*(?:一[个份])?|写一[个份])\s*/.exec(request)
    ?? /^(?:please )?(?:create|write) (?:a (?:new )?(?:file (?:called |named )?)?)?/.exec(request)
  return !!prefix && /^["“「']?[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,100}\.txt(?=$|[”」"'\s,，。；;、])/u.test(request.slice(prefix[0].length))
}

function isNotepadEditor(target: Target) {
  return process.platform === 'win32' && normalize(target.app) === 'notepad' && target.role === 'AXTextArea'
}

// The planner can request a stricter decision but cannot grant itself permission.
// Check the reported action against independent evidence for this control.
export function assess(goal: string, step: Step, target: Target, icon?: Assessment): Verdict {
  const context = normalize([step.target, step.purpose, target.name, icon?.name].join(' '))
  if (target.secure) return 'secureField'
  if (restrictedApp(target.app)) return 'restrictedApp'
  if (matches(context, terms.protected)) return 'protectedControl'
  if (step.kind === 'type' && target.readOnly) return 'readOnlyField'
  if ((step.kind === 'type' || step.kind === 'key') && !target.focused) return 'fieldNotFocused'
  if (step.kind === 'key' && (step.value === 'ctrl+s' || step.value === 'ctrl+t')) {
    if (!isNotepadEditor(target)) return 'notepadOnly'
    const create = requestsNewTextFile(goal)
    if (step.value === 'ctrl+t') {
      if (!create) return 'newFileRequired'
      return step.risk === 'routine' ? 'allow' : 'confirm'
    }
    if (create) return target.newDocument ? 'confirm' : 'newTabRequired'
    const request = normalize(goal)
    if (!/(保存|另存|\bsave\b)/.test(request) || noSave.test(request)) return 'saveNotRequested'
    return 'confirm'
  }
  if (step.kind === 'type') {
    if (matches(normalize(goal), terms.protected)) return 'protectedText'
    if (!isEditor(target.role) && target.role !== 'AXComboBox') return 'notEditable'
    if (!step.value.trim() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(step.value)) return 'unsupportedText'
    if (!goal.includes(step.value)) return 'nonLiteralText'
    if (isNotepadEditor(target) && requestsNewTextFile(goal) && !target.newDocument) return 'newTabRequired'
  }

  if (target.role === 'WindowPoint') return 'confirm'
  if (step.risk !== 'routine' || matches(context, terms.sensitive) ||
      (icon && (icon.risk !== 'routine' || icon.confidence < iconThreshold))) return 'confirm'
  if (step.kind === 'scroll') return 'allow'
  if (step.kind === 'click' && isEditor(target.role)) return 'allow'
  if (step.kind === 'key') return step.value === 'tab' ? 'allow' : 'confirm'
  if (step.kind === 'type') {
    return isEditor(target.role) || terms.search.includes(normalize(target.name)) ? 'allow' : 'confirm'
  }

  const labeled = hasLabel(target.name)
  if (labeled && target.role === 'AXStaticText') {
    const caption = normalize(target.name)
    return caption.length >= 2 && normalize(goal).includes(caption) && normalize(step.target) === caption ? 'allow' : 'confirm'
  }
  // Native lists expose the row title in AXDescription. Use the exact local
  // name when both the request and the proposed label identify this row.
  if (labeled && target.role === 'AXRow') {
    const name = normalize(target.name)
    if (name.length >= 2 && normalize(goal).includes(name) && normalize(step.target).includes(name)) return 'allow'
  }
  if (!labeled && (!icon || matches(normalize(goal), terms.sensitive))) return 'confirm'
  const name = normalize(labeled ? target.name : icon?.name ?? '').replace(/[.…]+$/, '')
  const proposed = normalize(step.target).replace(/[.…]+$/, '')
  return name && name === proposed ? 'allow' : 'confirm'
}
