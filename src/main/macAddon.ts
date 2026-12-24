import { app } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

// Load in the main process so macOS checks Maliang's permissions.
// The annotation-only path does not depend on a compiler or Accessibility.
export async function loadMacAddon<T>(name: 'computer' | 'stream', frameworks: string[] = []): Promise<T> {
  const root = app.getAppPath()
  const loadNative = createRequire(join(root, 'package.json'))
  const source = join(root, 'native', name + '.mm')
  const key = createHash('sha256').update(await readFile(source)).update(process.arch)
    .update(JSON.stringify(frameworks)).digest('hex').slice(0, 16)
  const cache = join(root, 'node_modules/.cache/maliang')
  const file = join(cache, name + '-' + key + '.node')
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
        '-framework', 'CoreGraphics', ...frameworks.flatMap(f => ['-framework', f]), source, '-o', temp
      ], { timeout: 60_000 })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
  }
  return loadNative(file) as T
}
