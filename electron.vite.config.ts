import { resolve } from 'node:path'
import { defineConfig, type UserConfig } from 'electron-vite'
import { prepareDevRuntime } from './scripts/dev-runtime'

export default defineConfig(({ command }): UserConfig => {
  if (command === 'serve') prepareDevRuntime()
  return {
    // electron-vite restarts the app on main rebuilds. Batch saves across
    // all windows and give the separate preload build time to finish.
    main: command === 'serve' ? {
      build: { watch: { buildDelay: 400 } },
      plugins: [{
        name: 'maliang-restart-on-save',
        buildStart() {
          this.addWatchFile(resolve('src'))
          this.addWatchFile(resolve('native'))
          this.addWatchFile(resolve('resources'))
        }
      }]
    } : {},
    preload: {},
    renderer: { esbuild: { jsx: 'automatic' }, server: { hmr: false } }
  }
})
