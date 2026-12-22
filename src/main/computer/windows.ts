import { app, screen, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import type { Application, Driver, Target, TaskDriver } from './driver'

// Only the foreground process can reliably return focus on Windows. Do this
// synchronously in Electron before hiding its prompt or approval window.
export function windowsFocus(panel: BrowserWindow) {
  const ffi: typeof import('koffi') = createRequire(join(app.getAppPath(), 'package.json'))('koffi')
  const user = ffi.load('user32.dll')
  const front = user.func('uintptr_t __stdcall GetForegroundWindow()')
  const set = user.func('int __stdcall SetForegroundWindow(uintptr_t)')
  const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)')
  const visible = user.func('int __stdcall IsWindowVisible(uintptr_t)')
  const minimized = user.func('int __stdcall IsIconic(uintptr_t)')
  const enabled = user.func('int __stdcall IsWindowEnabled(uintptr_t)')
  function active(window: number) {
    const pid = [0]
    const thread = owner(window, pid)
    return { window, thread, pid: pid[0] }
  }
  let last: ReturnType<typeof active> | undefined
  function remember() {
    const window = front()
    if (!window) return // A switch can briefly have no foreground window.
    const current = active(window)
    if (current.pid && current.pid !== process.pid) last = current
  }

  // Chromium can consume WM_MOUSEACTIVATE before the BrowserWindow hook.
  // Remember the window *before* a click, including switches made while
  // the completed prompt is visible. Never inspect titles or keystrokes.
  const event = ffi.proto('__stdcall', null, 'void',
    ['uintptr_t', 'uint32_t', 'uintptr_t', 'int32_t', 'int32_t', 'uint32_t', 'uint32_t'])
  const subscribe = user.func('__stdcall', 'SetWinEventHook', 'uintptr_t',
    ['uint32_t', 'uint32_t', 'uintptr_t', ffi.pointer(event), 'uint32_t', 'uint32_t', 'uint32_t'])
  const unsubscribe = user.func('int __stdcall UnhookWinEvent(uintptr_t)')
  let hook = 0
  const callback = ffi.register((source: number, _event: number, window: number) => {
    if (source === hook && window === front()) remember()
  }, ffi.pointer(event))
  panel.on('show', () => {
    // showInactive() leaves the result window in front. Record it now
    // because a later click may activate Chromium without any notification.
    remember()
    // EVENT_SYSTEM_FOREGROUND only, out of process, skipping our own windows.
    if (!hook) hook = subscribe(3, 3, 0, callback, 0, 0, 2)
  })
  panel.on('blur', remember)
  function stop() {
    if (hook && unsubscribe(hook)) hook = 0
    last = undefined
  }
  panel.on('hide', stop)
  panel.once('closed', () => {
    stop()
    if (!hook) ffi.unregister(callback)
  })
  return {
    remember,
    restore() {
      const saved = last
      if (!saved || active(front()).pid !== process.pid) return
      const now = active(saved.window)
      if (now.pid === saved.pid && now.thread === saved.thread &&
          visible(saved.window) && !minimized(saved.window) && enabled(saved.window)) set(saved.window)
    }
  }
}

// The model may select names, never paths, flags, URLs or shell commands.
// Check standard install locations and require a real file, not a redirect.
const catalog: [string[], string, string?][] = [
  [['Google Chrome', 'Chrome', '谷歌浏览器'], 'Google/Chrome/Application/chrome.exe', 'Google/Chrome/Application/chrome.exe'],
  [['Microsoft Edge', 'Edge', '微软浏览器'], 'Microsoft/Edge/Application/msedge.exe'],
  [['Mozilla Firefox', 'Firefox', '火狐浏览器'], 'Mozilla Firefox/firefox.exe'],
  [['Visual Studio Code', 'VS Code', 'VSCode'], 'Microsoft VS Code/Code.exe', 'Programs/Microsoft VS Code/Code.exe'],
  [['Microsoft Word', 'Word'], 'Microsoft Office/root/Office16/WINWORD.EXE'],
  [['Microsoft Excel', 'Excel'], 'Microsoft Office/root/Office16/EXCEL.EXE'],
  [['Microsoft PowerPoint', 'PowerPoint'], 'Microsoft Office/root/Office16/POWERPNT.EXE'],
  [['微信', 'WeChat', 'Weixin'], 'Tencent/Weixin/Weixin.exe'],
  [['微信', 'WeChat'], 'Tencent/WeChat/WeChat.exe'],
  [['钉钉', 'DingTalk'], 'DingDing/DingTalk.exe'],
  [['飞书', 'Feishu'], 'Feishu/Feishu.exe', 'Feishu/Feishu.exe']
]

