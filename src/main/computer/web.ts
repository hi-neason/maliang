import terms from '../../locales/action-terms.json'

const providers = new Map([
  ['baidu', { name: /百度|\bbaidu\b/i, page: 'https://www.baidu.com/s', param: 'wd' }],
  ['bing', { name: /必应|\bbing\b/i, page: 'https://www.bing.com/search', param: 'q' }],
  ['google', { name: /谷歌|\bgoogle\b/i, page: 'https://www.google.com/search', param: 'q' }],
  ['duckduckgo', { name: /\bduck\s*duck\s*go\b/i, page: 'https://duckduckgo.com/', param: 'q' }]
])

const credential = /api[_ -]?key|bearer\s|(?:access|refresh|auth)[_ -]?token|client[_ -]?secret|\b(?:sk-|gh[pousr]_|xox[baprs]-)|[a-z\d_-]{32,}/i
const link = /:\/\/|\/\/|\b(?:data|file|javascript|mailto):|(?:[a-z\d-]+\.)+[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/i
const parameter = /[?&;]\s*[^\s=]+\s*=|%[a-f\d]{2}/i

// The model supplies an engine identifier and a verbatim excerpt of the goal.
// The host alone supplies the destination, path and query parameter name.
export function searchURL(engine: string, query: string, goal: string): string | undefined {
  const provider = providers.get(engine)
  // Naming the browser alone does not authorize choosing its vendor for search.
  const request = goal.replace(/(?:\bgoogle|谷歌)\s*(?:chrome\b|浏览器)/gi, ' ')
  if (!provider || !provider.name.test(request) || !query || query.length > 200 ||
      query !== query.trim() || !goal.includes(query) || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(query)) return

  const input = query.normalize('NFKC')
  const context = goal.normalize('NFKC').toLowerCase()
  if (terms.protected.some(term => context.includes(term)) || credential.test(context) ||
      link.test(input) || parameter.test(input)) return

  const url = new URL(provider.page)
  url.searchParams.set(provider.param, query)
  return url.href
}
