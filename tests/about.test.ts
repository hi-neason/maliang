import assert from 'node:assert/strict'
import test from 'node:test'
import { requestedAbout, showAbout, supportsAbout } from '../src/main/computer/about'

const path = '/System/Applications/Dictionary.app'
const signal = new AbortController().signal

test('only standalone, explicitly named about panels qualify', () => {
  for (const goal of ['打开词典，打开关于软件，找到展示其版本的那个界面。', '请帮我打开“关于词典”。', '查看词典的软件版本', '打开词典并查看版本']) {
    assert.equal(requestedAbout(goal), '词典')
  }
  assert.equal(requestedAbout('Open About Dictionary'), 'Dictionary')
  assert.equal(requestedAbout('Show the About Voice Memos window'), 'Voice Memos')
  assert.equal(requestedAbout('打开计算器，显示关于应用面板，查看版本号'), '计算器')
  assert.equal(requestedAbout('启动地图并查看关于窗口'), '地图')
  assert.equal(requestedAbout('请显示“关于日历”面板'), '日历')
  assert.equal(requestedAbout('打开字体册，进入显示其版本信息的窗口'), '字体册')
  assert.equal(requestedAbout('查看音乐的软件版本。请打开展示该应用的版本的页面'), '音乐')
  assert.equal(requestedAbout('我想知道语音备忘录的软件版本。请帮我打开显示其软件版本的界面。'), '语音备忘录')
  for (const goal of ['打开关于软件', '不要打开关于词典', '打开词典，然后更新软件', '打开词典，打开关于软件并发送版本',
    '打开词典的版本历史', '打开日历，查看关于窗口，然后发送版本号', '打开词典并查看版本并退出', '打开词典，打开关于地图', '打开关于词典，然后退出', 'Open About Dictionary and quit',
    '打开关于/Applications/Test', '查看词典\n的软件版本', '打开词典']) {
    assert.equal(requestedAbout(goal), undefined, goal)
  }
})

test('only standard system application bundles are eligible', () => {
  assert.ok(supportsAbout(path))
  assert.ok(supportsAbout('/System/Applications/Utilities/Activity Monitor.app'))
  for (const other of ['/Applications/Dictionary.app', '/System/Applications/../Dictionary.app', path + '/Contents/Test.app']) {
    assert.equal(supportsAbout(other), false)
  }
})

test('one about press is followed only by read-only status checks', async () => {
  let presses = 0, checks = 0
  const driver = {
    front: () => 42, frontPath: () => path, inputCount: () => 0,
    openAbout: () => { presses++; return true }, aboutVisible: () => ++checks === 2
  }
  assert.equal(await showAbout(driver, 42, path, signal), 'verified')
  assert.equal(presses, 1)
  assert.equal(checks, 2)
  assert.equal(await showAbout(driver, 43, path, signal), 'stale')
  assert.equal(await showAbout(driver, 42, '/Applications/Dictionary.app', signal), 'unavailable')
  assert.equal(await showAbout({ ...driver, openAbout: undefined }, 42, path, signal), 'unavailable')
  assert.equal(presses, 1)
  let input = 0
  assert.equal(await showAbout({ ...driver, inputCount: () => input++ }, 42, path, signal), 'interrupted')
  await assert.rejects(showAbout(driver, 42, path, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(presses, 1)
})

test('missing panel evidence times out without pressing again', async () => {
  let presses = 0
  const driver = {
    front: () => 42, frontPath: () => path, inputCount: () => 0,
    openAbout: () => { presses++; return true }, aboutVisible: () => false
  }
  assert.equal(await showAbout(driver, 42, path, signal), 'unverified')
  assert.equal(presses, 1)
})
