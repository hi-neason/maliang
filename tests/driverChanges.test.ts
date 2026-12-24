import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { watchChanges } from '../src/main/computer/driver'

function setup() {
  let pulse!: () => void
  let closes = 0
  const watcher = watchChanges(notify => {
    pulse = notify
    return () => { closes++ }
  })!
  return { watcher, pulse, closes: () => closes }
}

test('a failed native subscription leaves the polling fallback available', () => {
  assert.equal(watchChanges(() => undefined), undefined)
})

test('AX notifications before and during a wait wake it without losing a change', async () => {
  const { watcher, pulse } = setup()
  const signal = AbortSignal.timeout(500)
  const before = watcher.version()
  pulse()
  await watcher.wait(before, 5_000, signal)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  const pending = watcher.wait(watcher.version(), 5_000, signal)
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  pulse()
  await pending
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  watcher.close()
})

test('timeout, abort and close clean up waits and stale callbacks cannot wake a new task', async () => {
  const { watcher, pulse, closes } = setup()
  const controller = new AbortController()
  const { signal } = controller
  const version = watcher.version()
  await watcher.wait(version, 5, signal)
  assert.equal(watcher.version(), version)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  const pending = watcher.wait(version, 5_000, signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(watcher.wait(version, 5_000, signal), { name: 'AbortError' })
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  const next = AbortSignal.timeout(500)
  const waiting = watcher.wait(version, 5_000, next)
  watcher.close()
  await waiting
  watcher.close()
  pulse()
  assert.equal(getEventListeners(next, 'abort').length, 0)
  assert.equal(watcher.version(), version)
  assert.equal(closes(), 1)
})
