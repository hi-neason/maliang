import { messages, type Language } from '../i18n'

type ErrorKey = keyof typeof messages.en.errors

function formatError(language: Language, key: ErrorKey, status?: number): string {
  const text = messages[language].errors[key]
  return status === undefined ? text : text.replace('{status}', String(status))
}

// Only expose known, translated messages to the panel.
export class AppError extends Error {
  constructor(readonly key: ErrorKey, readonly status?: number) {
    super(formatError('en', key, status))
  }
}

export function errorMessage(error: unknown, language: Language, fallback: ErrorKey): string {
  return error instanceof AppError
    ? formatError(language, error.key, error.status)
    : formatError(language, fallback)
}
