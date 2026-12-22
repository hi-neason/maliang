import type { Language } from './i18n'

// The close target straddles the top-right corner of the visible prompt.
export const promptOverhang = 11

export interface ModelConfig {
  baseUrl: string
  model: string
  apiKey: string
}

export const drawingStyles = ['standard', 'sketch', 'marker', 'brush', 'chalk', 'neon', 'minimal', 'dashed'] as const
export const strokeWeights = ['fine', 'regular', 'bold'] as const
export const drawingEffects = ['none', 'fade', 'draw'] as const
export const markTypes = ['underline', 'rect', 'circle', 'highlight', 'arrow', 'text', 'mosaic', 'redact', 'spotlight', 'number'] as const
export const markColors = ['red', 'orange', 'green', 'blue', 'purple', 'yellow', 'cyan', 'pink', 'white', 'black'] as const
export type DrawingStyle = typeof drawingStyles[number]
export type StrokeWeight = typeof strokeWeights[number]
export type DrawingEffect = typeof drawingEffects[number]
export type Appearance = { style: DrawingStyle; weight: StrokeWeight; effect: DrawingEffect }
export const defaultAppearance: Appearance = { style: 'standard', weight: 'regular', effect: 'draw' }
export const approvalModes = ['always', 'smart', 'full'] as const
export type ApprovalMode = typeof approvalModes[number]
export function resolveApprovalMode(value: unknown): ApprovalMode {
  return approvalModes.find(mode => mode === value) ?? 'smart'
}
export type Preferences = ModelConfig & Appearance & { language: Language; approvalMode: ApprovalMode }
export type TargetPoint = { x: number; y: number }
export type AgentCursor = TargetPoint & { from: TargetPoint; phase: 'move' | 'confirm' | 'click'; sequence: number }
export type LabelGap = { start: number; end: number }
export type Drawing = Appearance & {
  marks: Mark[]
  labelGaps?: (LabelGap[] | undefined)[]
  animate?: number[]
  targets?: TargetPoint[]
  cursor?: AgentCursor
}

export type Mark = Partial<Appearance> & {
  type: typeof markTypes[number]
  x1: number
  y1: number
  x2: number
  y2: number
  color: typeof markColors[number]
  label?: string
}

export const isMask = (mark: Mark) => mark.type === 'mosaic' || mark.type === 'redact'

export interface TaskStatus {
  phase: 'planning' | 'webSearch' | 'searchApps' | 'choosing' | 'opening' | 'observing' | 'identifying' | 'preview' | 'confirm' | 'executing' | 'checking'
  step: number
  limit: number
  purpose: string
  target: string
  app: string
  appIcon?: string
  kind?: 'click' | 'type' | 'key' | 'scroll' | 'open_app' | 'web_search' | 'shortcut'
  value: string
  choices?: string[]
  invalidChoice?: boolean
  readingChoice?: boolean
  token?: string
  expiresAt?: number
  iconReview?: 'identified' | 'uncertain'
  iconName?: string
}

export type View = 'settings' | 'prompt' | 'toolbar' | 'task'
export interface PanelState {
  view: View
  busy: boolean
  count: number
  revision: number
  canUndo: boolean
  canRedo: boolean
  message: string
  shortcut: string
  clearShortcut: string
  permission: boolean
  computerAvailable: boolean
  accessibility: boolean
  completed?: boolean
  task?: TaskStatus
  config: Omit<Preferences, 'apiKey'> & { hasKey: boolean; configured: boolean }
}

export type Action = 'prompt' | 'settings' | 'hide' | 'clear' | 'undo' | 'redo' | 'cancel' | 'permission' | 'accessibility'
export interface Bridge {
  action: (action: Action) => void
  submit: (instruction: string) => void
  runTask: (goal: string) => void
  approveTask: (token: string) => void
  chooseTask: (token: string, answer: string) => void
  configure: (mode: 'save' | 'test', config: Preferences, reuseKey: boolean) => Promise<string>
  onState: (fn: (state: PanelState) => void) => () => void
  onMarks: (fn: (drawing: Drawing) => void) => () => void
}
