import { app, safeStorage } from 'electron'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultAppearance, drawingEffects, drawingStyles, strokeWeights, type Preferences } from '../shared'
import { languageFor, resolveLanguage } from '../i18n'
import { AppError } from './errors'
import { validateConfig } from './vision'

const file = () => join(app.getPath('userData'), 'model.json')

export function systemLanguage() {
  return languageFor(app.getPreferredSystemLanguages()[0] || app.getLocale())
}

export function preferences(draft: Preferences): Preferences {
  const model = validateConfig(draft)
  const style = drawingStyles.includes(draft.style) ? draft.style : defaultAppearance.style
  const weight = strokeWeights.includes(draft.weight) ? draft.weight : defaultAppearance.weight
  const effect = drawingEffects.includes(draft.effect) ? draft.effect : defaultAppearance.effect
  const language = resolveLanguage(draft.language, systemLanguage())
  return { ...model, style, weight, effect, language }
}

export async function load(): Promise<Preferences | undefined> {
  try {
    const { baseUrl, model, secret, style, weight, effect, language } = JSON.parse(await readFile(file(), 'utf8'))
    const apiKey = secret ? (await safeStorage.decryptStringAsync(Buffer.from(secret, 'base64'))).result : ''
    return preferences({ baseUrl, model, apiKey, style, weight, effect, language })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new AppError('load')
  }
}

export async function save({ baseUrl, model, apiKey, style, weight, effect, language }: Preferences) {
  try {
    const secret = apiKey ? (await safeStorage.encryptStringAsync(apiKey)).toString('base64') : ''
    await writeFile(file() + '.tmp', JSON.stringify({ baseUrl, model, secret, style, weight, effect, language }), { mode: 0o600 })
    await rename(file() + '.tmp', file())
  } catch {
    throw new AppError('save')
  }
}
