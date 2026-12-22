import { setTimeout as delay } from 'node:timers/promises'
import type { Application, Driver } from './driver'

const normalize = (name: string) => name.normalize('NFKC').trim().toLowerCase()

// A short name must be both a complete word in the installed name and
// the last component of the app's identifier. Never launch a substring hit.
function shortName(app: Application) {
  const part = app.id?.split('.').at(-1)
  return part && part.length >= 3 && app.names.some(label => normalize(label).endsWith(' ' + normalize(part)))
    ? part : undefined
}

export function resolveApplication(name: string, installed: Application[]) {
  const wanted = normalize(name).replace(/\.app$/, '')
  if (!wanted || /[\\/:\p{Cc}\p{Cf}]/u.test(wanted)) return []
  const exact = installed.filter(app => app.names.some(label => normalize(label) === wanted))
  if (exact.length) return exact
  const aliases = installed.filter(app => app.aliases?.some(label => normalize(label) === wanted))
  if (aliases.length) return aliases
  return installed.filter(app => normalize(shortName(app) ?? '') === wanted)
}

// Preserve the user's spelling when the model returns another localized name.
export function searchName(app: Application, requested: string, goal: string) {
  const labels = [...app.names, ...app.aliases ?? [], shortName(app) ?? '']
  const mentioned = labels.filter(name => name.length >= 2 && name.length <= 100 &&
    !/[\\/:\p{Cc}\p{Cf}]/u.test(name) && goal.includes(name))
  return mentioned.sort((a, b) => b.length - a.length)[0] ?? requested.replace(/\.app$/i, '')
}

// Only a resolved local bundle is passed to macOS. A launch request never
// includes model-supplied arguments, URLs or a system-wide key sequence.
export async function activateApplication(
  driver: Pick<Driver, 'front' | 'frontPath' | 'inputCount'>,
  path: string, signal: AbortSignal, open: (path: string) => Promise<string>
): Promise<number | 'stale' | 'launchFailed'> {
  signal.throwIfAborted()
  const previous = driver.front()
  const before = driver.inputCount()
  if (await open(path).catch(() => 'failed')) return 'launchFailed'
  const deadline = Date.now() + 12_000
  let candidate = 0
  while (Date.now() < deadline) {
    await delay(candidate ? 95 : 55, undefined, { signal })
    if (driver.inputCount() !== before) return 'stale'
    const pid = driver.front()
    if (pid && driver.frontPath() === path) {
      if (candidate === pid) return pid
      candidate = pid
    } else {
      if (pid && pid !== previous) return 'stale'
      candidate = 0
    }
  }
  return 'launchFailed'
}
