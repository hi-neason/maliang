import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { windowsDriver } from './windows'
import type { Shortcut, Step } from './planner'

export interface Target {
  pid: number
  app: string
  window: string
  role: string
  name: string
  secure: boolean
  readOnly?: boolean
  focused: boolean
  /** Local attestation of a new, initially empty Notepad tab opened by this task. */
  newDocument?: boolean
}

export type Application = { path: string; names: string[]; aliases?: string[]; id?: string }

export interface Driver {
  front(): number
  frontName(): string
  frontPath(): string
  frontBounds(): Electron.Rectangle | null
  applications(): Application[]
  inputCount(): number
  isBrowser(): boolean
  openSearch(pid: number, address: string): boolean
  shortcut(pid: number, value: Shortcut['value']): boolean
  focusedField(): { x: number; y: number; role: string } | null
  previous(): number
  restore(pid: number): boolean
  find(name: string): { x: number; y: number; name: string }[] | null
  windowAt(x: number, y: number): Pick<Target, 'pid' | 'app' | 'window'> | null
  inspect(x: number, y: number, keyboardTarget?: boolean): Target | null
  perform(kind: Step['kind'], x: number, y: number, value: string): boolean | 'changed' | 'unverified'
}

// Windows isolates UI Automation in a child process because an accessibility
// provider can block indefinitely. The macOS addon remains synchronous.
export type TaskDriver = {
  [K in keyof Driver]: (...args: Parameters<Driver[K]>) => ReturnType<Driver[K]> | Promise<ReturnType<Driver[K]>>
}

export function supportsComputer(platform: NodeJS.Platform, version: string) {
  const [major, , build] = version.split('.').map(Number)
  if (platform === 'darwin') return major >= 14
  // Per-monitor v2 DPI awareness is available from Windows 10 build 15063.
  return platform === 'win32' && (major > 10 || (major === 10 && build >= 15063))
}

// Load the adapter into the main process so macOS checks Maliang's permissions.
// The annotation-only path does not depend on a compiler or Accessibility.
async function load(): Promise<Driver> {
  const root = app.getAppPath()
  const loadNative = createRequire(join(root, 'package.json'))
  const source = join(root, 'native/computer.mm')
  const key = createHash('sha256').update(await readFile(source)).update(process.arch).digest('hex').slice(0, 16)
  const cache = join(root, 'node_modules/.cache/maliang')
  const file = join(cache, 'computer-' + key + '.node')
  if (!existsSync(file)) {
    const node = process.env.npm_node_execpath
    if (!node) throw new Error('Start from npm run dev to locate Node headers.')
    const headers = resolve(dirname(node), '../include/node')
    const temp = file + '.' + process.pid
    await mkdir(cache, { recursive: true })
    try {
      await promisify(execFile)('/usr/bin/clang++', [
        '-std=c++17', '-fobjc-arc', '-fblocks', '-bundle', '-undefined', 'dynamic_lookup',
        '-arch', process.arch === 'arm64' ? 'arm64' : 'x86_64',
        '-I', headers, '-framework', 'AppKit', '-framework', 'ApplicationServices',
        '-framework', 'CoreGraphics', source, '-o', temp
      ], { timeout: 60_000 })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
  }
  return loadNative(file) as Driver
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
