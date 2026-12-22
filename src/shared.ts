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
export type Preferences = ModelConfig & Appearance & { language: Language }
export type Drawing = Appearance & { marks: Mark[]; animate?: number[] }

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

export type View = 'settings' | 'prompt' | 'toolbar'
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
  config: Omit<Preferences, 'apiKey'> & { hasKey: boolean; configured: boolean }
}

export type Action = 'prompt' | 'settings' | 'hide' | 'clear' | 'undo' | 'redo' | 'cancel' | 'permission'
export interface Bridge {
  action: (action: Action) => void
  submit: (instruction: string) => void
  configure: (mode: 'save' | 'test', config: Preferences, reuseKey: boolean) => Promise<string>
  onState: (fn: (state: PanelState) => void) => () => void
  onMarks: (fn: (drawing: Drawing) => void) => () => void
}