export function windowsApps(env = process.env, installed = (file: string) => {
  try {
    return statSync(file).isFile() && realpathSync.native(file).toLowerCase() === file.toLowerCase()
  } catch { return false }
}): Application[] {
  const results = new Map<string, Application>()
  function add(root: string | undefined, file: string, names: string[]) {
    if (!root || !/^[a-z]:[\\/]/i.test(root)) return
    const path = win32.join(root, file)
    if (installed(path)) results.set(path.toLowerCase(), { path, names })
  }
  add(env.SystemRoot, 'System32/notepad.exe', ['Notepad', '记事本'])
  add(env.SystemRoot, 'explorer.exe', ['File Explorer', 'Explorer', '文件资源管理器', '资源管理器'])
  for (const [names, file, user] of catalog) {
    for (const root of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']]) add(root, file, names)
    if (user) add(env.LOCALAPPDATA, user, names)
  }
  return [...results.values()]
}

// Only this fixed bootstrap is interpreted. The helper reads typed JSON
// requests over pipes, never PowerShell expressions or user-supplied code.
const bootstrap = String.raw`
$ErrorActionPreference = 'Stop'
$base = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
$refs = @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll', 'WPF\WindowsBase.dll', 'WPF\UIAutomationTypes.dll', 'WPF\UIAutomationClient.dll') | ForEach-Object { [IO.Path]::Combine($base, $_) }
Add-Type -ReferencedAssemblies $refs -TypeDefinition ([IO.File]::ReadAllText([IO.Path]::Combine($pwd.Path, 'computer.cs')))
[MaliangDesktop]::Run([int]$env:MALIANG_PID)
`

export async function windowsDriver(signal: AbortSignal): Promise<TaskDriver> {
  signal.throwIfAborted()
  const { SystemRoot = 'C:\\Windows', USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramData, ProgramFiles } = process.env
  const system = join(SystemRoot, 'System32')
  const ps = join(system, 'WindowsPowerShell', 'v1.0')
  const child = spawn(join(ps, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-Command', bootstrap], {
    cwd: join(app.getAppPath(), 'native'), windowsHide: true, shell: false,
    env: { SystemRoot, WINDIR: SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramData, ProgramFiles,
      PATH: [system, SystemRoot, ps].join(';'), PSModulePath: join(ps, 'Modules'), MALIANG_PID: String(process.pid) },
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const lines = createInterface({ input: child.stdout })
  let pending: { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | undefined
  let closed = false
  function stop() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', stop)
    if (pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Windows driver unavailable'))
      pending = undefined
    }
    child.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  child.once('error', stop).once('exit', stop)
  child.stdin.on('error', stop)
  lines.on('line', line => {
    if (!pending || line.length > 65536) return stop()
    try {
      const reply = JSON.parse(line)
      if (!reply || !('result' in reply)) return stop()
      clearTimeout(pending.timer)
      pending.resolve(reply.result)
      pending = undefined
    } catch { stop() }
  })
  // Strictly one outstanding request. A timeout invalidates the process and
  // every target token. Never retry a possibly dispatched input.
  function call<T>(method: keyof Driver | 'ready', args = {}, timeout = 3000): Promise<T> {
    signal.throwIfAborted()
    return new Promise<T>((resolve, reject) => {
      if (closed || pending) return reject(new Error('Windows driver unavailable'))
      pending = { resolve: result => resolve(result as T), reject, timer: setTimeout(stop, timeout) }
      child.stdin.write(JSON.stringify({ method, ...args }) + '\n')
    })
  }
  await call('ready', {}, 10000)
  const point = (x: number, y: number) => screen.dipToScreenPoint({ x, y })
  const logical = <T extends Electron.Point>(hit: T) => ({ ...hit, ...screen.screenToDipPoint(hit) })
  let installed: Application[] | undefined
  const applications = () => installed ??= windowsApps()
  async function frontPath() {
    const path = await call<string>('frontPath')
    const exact = applications().find(a => a.path.toLowerCase() === path.toLowerCase())
    return exact?.path ?? path
  }
  async function browserPath() {
    const path = await frontPath()
    return applications().some(a => a.path === path) && /\\(chrome|msedge|firefox)\.exe$/i.test(path) ? path : undefined
  }
  return {
    front: () => call<number>('front'),
    frontName: () => call<string>('frontName'),
    async frontBounds() {
      const bounds = await call<Electron.Rectangle | null>('frontBounds')
      return bounds && screen.screenToDipRect(null, bounds)
    },
    frontPath, applications,
    previous: () => call<number>('previous'),
    restore: pid => call<boolean>('restore', { pid }),
    inputCount: () => call<number>('inputCount'),
    isBrowser: async () => !!await browserPath(),
    async openSearch(pid, address) {
      // searchURL in the runner constructs this HTTPS URL from a fixed provider.
      const path = await browserPath()
      if (!path || !address.startsWith('https://') || await call<number>('front') !== pid) return false
      signal.throwIfAborted()
      return new Promise<boolean>(resolve => {
        const browser = spawn(path, [address], { shell: false, stdio: 'ignore', detached: true, windowsHide: true })
        browser.once('error', () => resolve(false)).once('spawn', () => { browser.unref(); resolve(true) })
      })
    },
    shortcut: async (pid, value) => !!await browserPath() && call<boolean>('shortcut', { pid, value }),
    async focusedField() {
      const field = await call<ReturnType<Driver['focusedField']>>('focusedField')
      return field && logical(field)
    },
    async find(name) {
      const hits = await call<ReturnType<Driver['find']>>('find', { name })
      return hits && hits.map(logical)
    },
    windowAt: (x, y) => call<ReturnType<Driver['windowAt']>>('windowAt', point(x, y)),
    inspect: (x, y, keyboard = false) => call<Target | null>('inspect', { ...point(x, y), keyboard }),
    perform: (kind, x, y, value) => call<ReturnType<Driver['perform']>>('perform', { kind, ...point(x, y), value })
  }
}
