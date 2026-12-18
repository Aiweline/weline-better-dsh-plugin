/**
 * 端到端接线冒烟测试：用最小 cordis 模拟驱动真实的 apply()，
 * 验证跨会话机制的关键路径真实连通——不是重述单元测试，而是证明：
 *   1) pre-step 见到新指令 → presence 文件出现（别人能看见我）
 *   2) 有同项目同事 + 未读邮件时 → 决策消息里真的追加了感知与邮件（我能看见别人）
 *   3) op:"notify" 投递 → 目标邮箱真的落了信（@能送达）
 *   4) 写完 ARCHITECTURE.md 的 post-execute → events.jsonl 真的追加了事件（架构通知产生）
 * 写真实共享根（~/.dsh/better-dsh-shared）但以测试会话 id 落盘后清理，
 * 因为 index.mjs 的 SHARED_ROOT 是进程级常量——这正是它将被使用的真实位置。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { apply } from '../index.mjs'
import { createSharedStore } from '../presence.mjs'

const SHARED_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'better-dsh-shared')
const store = createSharedStore({ root: SHARED_ROOT })
const SELF = 'session-testself-0000-0000-0000-000000000001'
const PEER = 'session-testpeer-0000-0000-0000-000000000002'
const CWD = process.cwd()

/** 最小 cordis ctx：捕获 on 注册，inject 只提供 agents/sessionProjections/tools 三个服务。 */
function fakeCtx() {
  const listeners = []
  const tools = []
  const peerMessages = []
  const peerAgent = {
    id: PEER,
    session: { id: PEER, header: { cwd: CWD }, seq: 1 },
    inject: (note) => { peerMessages.push(note) },
  }
  const ctx = {
    on: (event, handler) => { listeners.push({ event, handler }) },
    inject: (services, fn) => {
      const bag = {}
      if (services.includes('agents')) bag.agents = { get: (id) => (id === PEER ? peerAgent : undefined), list: () => [peerAgent] }
      if (services.includes('sessionProjections')) bag.sessionProjections = { stateOf: () => undefined }
      if (services.includes('tools')) {
        bag.tools = { register: (tool) => { tools.push(tool) } }
      }
      bag.on = ctx.on
      try {
        fn(bag)
      } catch {
        // 其它服务（commands/webServer）缺失时宿主不会调用回调；这里等同处理。
      }
    },
    systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
    effect: (fn) => { try { fn() } catch { /* effect 体依赖的服务在模拟里不全，捕获即跳过 */ } },
  }
  return { ctx, listeners, tools, peerMessages }
}

const selfAgent = {
  id: SELF,
  session: { id: SELF, header: { cwd: CWD }, seq: 5 },
  steer: () => {},
}

function preStepOf(listeners) {
  const hit = listeners.find(l => l.event === 'agent/pre-step')
  assert.ok(hit, 'apply() 必须注册 agent/pre-step 监听器')
  return hit.handler
}

function postExecuteOf(listeners) {
  const hit = listeners.find(l => l.event === 'tools/post-execute')
  assert.ok(hit, 'apply() 必须注册 tools/post-execute 监听器')
  return hit.handler
}

function cleanup() {
  for (const id of [SELF, PEER, 'session-testaway-0000-0000-0000-000000000003']) {
    store.removePresence(id)
    rmSync(join(SHARED_ROOT, 'mail', `${id}.jsonl`), { force: true })
    rmSync(join(SHARED_ROOT, 'mail-read', `${id}.json`), { force: true })
  }
}

before(cleanup)
after(cleanup)

test('接线: pre-step 新指令后 presence 文件出现且带着任务摘要', async () => {
  const { ctx, listeners } = fakeCtx()
  apply(ctx, {})
  const preStep = preStepOf(listeners)
  const userMessage = { source: { kind: 'user' }, content: '接线冒烟：写一段测试指令' }
  await preStep({ agent: selfAgent, messages: [userMessage] }, async () => ({ kind: 'enter', messages: [] }))
  const mine = store.readPresenceAll().find(record => record.sessionId === SELF)
  assert.ok(mine, 'presence 文件必须出现——这是"别人能看见我在做什么"的底座')
  assert.ok(mine.task.includes('接线冒烟'), `任务摘要应来自指令，实际：${mine.task}`)
  assert.equal(mine.cwd, CWD)
})

