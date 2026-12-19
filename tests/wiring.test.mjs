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
  const sections = []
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
    systemPrompt: {
      section: (descriptor) => { sections.push(descriptor); return () => {} },
      getSectionOrder: () => 0,
    },
    effect: (fn) => { try { fn() } catch { /* effect 体依赖的服务在模拟里不全，捕获即跳过 */ } },
  }
  return { ctx, listeners, tools, peerMessages, sections }
}

// 模拟会话的事件流：真实 session 必有 snapshotEvents，移交检测与理解门都读它。
// 测试用它喂入"上一轮的报告"，验证零进展移交的检测链路。
const selfEvents = []
const selfAgent = {
  id: SELF,
  session: {
    id: SELF, header: { cwd: CWD }, seq: 5,
    snapshotEvents: (from, to) => selfEvents.slice(from ?? 0, to ?? selfEvents.length),
  },
  steer: () => {},
}

/**
 * 节奏类测试必须用独立会话 id：plan-carry 的注入节奏是按会话 id 记账的
 * 模块级状态，共享 id 会让一个测试的步数污染另一个测试的周期断言。
 * @param {string} id 唯一的测试会话 id。
 * @param {Array} events 该会话的事件流（默认空）。
 */
function freshAgent(id, events = []) {
  return {
    id,
    session: {
      id, header: { cwd: CWD }, seq: 5,
      snapshotEvents: (from, to) => events.slice(from ?? 0, to ?? events.length),
    },
    steer: () => {},
  }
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

test('接线: 系统提示按可变性分层——半稳定块不被易变块插队，首块保持逐字节稳定', async () => {
  const { ctx, listeners, sections } = fakeCtx()
  apply(ctx, {})
  const preStep = preStepOf(listeners)
  const agent = freshAgent('session-testorder-0000-0000-0000-000000000010')
  await preStep({ agent, messages: [{ source: { kind: 'user' }, content: '验证块序的指令' }] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(sections.length, 1, 'apply() 必须注册一个系统提示 section')
  const text = sections[0].text({ agent })
  assert.equal(typeof text, 'string')
  assert.ok(text.length > 0, '有身份的项目必须产出提示文本')
  const blocks = text.split('\n\n')
  // CORE_RULES（第一块）是逐字节稳定的核：它的开头永远相同，跨会话前缀对齐的锚点。
  assert.ok(blocks[0].startsWith('IDENTITY: project .dsh/identity.yml'), `首块必须是稳定的核规则，实际开头：${blocks[0].slice(0, 40)}`)
  // 易变块（锁、CHECK、STAGE）若出现，不得排在 ROLE/HAVE/PROJECT RULES 等半稳定块之前。
  const roleAt = blocks.findIndex(b => b.startsWith('ROLE:'))
  const volatileAt = blocks.findIndex(b => /^(YOU HOLD|STALE LOCKS|IN FLIGHT|STAGE:|REPORT CHECK|INTENT CHECK|DIGESTS STALE|FINISH CHECK)/u.test(b))
  if (roleAt !== -1 && volatileAt !== -1) {
    assert.ok(roleAt < volatileAt, `半稳定身份块必须排在易变块之前，实际 ROLE 在 ${roleAt}、首个易变块在 ${volatileAt}`)
  }
})

test('接线: 新指令后目标与计划以尾部注入出现，内容未变不重复，到周期重注', async () => {
  const { ctx, listeners } = fakeCtx()
  apply(ctx, {})
  const preStep = preStepOf(listeners)
  const instruction = '按可变性重组提示词并防止会话漂移'
  const agent = freshAgent('session-testcarry-0000-0000-0000-000000000011')
  const first = await preStep({ agent, messages: [{ source: { kind: 'user' }, content: instruction }] }, async () => ({ kind: 'enter', messages: [] }))
  const firstText = (first.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(firstText.includes('按可变性重组提示词'), `新指令的目标必须出现在注入里，实际：${firstText.slice(0, 200)}`)
  // 无变化的连续两步：不得重复注入（历史体积防线）。
  const quiet1 = await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const quiet1Text = (quiet1.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(!quiet1Text.includes('当前目标'), '内容未变且未到周期不得复读目标块')
  const quiet2 = await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const quiet2Text = (quiet2.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(!quiet2Text.includes('当前目标'), '内容未变且未到周期不得复读目标块')
  // 默认每 4 步重注：首次注入算第 1 步，第 4 次 pre-step 调用（quiet3）必须再次出现——注意力保鲜。
  const third = await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const thirdText = (third.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(thirdText.includes('当前目标'), `第 4 个 pre-step（首次算第 1 步）必须重注目标块，实际：${thirdText.slice(0, 160)}`)
  // 重注之后周期重新开始：紧接着的下一步不再注入。
  const fifth = await preStep({ agent, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const fifthText = (fifth.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(!fifthText.includes('当前目标'), '重注后的下一步不得再次注入——周期已重置')
})

test('接线: planCarry 关闭后目标块不再注入', async () => {
  const { ctx, listeners } = fakeCtx()
  apply(ctx, { planCarry: 'off' })
  const preStep = preStepOf(listeners)
  const agent = freshAgent('session-testnocarry-0000-0000-0000-000000000012')
  const decision = await preStep({ agent, messages: [{ source: { kind: 'user' }, content: '这条指令不该被携带' }] }, async () => ({ kind: 'enter', messages: [] }))
  const text = (decision.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(!text.includes('当前目标'), 'planCarry 关闭时不得注入目标块')
})

test('接线: 上一轮零写入+移交措辞+工作意图目标，新一轮的目标块带绑定语', async () => {
  // 上一轮的报告：零进展移交（截图场景的措辞），喂进该会话的事件流。
  const handoffEvents = [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '已知线索留给下一轮：训练期间服务变慢是嫌疑。人话：代码没动，具体原因还没查实。' }] } },
  }]
  const agent = freshAgent('session-testhandoff-0000-0000-0000-000000000013', handoffEvents)
  const { ctx, listeners } = fakeCtx()
  apply(ctx, {})
  const preStep = preStepOf(listeners)
  // 第一轮：工作意图目标（排查=工作动词），零写入零验证地"结束"。
  await preStep({ agent, messages: [{ source: { kind: 'user' }, content: '排查为什么卡住' }] }, async () => ({ kind: 'enter', messages: [] }))
  // 第二轮：用户回来追问——此时上一轮的移交报告已在事件流里。
  const decision = await preStep({ agent, messages: [{ source: { kind: 'user' }, content: '查得怎么样了' }] }, async () => ({ kind: 'enter', messages: [] }))
  const text = (decision.messages ?? []).map(m => (m.content?.[0]?.text) ?? '').join('\n')
  assert.ok(text.includes('不得再次移交'), `零进展移交后目标块必须带绑定语，实际：${text.slice(0, 260)}`)
})
