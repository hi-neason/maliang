import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

// macOS can restore the bundle icon when a panel joins all Spaces. Give
// development its own Dock identity, leaving the npm runtime untouched.
export function macDevRuntime(executable: string) {
  const contents = dirname(dirname(executable))
  const icon = resolve('resources/icon.png')
  const key = createHash('sha256')
    .update(readFileSync(icon))
    .update(readFileSync(join(contents, 'Info.plist')))
    .update(process.arch)
    .digest('hex').slice(0, 12)
  const cache = resolve('node_modules/.cache/maliang', key)
  const bundle = join(cache, 'Maliang.app')
  const launch = join(bundle, 'Contents/MacOS/Electron')
  if (existsSync(launch)) return launch

  mkdirSync(cache, { recursive: true })
  const tmp = mkdtempSync(join(cache, 'prepare-'))
  const copy = join(tmp, 'Maliang.app')
  const set = join(tmp, 'Maliang.iconset')
  mkdirSync(set)
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = 'icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png'
      execFileSync('/usr/bin/sips', ['-Z', String(size * scale), icon, '--out', join(set, name)])
    }
  }
  execFileSync('/usr/bin/ditto', [dirname(contents), copy])
  const plist = join(copy, 'Contents/Info.plist')
  for (const [key, value] of Object.entries({
    CFBundleIdentifier: 'io.github.hi-neason.maliang.dev',
    CFBundleName: 'Maliang',
    CFBundleDisplayName: 'Maliang',
    CFBundleIconFile: 'Maliang.icns'
  })) execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', join(copy, 'Contents/Resources/Maliang.icns')])
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copy])
  renameSync(copy, bundle)
  return launch
}

export function prepareDevRuntime() {
  if (process.env.ELECTRON_EXEC_PATH) return
  const localRequire = createRequire(resolve('package.json'))
  const electron = localRequire('electron') as string
  process.env.ELECTRON_EXEC_PATH = process.platform === 'darwin' ? macDevRuntime(electron) : electron
}
