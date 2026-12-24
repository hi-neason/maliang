import type { Rectangle } from 'electron'
import terms from '../../locales/action-terms.json'
import type { TargetPoint } from '../../shared'
import type { Driver } from './driver'
import type { Step } from './planner'

const ordinal = new RegExp(terms.ordinal, 'iu')
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim()

// The Simplified Chinese macOS Calculator exposes spoken button names
// through AXDescription, while the screen shows mathematical symbols.
const keypad = new Map([
  ['+', '加'], ['−', '减'], ['-', '减'], ['×', '乘'], ['*', '乘'], ['÷', '除'],
  ['/', '除'], ['=', '等于'], ['.', '点'], ['%', '百分比']
])

export function calculatorKey(target: string) {
  return /^[0-9]$/.test(target) ? target : keypad.get(target)
}

// Use the model's proposed control label to query the live accessibility tree.
// A partial traversal or an off-screen result cannot resolve ambiguity.
export function matchingControls(step: Step, bounds: Rectangle, hits: ReturnType<Driver['find']>): Step[] {
  if (!hits?.length || hits.length > 4) return []
  const steps: Step[] = []
  for (const hit of hits) {
    const x = (hit.x - bounds.x) * 1000 / bounds.width
    const y = (hit.y - bounds.y) * 1000 / bounds.height
    if (!(x >= 0 && x < 1000 && y >= 0 && y < 1000) || normalize(hit.name) !== normalize(step.target)) return []
    steps.push({ ...step, x, y })
  }
  return steps.sort((a, b) => a.y - b.y || a.x - b.x)
}

// Answers select a displayed index. They can never replace the user's goal,
// introduce new inputs, or approve an action.
export function choiceIndex(answer: string, options: (TargetPoint & { target: string })[]): number {
  const value = normalize(answer)
  const match = ordinal.exec(value)?.[1]
  const index = match ? (Number(match) || terms.numbers.indexOf(match) + 1) - 1 : terms.ordinals.indexOf(value)
  if (index >= 0) return index < options.length ? index : -1

  const direction = terms.directions.findIndex(words => words.includes(value))
  if (direction >= 0) {
    const axis = direction < 2 ? 'x' : 'y'
    const sign = direction % 2 ? -1 : 1
    const sorted = options.map((point, i) => ({ i, pos: point[axis] * sign })).sort((a, b) => a.pos - b.pos)
    return sorted.length > 1 && sorted[1].pos - sorted[0].pos >= 12 ? sorted[0].i : -1
  }
  const matches = options.flatMap((option, i) => normalize(option.target) === value ? [i] : [])
  return matches.length === 1 ? matches[0] : -1
}

// A tied direction, repeated label or invalid number is already known to be
// ambiguous. Never ask the model to break such a tie.
export function needsInterpretation(answer: string, options: { target: string }[]) {
  const value = normalize(answer)
  return value.length > 1 && !/^\d+$/.test(value) && !ordinal.test(value) &&
    !terms.ordinals.includes(value) && !terms.directions.some(words => words.includes(value)) &&
    !options.some(option => normalize(option.target) === value)
}
