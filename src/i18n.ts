import en from './locales/en.json'
import zhCN from './locales/zh-CN.json'

export const languages = ['en', 'zh-CN'] as const
export type Language = typeof languages[number]
export const messages: Record<Language, typeof en> = { en, 'zh-CN': zhCN }

export function languageFor(locale: string): Language {
  return /^zh(?:[-_]|$)/i.test(locale) ? 'zh-CN' : 'en'
}

export function resolveLanguage(value: unknown, fallback: Language): Language {
  return languages.find(language => language === value) ?? fallback
}
