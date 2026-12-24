import { setTimeout as delay } from 'node:timers/promises'
import type { Application, TaskDriver } from './driver'
import type { OpenApp } from './planner'

const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase()

// Use the HTTPS association only to select an already verified application.
// Its registered command and arguments must never be executed.
export function withDefaultBrowser(apps: Application[], path: string, platform = process.platform) {
  if (!path || (platform === 'win32' && !/\\(?:chrome|msedge|firefox)\.exe$/i.test(path))) return apps
  const match = apps.find(app => platform === 'win32'
    ? app.path.toLowerCase() === path.toLowerCase() : app.path === path)
  if (!match) return apps
  const aliases = ['浏览器', '默认浏览器', '系统默认浏览器', 'browser', 'web browser', 'default browser', 'default web browser']
  return apps.map(app => app === match ? { ...app, aliases: [...app.aliases ?? [], ...aliases] } : app)
}

// An explicit app name can be resolved before a foreground window exists.
// Only the name is consumed here. Additional work still needs a fresh observation.
export function requestedLaunch(goal: string): (OpenApp & { finishOnActivation: boolean }) | undefined {
  const command = /^(?:(?:请\s*)?(?:帮我\s*)?(?:打开|启动|切换到)\s*|(?:please\s+)?(?:open|launch|switch to)\s+(?:the\s+)?)(.+)$/iu.exec(goal.trim())
  if (!command) return
  const rest = command[1].trim().replace(/[。！？!.]+$/u, '')
  // A recipient clause can follow the app without punctuation. The caller
  // still resolves the entire candidate name against installed apps.
  const name = rest.split(/[,，、]|然后|并且?|搜索|搜一下|查找|(?<!^)(?:给|向)(?=.+(?:发|说|写|传|打电话))|\s+(?:and|then|to search)\s+/iu, 1)[0].trim()
  if (!name || name.length > 100 || /[\\/:\p{Cc}\p{Cf}]/u.test(name)) return
  return { kind: 'open_app', name, finishOnActivation: name === rest }
}

// A short name must be both a complete word in the installed name and
// the last component of the app's identifier. Never launch a substring hit.
function shortName(app: Application) {
  const part = app.id?.split('.').at(-1)
  return part && part.length >= 3 && app.names.some(label => normalize(label).endsWith(' ' + normalize(part)))
    ? part : undefined
}

// Resolve platform terminology only to the system copy. A synonym is
// insufficient authority to launch a third-party app with the same name.
function macUtility(name: string) {
  if (/^(?:系统报告(?:页面|窗口)?|system report)$/u.test(name)) return 'System Information'
  if (/^(?:(?:mac(?:os)?\s*上)?(?:对标|相当于|对应)?\s*(?:windows\s*)?任务管理器(?:的(?:程序|应用|软件))?|task manager)$/u.test(name)) {
    return 'Activity Monitor'
  }
}

export function resolveApplication(name: string, installed: Application[]) {
  const wanted = normalize(name).replace(/\.app$/, '')
  if (!wanted || /[\\/:\p{Cc}\p{Cf}]/u.test(wanted)) return []
  const exact = installed.filter(app => app.names.some(label => normalize(label) === wanted))
  if (exact.length) return exact
  const aliases = installed.filter(app => app.aliases?.some(label => normalize(label) === wanted))
  if (aliases.length) return aliases
  const short = installed.filter(app => normalize(shortName(app) ?? '') === wanted)
  if (short.length) return short
  const utility = macUtility(wanted)
  if (utility) return installed.filter(app => app.path === `/System/Applications/Utilities/${utility}.app`)
  // Only strip one standalone descriptor. "WhatsApp" is a name, and a
  // descriptor must never turn a substring or another alias into a match.
  const base = wanted.replace(/(?:应用程序|应用|软件|游戏|(?<=\p{Script=Han})app|\s+app)$/u, '').trim()
  if (base.length < 2 || base === wanted) return []
  return installed.filter(app => app.names.some(label => normalize(label) === base))
}

// Preserve the user's spelling when the model returns another localized name.
export function searchName(app: Application, requested: string, goal: string) {
  const labels = [...app.names, ...app.aliases ?? [], shortName(app) ?? '']
  const mentioned = labels.filter(name => name.length >= 2 && name.length <= 100 &&
    !/[\\/:\p{Cc}\p{Cf}]/u.test(name) && goal.includes(name))
  return mentioned.sort((a, b) => b.length - a.length)[0] ?? requested.replace(/\.app$/i, '')
}

// Only a resolved local application is passed to the OS. A launch request never
// includes model-supplied arguments, URLs or a system-wide key sequence.
export async function activateApplication(
  driver: Pick<TaskDriver, 'front' | 'frontPath' | 'inputCount'>,
  path: string, signal: AbortSignal, open: (path: string) => Promise<string>
): Promise<number | 'stale' | 'interrupted' | 'launchFailed'> {
  signal.throwIfAborted()
  const previous = await driver.front()
  const before = await driver.inputCount()
  signal.throwIfAborted()
  if (await open(path).catch(() => 'failed')) return 'launchFailed'
  const deadline = Date.now() + 12_000
  let candidate = 0
  while (Date.now() < deadline) {
    await delay(candidate ? 95 : 55, undefined, { signal })
    if (await driver.inputCount() !== before) return 'interrupted'
    const pid = await driver.front()
    if (pid && await driver.frontPath() === path) {
      if (candidate === pid) return pid
      candidate = pid
    } else {
      if (pid && pid !== previous) return 'stale'
      candidate = 0
    }
  }
  return 'launchFailed'
}
