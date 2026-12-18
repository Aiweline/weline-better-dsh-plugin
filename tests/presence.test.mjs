/**
 * presence.mjs 的验收用例。每条断言对应需求里的真实行为：
 * - 相关性过滤（sameProject）必须精确区分 同项目/嵌套/无关 —— "无关的就别通知"
 * - 黑板读写必须 roundtrip 一致，损坏文件不得拖垮读取 —— 跨会话共享的底座
 * - 邮箱必须实现 store-and-forward 的已读语义 —— 离线消息只补投一次
 * - 感知组装必须过滤自己+无关项目、且守住字符预算 —— token 噪声是用户明确的风险点
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canon, sameProject, shortId, truncate, createSharedStore, formatAwareness,
} from '../presence.mjs'

function tempRoot() {
  return mkdtempSync(join(tmpdir(), 'wbd-presence-test-'))
}

test('sameProject: 相同 cwd 相关', () => {
  assert.equal(sameProject('/a/b', '/a/b'), true)
})

test('sameProject: 嵌套双向相关（父项目会话与子目录会话互相可见）', () => {
  assert.equal(sameProject('/a/b', '/a/b/c'), true)
  assert.equal(sameProject('/a/b/c', '/a/b'), true)
})

test('sameProject: 兄弟目录与无关项目不相关 —— 无关的别通知', () => {
  assert.equal(sameProject('/a/b', '/a/c'), false)
  assert.equal(sameProject('/a/b', '/x/y'), false)
  // 前缀诱骗：/a/bc 不是 /a/b 的子目录
  assert.equal(sameProject('/a/b', '/a/bc'), false)
})

test('sameProject: 尾部斜杠归一后仍判同项目', () => {
  assert.equal(sameProject('/a/b/', '/a/b'), true)
})

test('sameProject: 缺 cwd 一律不相关（宁可不通知，不可乱通知）', () => {
  assert.equal(sameProject(undefined, '/a/b'), false)
  assert.equal(sameProject('/a/b', undefined), false)
  assert.equal(sameProject(undefined, undefined), false)
})

test('canon: 折叠重复斜杠、解析点段、去尾斜杠', () => {
  assert.equal(canon('/a//b/./c/'), '/a/b/c')
  assert.equal(canon('/a/b/../c'), '/a/c')
})

test('shortId: 取 session- 前缀后的首段 uuid', () => {
  assert.equal(shortId('session-6790d21d-9f14-46ea-9764-9051c20ed025'), '6790d21d')
  assert.equal(shortId('6790d21d-9f14-46ea-9764-9051c20ed025'), '6790d21d')
})

test('truncate: 超长截断带省略号，未超长原样返回', () => {
  assert.equal(truncate('短文本', 10), '短文本')
  const long = 'x'.repeat(100)
  const out = truncate(long, 10)
  assert.equal(out.length, 10)
  assert.equal(out.endsWith('…'), true)
})

test('黑板: writePresence 后 readPresenceAll 读回同一份记录，重写不重复', () => {
  const root = tempRoot()
  try {
    const store = createSharedStore({ root })
    const record = { sessionId: 'session-aaaa1111-0000', cwd: '/p/q', task: '做黑板', locks: ['x'], ts: 1 }
    store.writePresence(record)
    store.writePresence({ ...record, task: '改后的任务', ts: 2 })
    const all = store.readPresenceAll()
    assert.equal(all.length, 1)
    assert.equal(all[0].task, '改后的任务')
    assert.equal(all[0].sessionId, record.sessionId)
    store.removePresence(record.sessionId)
    assert.equal(store.readPresenceAll().length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('黑板: 损坏的 presence 文件被跳过而不是拖垮读取', () => {
  const root = tempRoot()
  try {
    const store = createSharedStore({ root })
    store.writePresence({ sessionId: 'session-bbbb2222-0000', cwd: '/p', task: 't', locks: [], ts: 1 })
    writeFileSync(join(root, 'presence', 'corrupt.json'), '{not json', 'utf8')
    const all = store.readPresenceAll()
    assert.equal(all.length, 1)
    assert.equal(all[0].sessionId, 'session-bbbb2222-0000')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('事件: readEvents 只回同项目事件，保持追加顺序，条数封顶', () => {
  const root = tempRoot()
  try {
    const store = createSharedStore({ root })
    store.appendEvent({ project: '/p', sessionId: 's1', task: 't1', kind: 'arch', ts: 1 })
    store.appendEvent({ project: '/other', sessionId: 's2', task: 't2', kind: 'arch', ts: 2 })
    store.appendEvent({ project: '/p/sub', sessionId: 's3', task: 't3', kind: 'arch', ts: 3 })
    const events = store.readEvents({ project: '/p' })
    // /p/sub 与 /p 嵌套相关，/other 不相关
    assert.deepEqual(events.map(e => e.task), ['t1', 't3'])
    const capped = store.readEvents({ project: '/p', limit: 1 })
    assert.equal(capped.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('邮箱: 未读→已读→新邮件只增量补投（store-and-forward 语义）', () => {
  const root = tempRoot()
  try {
    const store = createSharedStore({ root })
    store.appendMail('session-target-1', { from: 'session-a', fromTask: '做甲', cwd: '/p', text: '第一条', ts: 1 })
    store.appendMail('session-target-1', { from: 'session-a', fromTask: '做甲', cwd: '/p', text: '第二条', ts: 2 })
    const first = store.readMail('session-target-1')
    assert.equal(first.length, 2)
    store.markMailRead('session-target-1')
    assert.equal(store.readMail('session-target-1').length, 0)
    store.appendMail('session-target-1', { from: 'session-b', fromTask: '做乙', cwd: '/p', text: '第三条', ts: 3 })
    const third = store.readMail('session-target-1')
    assert.equal(third.length, 1)
    assert.equal(third[0].text, '第三条')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('感知组装: 排除自己与无关项目，标注持锁数，超长任务被预算截断', () => {
    const records = [
    { sessionId: 'session-self000-0000', cwd: '/p', task: '我自己的任务', locks: [], ts: 1 },
    { sessionId: 'session-peer111-0000', cwd: '/p', task: '同事的任务', locks: ['a', 'b'], ts: 2 },
    { sessionId: 'session-away222-0000', cwd: '/unrelated', task: '无关项目', locks: [], ts: 3 },
  ]
  const text = formatAwareness({
    records, events: [], selfId: 'session-self000-0000', selfCwd: '/p', maxChars: 600,
  })
  assert.ok(text.includes('同事的任务'), '同项目同事应出现')
  assert.ok(text.includes('peer111'), '同事短 id 应出现')
  assert.ok(!text.includes('我自己的任务'), '自己不应出现')
  assert.ok(!text.includes('无关项目'), '无关项目不应出现')
  assert.ok(text.includes('锁2') || text.includes('锁 2'), '持锁数应标注')
})

test('感知组装: 字符预算硬约束——超预算时截断而非溢出', () => {
  const records = Array.from({ length: 10 }, (_, i) => ({
    sessionId: `session-peer${i}-0000`, cwd: '/p', task: '很长的任务描述'.repeat(20), locks: [], ts: i,
  }))
  const text = formatAwareness({ records, events: [], selfId: 'me', selfCwd: '/p', maxChars: 200 })
  assert.ok(text.length <= 200, `输出 ${text.length} 字符超预算 200`)
})

test('感知组装: 无相关会话与事件时返回 null（零开销不注入）', () => {
  const text = formatAwareness({
    records: [{ sessionId: 'session-self000-0000', cwd: '/p', task: '只有我自己', locks: [], ts: 1 }],
    events: [], selfId: 'session-self000-0000', selfCwd: '/p', maxChars: 600,
  })
  assert.equal(text, null)
})
