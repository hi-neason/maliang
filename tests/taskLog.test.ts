import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskLog } from '../src/main/computer/taskLog'

async function directory(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'maliang-log-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

test('logs preserve event order, isolate tasks and reject untrusted fields and free text', async t => {
  const folder = join(await directory(t), 'logs')
  const log = createTaskLog(folder)
  const privateData = 'private-content-\nnot-a-log-record'
  const input = { step: 1, role: privateData, obstruction: privateData, result: privateData, code: privateData, name: privateData,
    apiKey: privateData, goal: privateData, value: privateData, imageUrl: privateData, message: privateData }
  log.write('start', { mode: 'smart' })
  log.write('target', input)
  log.write('dispatch', { action: 'click', x: 322.8, y: 25, step: 1 })
  log.write('end', { result: 'failed', code: 'duplicate' })
  log.write('response', { result: 'discarded' })
  await log.flush()
  const raw = await readFile(log.file, 'utf8')
  assert.doesNotMatch(raw, /private-content|not-a-log-record|apiKey|imageUrl/)
  const rows = raw.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 4])
  assert.deepEqual(rows.map(r => r.event), ['start', 'target', 'dispatch', 'end'])
  assert.equal(new Set(rows.map(r => r.task)).size, 1)
  assert.equal(rows[2].x, 323)
  assert.equal(rows[3].code, 'duplicate')
  assert.notEqual(createTaskLog(folder).file, log.file)
  if (process.platform !== 'win32') {
    assert.equal((await stat(folder)).mode & 0o077, 0)
    assert.equal((await stat(log.file)).mode & 0o077, 0)
  }
})

test('pruning only removes old Maliang files and preserves other files', async t => {
  const folder = await directory(t)
  const unrelated = join(folder, 'task-manual.jsonl')
  await writeFile(unrelated, 'keep')
  for (let i = 0; i < 31; i++) {
    const log = createTaskLog(folder)
    log.write('end', { result: 'done' })
    await log.flush()
  }
  assert.equal((await readdir(folder)).length, 31)
  assert.equal(await readFile(unrelated, 'utf8'), 'keep')
})

test('unavailable logging storage does not reject task work', async t => {
  const file = join(await directory(t), 'not-a-folder')
  await writeFile(file, 'keep')
  const log = createTaskLog(file)
  log.write('start')
  log.write('end', { result: 'cancelled' })
  await log.flush()
  assert.equal(await readFile(file, 'utf8'), 'keep')
})
