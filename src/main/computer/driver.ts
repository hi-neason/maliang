import { loadMacAddon } from '../macAddon'
import { windowsDriver } from './windows'
import type { Shortcut, Step } from './planner'

export interface Target {
  pid: number
  app: string
  window: string
  /** Opaque, short-lived native element identity. Never sent to the planner. */
  identity?: string
  toolbar?: boolean
  role: string
  name: string
  secure: boolean
  readOnly?: boolean
  focused: boolean
  /** Local attestation of a new, initially empty Notepad tab opened by this task. */
  newDocument?: boolean
}

export type Application = { path: string; names: string[]; aliases?: string[]; id?: string }

export interface ChangeWatch {
  version(): number
  wait(version: number, timeoutMs: number, signal: AbortSignal): Promise<void>
  close(): void
}

export interface Driver {
  watchChanges?(): ChangeWatch | undefined
  front(): number
  frontName(): string
  frontPath(): string
  frontBounds(): Electron.Rectangle | null
  applications(): Application[]
  inputCount(): number
  calculatorMatches?(pid: number, prefix: string): boolean
  /** true means AXPress was attempted, not that the panel opened. */
  openAbout?(pid: number): boolean
  aboutVisible?(pid: number): boolean
  postedClick?(): boolean
  clickBlockReason?(): string
  isBrowser(): boolean
  openSearch(pid: number, address: string): boolean
  shortcut(pid: number, value: Shortcut['value']): boolean
  focusedField(): { x: number; y: number; role: string } | null
  previous(): number
  restore(pid: number): boolean
  find(name: string): { x: number; y: number; name: string }[] | null
  windowAt(x: number, y: number): Pick<Target, 'pid' | 'app' | 'window'> | null
  inspect(x: number, y: number, keyboardTarget?: boolean): Target | null
  // Only changed/obscured guarantee no input was posted and allow replanning.
  perform(kind: Step['kind'], x: number, y: number, value: string, focusEditor?: boolean):
    boolean | 'changed' | 'obscured' | 'unverified' | 'access' | 'interrupted' | 'secureField' | 'readOnlyField'
}

// Windows isolates UI Automation in a child process because an accessibility
// provider can block indefinitely. The macOS addon remains synchronous.
type LocalMethods = 'calculatorMatches' | 'openAbout' | 'aboutVisible' | 'watchChanges' | 'postedClick' | 'clickBlockReason'
export type TaskDriver = Pick<Driver, LocalMethods> & {
  [K in Exclude<keyof Driver, LocalMethods>]: (...args: Parameters<Driver[K]>) => ReturnType<Driver[K]> | Promise<ReturnType<Driver[K]>>
}

export function supportsComputer(platform: NodeJS.Platform, version: string) {
  const [major, , build] = version.split('.').map(Number)
  if (platform === 'darwin') return major >= 14
  // Per-monitor v2 DPI awareness is available from Windows 10 build 15063.
  return platform === 'win32' && (major > 10 || (major === 10 && build >= 15063))
}

// Notifications are wakeups only. The caller still has to verify the live target.
export function watchChanges(subscribe: (notify: () => void) => (() => void) | undefined): ChangeWatch | undefined {
  let version = 0
  let closed = false
  const waiting = new Set<() => void>()
  const stop = subscribe(() => {
    if (closed) return
    version++
    for (const wake of waiting) wake()
  })
  if (!stop) return
  return {
    version: () => version,
    async wait(since, timeoutMs, signal) {
      signal.throwIfAborted()
      if (closed || version !== since || timeoutMs <= 0) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(wake, timeoutMs)
        function wake() {
          clearTimeout(timer)
          signal.removeEventListener('abort', wake)
          waiting.delete(wake)
          if (signal.aborted) reject(signal.reason)
          else resolve()
        }
        waiting.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    },
    close() {
      if (closed) return
      closed = true
      for (const wake of waiting) wake()
      stop()
    }
  }
}

async function load(): Promise<Driver> {
  const driver = await loadMacAddon<Driver & {
    startObserving(notify: () => void): number
    stopObserving(token: number): void
  }>('computer')
  driver.watchChanges = () => watchChanges(notify => {
    const token = driver.startObserving(notify)
    if (token) return () => driver.stopObserving(token)
  })
  return driver
}

let cached: Promise<Driver> | undefined
export async function getDriver(signal?: AbortSignal): Promise<TaskDriver> {
  if (process.platform === 'win32' && signal) return windowsDriver(signal)
  if (process.platform !== 'darwin') throw new Error('Unsupported platform')
  return cached ??= load().catch(error => {
    cached = undefined
    throw error
  })
}
