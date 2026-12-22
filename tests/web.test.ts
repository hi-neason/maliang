import assert from 'node:assert/strict'
import test from 'node:test'
import { searchURL } from '../src/main/computer/web'

test('search uses the named provider and preserves literal Unicode and punctuation', () => {
  assert.equal(searchURL('baidu', 'DeepSeek', '用Chrome使用百度搜索DeepSeek'),
    'https://www.baidu.com/s?wd=DeepSeek')
  assert.equal(searchURL('baidu', '新闻', '当前百度上热度最高的新闻是什么？'),
    'https://www.baidu.com/s?wd=%E6%96%B0%E9%97%BB')
  for (const [engine, name, page] of [
    ['google', '谷歌', 'https://www.google.com/search'],
    ['bing', 'BING', 'https://www.bing.com/search'],
    ['duckduckgo', 'DuckDuckGo', 'https://duckduckgo.com/']
  ]) {
    const input = 'C++ & C#'
    const url = new URL(searchURL(engine, input, 'Search ' + name + ' for ' + input)!)
    assert.equal(url.origin + url.pathname, page)
    assert.deepEqual([...url.searchParams], [['q', input]])
    assert.equal(url.hash, '')
  }
})

test('search rejects invented text and unknown or unrequested providers', () => {
  const goal = 'Use Baidu to find reviews of DeepSeek'
  for (const engine of ['bing', 'example.org', '__proto__', 'constructor', 'baidu&x=1']) {
    assert.equal(searchURL(engine, 'DeepSeek', goal), undefined)
  }
  assert.equal(searchURL('bing', 'reviews', 'climbing reviews'), undefined)
  assert.equal(searchURL('google', 'DeepSeek', '用Google Chrome使用百度搜索DeepSeek'), undefined)
  assert.equal(searchURL('google', '新闻', '用谷歌浏览器搜索新闻'), undefined)
  for (const input of ['', 'deepseek', 'reviews DeepSeek', ' DeepSeek', 'latest results']) {
    assert.equal(searchURL('baidu', input, goal), undefined)
  }
})

test('search rejects control characters, credentials, links, and extra parameters', () => {
  for (const input of ['a\nb', 'ab\u200c', 'a\u202eb', 'a'.repeat(201), 'https://example.com', 'file:///etc',
    'www.example.com', 'javascript:alert(0)', 'safe&next=bad', 'safe%26next%3dbad',
    'safe？q=bad', 'Bearer mytoken', 'apikey_example', 'sk-example', '密码']) {
    assert.equal(searchURL('google', input, 'Search Google for ' + input), undefined)
  }
  assert.equal(searchURL('bing', '123456', 'Find my verification code 123456 in Bing'), undefined)
})
