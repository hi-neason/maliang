import { setTimeout as delay } from 'node:timers/promises'
import type { TaskDriver } from './driver'

// A trailing explanation can only restate the version-panel goal. Reject
// other clauses so an app switch never consumes an unrelated second task.
const versionPanel = /^(?:请\s*)?(?:帮我\s*)?(?:打开|查看|显示|找到|展示|进入)(?:显示|展示|包含)?(?:它的|其|该应用的)?(?:软件|应用)?版本(?:号|信息)?(?:的?(?:那个|这个)?(?:界面|窗口|面板|页面))?$/
const aboutPanel = /^(?:打开|查看|显示|进入)(?:“关于(?:软件|应用|程序)?”|关于(?:软件|应用|程序)?)(?:的?(?:界面|窗口|面板|页面))?$/

export function requestedAbout(goal: string): string | undefined {
  if (/[\p{Cc}\p{Cf}]/u.test(goal) || goal.length > 300) return
  const text = goal.trim().replace(/[。！!.]+$/, '').replace(/^(?:请\s*)?(?:帮我\s*)?/, '')
  const [first, second, third, ...more] = text.split(/\s*(?:[,，。]|并且?|然后|随后)\s*/)
  if (more.length || (third !== undefined && !versionPanel.test(third))) return
  let name: string | undefined
  if (second !== undefined && aboutPanel.test(second)) {
    name = /^(?:打开|启动|切换到)(.+)$/.exec(first)?.[1]
  } else {
    if (third !== undefined || (second !== undefined && !versionPanel.test(second))) return
    const about = /^(?:打开|查看|显示|进入)(?:“关于([^”]+)”|关于(.+?))(?:的?(?:界面|窗口|面板|页面))?$/.exec(first)
    name = about?.[1] ?? about?.[2]
      ?? /^(?:打开|查看|显示|展示|我想知道)(.+?)的(?:软件|应用)?版本(?:号|信息)?(?:界面|窗口|面板|页面)?$/.exec(first)?.[1]
      ?? (second !== undefined ? /^(?:打开|启动|切换到)(.+)$/.exec(first)?.[1] : undefined)
      ?? /^(?:please )?(?:open|show) (?:the )?about (.+?)(?: panel| window)?$/i.exec(first)?.[1]
  }
  name = name?.trim()
  if (!name || !/^[\p{L}\p{N} -]{1,80}$/u.test(name) ||
    /^(?:软件|应用|程序|应用程序)$|\b(?:and|then)\b/i.test(name)) return
  return name
}

export function supportsAbout(path: string) {
  return /^\/System\/Applications\/(?:Utilities\/)?[^/]+\.app$/.test(path)
}

type AboutDriver = Pick<TaskDriver, 'front' | 'frontPath' | 'inputCount' | 'openAbout' | 'aboutVisible'>
export async function showAbout(driver: AboutDriver, pid: number, path: string, signal: AbortSignal):
  Promise<'verified' | 'unavailable' | 'unverified' | 'stale' | 'interrupted'> {
  signal.throwIfAborted()
  if (!driver.openAbout || !driver.aboutVisible || !supportsAbout(path) || !pid) return 'unavailable'
  const hands = await driver.inputCount()
  const check = async () => {
    if (await driver.front() !== pid || await driver.frontPath() !== path) return 'stale'
    if (await driver.inputCount() !== hands) return 'interrupted'
    signal.throwIfAborted()
  }
  const before = await check()
  if (before) return before
  if (!driver.openAbout(pid)) return 'unavailable'
  for (const wait of [40, 80, 160, 320, 600]) {
    await delay(wait, undefined, { signal })
    const changed = await check()
    if (changed) return changed
    if (driver.aboutVisible(pid)) return await check() ?? 'verified'
  }
  return 'unverified'
}
