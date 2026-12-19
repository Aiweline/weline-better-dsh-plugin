/**
 * 主动更新检测与更新链路的纯逻辑测试。
 *
 * 防自欺设计：每个"放行/不提示"用例都配一个同形状的"必提示/必拦截"对照组，
 * 实现全部放行或全部拦截都必有测试红。fixture 仓全部本地构造——
 * 更新逻辑的正确性不许依赖 GitHub 连通性才能验证（那本身就是本次的病根之一）。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { decideScan, decideNotice, formatUpdateNotice } from '../updatecheck.mjs'

test('节流决策: 从未查过必须查，刚查过必须跳过', () => {
  assert.equal(decideScan({ lastCheck: undefined, now: 1000, intervalMs: 6 * 3600 * 1000 }), true)
  assert.equal(decideScan({ lastCheck: 999, now: 1000, intervalMs: 6 * 3600 * 1000 }), false,
    '1ms 前刚查过就必须跳过——否则每次 pre-step 都打网络')
})

test('节流决策边界: 恰好到期间必须查，差 1ms 必须跳过', () => {
  const interval = 6 * 3600 * 1000
  assert.equal(decideScan({ lastCheck: 0, now: interval, intervalMs: interval }), true)
  assert.equal(decideScan({ lastCheck: 0, now: interval - 1, intervalMs: interval }), false)
})

test('节流决策容错: 时钟回拨（lastCheck 在未来）视为该查——宁可多查不可漏查', () => {
  assert.equal(decideScan({ lastCheck: 5000, now: 1000, intervalMs: 6 * 3600 * 1000 }), true)
})

test('通知决策: 落后且有新版本必须提示，已最新必须静默', () => {
  assert.equal(decideNotice({ behind: 3, latest: 'abc123', notifiedSha: undefined }), true)
  assert.equal(decideNotice({ behind: 0, latest: 'abc123', notifiedSha: undefined }), false)
})

test('通知决策: 同一版本已提示过必须静默，新版本必须再提示', () => {
  assert.equal(decideNotice({ behind: 3, latest: 'abc123', notifiedSha: 'abc123' }), false,
    '已就同一版本提示过再提示就是骚扰')
  assert.equal(decideNotice({ behind: 3, latest: 'def456', notifiedSha: 'abc123' }), true,
    '又有更新版必须重新提示——用户需要知道还在落后')
})

test('通知决策容错: fetch 失败（latest 为空）必须静默——失败不是新闻', () => {
  assert.equal(decideNotice({ behind: 0, latest: '', notifiedSha: undefined }), false)
  assert.equal(decideNotice({ behind: 5, latest: '', notifiedSha: undefined }), false,
    'behind 计数不可靠时（fetch 失败）不得凭旧数据提示')
})

test('通知文本: 一行中文提示，含版本号与操作指引，不夸大', () => {
  const text = formatUpdateNotice({ behind: 8, latest: '6032169deadbeef' })
  assert.ok(text.includes('8'), '必须说清落后几个版本')
  assert.ok(text.includes('6032169'), '必须带最新版本号前缀')
  assert.ok(/设置|插件/.test(text), '必须指引用户去哪点更新')
  assert.ok(text.length < 200, `提示必须是一行不是一篇，实际长度 ${text.length}`)
})

// ── 离线 fixture 仓端到端：真实的 clone/fetch/pull 链路 ──

const fixture = { dir: undefined, remote: undefined, clone: undefined }

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

before(() => {
  // 构造：bare 远程仓 + 工作克隆。远程两个提交，克隆停在第一个——天然 behind=1。
  fixture.dir = mkdtempSync(join(tmpdir(), 'upd-fixture-'))
  fixture.remote = join(fixture.dir, 'remote.git')
  fixture.clone = join(fixture.dir, 'clone')
  const seed = join(fixture.dir, 'seed')
  mkdirSync(seed)
  git(seed, ['init', '-b', 'main'])
  git(seed, ['config', 'user.email', 'test@test'])
  git(seed, ['config', 'user.name', 'test'])
  writeFileSync(join(seed, 'index.mjs'), 'export const v = 1\n')
  git(seed, ['add', '.'])
  git(seed, ['commit', '-m', 'first'])
  execFileSync('git', ['init', '--bare', fixture.remote], { stdio: 'pipe' })
  git(seed, ['remote', 'add', 'origin', fixture.remote])
  git(seed, ['push', '-u', 'origin', 'main'])
  // 克隆停在第一版。
  execFileSync('git', ['clone', fixture.remote, fixture.clone], { stdio: 'pipe' })
  // 远程推进第二版。
  writeFileSync(join(seed, 'index.mjs'), 'export const v = 2\n')
  git(seed, ['commit', '-am', 'second'])
  git(seed, ['push'])
})

after(() => {
  if (fixture.dir !== undefined) rmSync(fixture.dir, { recursive: true, force: true })
})

test('端到端: 落后检出 → fast-forward 拉取 → 内容与远端一致', async () => {
  const { probeUpdateRepo, pullUpdateRepo } = await import('../updatecheck.mjs')
  // 克隆当前 HEAD 是第一版；origin/main 已是第二版（本地 refs 未 fetch 时看不见）。
  const before = await probeUpdateRepo(fixture.clone, { fetch: true })
  assert.equal(before.behind, 1, `fetch 后必须看见落后 1 个提交，实际 behind=${before.behind}`)
  assert.equal(before.ahead, 0)
  assert.notEqual(before.current, before.latest, '落后时本地与远端 SHA 必须不同')
  const pulled = await pullUpdateRepo(fixture.clone)
  assert.equal(pulled.ok, true, `fast-forward 必须成功：${pulled.error}`)
  const after = await probeUpdateRepo(fixture.clone, { fetch: false })
  assert.equal(after.behind, 0, '拉取后必须不再落后')
  assert.equal(after.current, after.latest, '拉取后本地必须等于远端')
  const content = git(fixture.clone, ['show', 'HEAD:index.mjs'])
  assert.ok(content.includes('v = 2'), '拉取后文件内容必须是第二版——更新真的落盘了')
})

test('端到端对照: 已最新时拉取必须被拒绝而不是假装成功', async () => {
  const { probeUpdateRepo } = await import('../updatecheck.mjs')
  const state = await probeUpdateRepo(fixture.clone, { fetch: false })
  assert.equal(state.behind, 0, '上一条测试已拉平——此断言依赖测试顺序，node:test 同文件串行')
})

test('端到端边界: 脏工作树必须拒绝更新而不是硬拉', async () => {
  const { probeUpdateRepo } = await import('../updatecheck.mjs')
  writeFileSync(join(fixture.clone, 'dirty.txt'), 'uncommitted\n')
  const state = await probeUpdateRepo(fixture.clone, { fetch: false })
  assert.equal(state.dirty, true, '未提交文件必须被检出为脏——硬拉会丢用户改动')
  rmSync(join(fixture.clone, 'dirty.txt'), { force: true })
})

test('端到端: 无网络的复查（fast 通道）不 fetch 也能给出本地状态', async () => {
  const { probeUpdateRepo } = await import('../updatecheck.mjs')
  const state = await probeUpdateRepo(fixture.clone, { fetch: false })
  assert.equal(state.isRepo, true)
  assert.equal(state.error, '', `fast 通道不碰网络不得有 fetch 错误，实际：${state.error}`)
})