test('接线: 有同事和未读邮件时决策追加感知与邮件；无变化时感知不重复注入', async () => {
  const { ctx, listeners } = fakeCtx()
  apply(ctx, {})
  store.writePresence({ sessionId: PEER, cwd: CWD, task: '同事在改黑板', locks: ['a.js'], ts: Date.now() })
  store.appendMail(SELF, { from: PEER, fromTask: '同事在改黑板', cwd: CWD, text: '帮忙看一下锁', ts: 1, kind: 'mention' })
  const preStep = preStepOf(listeners)
  const decision = await preStep({ agent: selfAgent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const texts = decision.messages.map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(texts.includes('帮忙看一下锁'), '未读邮件必须出现在决策消息里')
  assert.ok(texts.includes('同事在改黑板'), '感知块必须带着同事的任务')
  assert.equal(store.readMail(SELF).length, 0, '注入后邮件必须标记已读，否则每步重复投递')
  const second = await preStep({ agent: selfAgent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const secondTexts = (second.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(!secondTexts.includes('同事在改黑板'), '内容未变的感知块不得重复注入——token 预算防线')
  store.removePresence(PEER)
})

test('接线: op:"notify" 在线注入、离线入邮箱——两条投递路径都送达', async () => {
  const { ctx, tools, peerMessages } = fakeCtx()
  apply(ctx, {})
  const tool = tools.find(t => t.name === 'better_dsh')
  assert.ok(tool, 'better_dsh 工具必须注册')
  const OFFLINE = 'session-testoffl-0000-0000-0000-000000000004'
  // 两个目标都要有 presence 记录才在通讯录里；在线=模拟 agents 里活着，离线=拿不到
  store.writePresence({ sessionId: PEER, cwd: CWD, task: '在线同事', locks: [], ts: Date.now() })
  store.writePresence({ sessionId: OFFLINE, cwd: CWD, task: '离线同事', locks: [], ts: Date.now() })
  const live = tool.execute(
    { op: 'notify', target: PEER, text: '在线消息：锁要释放了' },
    { agent: selfAgent },
  )
  assert.equal(live.data.delivered[0]?.via, 'injected', '在线会话必须走 inbox 注入')
  assert.equal(peerMessages.length, 1, 'inject 必须真的被调用')
  assert.ok(String(peerMessages[0]?.text ?? peerMessages[0]).includes('锁要释放了'))
  const offline = tool.execute(
    { op: 'notify', target: OFFLINE, text: '离线消息：架构面有冲突，先别动 index.mjs' },
    { agent: selfAgent },
  )
  assert.equal(offline.data.delivered[0]?.via, 'mailed', '离线会话必须走邮箱')
  const mail = store.readMail(OFFLINE)
  assert.equal(mail.length, 1)
  assert.ok(mail[0].text.includes('先别动 index.mjs'))
  store.removePresence(OFFLINE)
  rmSync(join(SHARED_ROOT, 'mail', `${OFFLINE}.jsonl`), { force: true })
  rmSync(join(SHARED_ROOT, 'mail-read', `${OFFLINE}.json`), { force: true })
})

test('接线: op:"sessions" 列出同项目会话且不含无关项目', () => {
  const { ctx, tools } = fakeCtx()
  apply(ctx, {})
  store.writePresence({ sessionId: 'session-testaway-0000-0000-0000-000000000003', cwd: '/unrelated/project', task: '无关的人', locks: [], ts: 1 })
  const tool = tools.find(t => t.name === 'better_dsh')
  const result = tool.execute({ op: 'sessions' }, { agent: selfAgent })
  const ids = result.data.sessions.map(s => s.sessionId)
  assert.ok(!ids.includes('session-testaway-0000-0000-0000-000000000003'), '无关项目会话不得出现——无关的就别通知')
  store.removePresence('session-testaway-0000-0000-0000-000000000003')
})

test('接线: 写 ARCHITECTURE.md 成功后 events.jsonl 追加架构事件', async () => {
  const { ctx, listeners } = fakeCtx()
  apply(ctx, {})
  const preStep = preStepOf(listeners)
  const postExecute = postExecuteOf(listeners)
  await preStep({ agent: selfAgent, messages: [{ source: { kind: 'user' }, content: '架构改动：新增跨会话层' }] }, async () => ({ kind: 'enter', messages: [] }))
  const eventsBefore = store.readEvents({ project: CWD }).length
  const exec = {
    name: 'write',
    arguments: { file_path: join(CWD, 'ARCHITECTURE.md'), content: 'x' },
    agent: selfAgent,
  }
  const result = { isError: false, content: [{ type: 'text', text: 'written' }] }
  await postExecute(exec, result, async () => ({ kind: 'accept', content: result.content }))
  const events = store.readEvents({ project: CWD })
  assert.equal(events.length, eventsBefore + 1, '架构事件必须追加——同项目必须有记录')
  assert.equal(events[events.length - 1].sessionId, SELF)
})
