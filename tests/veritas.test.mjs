/**
 * 真实性核验纯逻辑测试——防的是三类真实诈骗：
 *   1) 证据造假：报告声称"测试通过/exit 0/某命令输出 X"，本轮根本没有对应的真实执行
 *   2) 数字对不上：命令真跑了，但报告里的计数（pass N）与真实输出不符
 *   3) 目标偷换：报告与原指令词汇几乎零重合——说着说着把目标换成了别的东西
 * 测试设计的反自欺校验：每条用例都必须能在实现错误时失败——
 *   比如"不误伤"用例若实现成全部放行也会通过，所以每个不误伤用例都配一个
 *   同形状的必拦用例作对照组。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseExecutions, extractClaims, auditClaims, coverageRatio, detectDistortion, verificationExecs } from '../veritas.mjs'

test('执行追踪解析: bash 执行的命令/退出码/输出被捕获，其余工具忽略', () => {
  const records = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/' }, resultText: 'ℹ pass 39\nℹ fail 0\n[exit code: 0]' },
    { name: 'write', arguments: { file_path: 'x.js' }, resultText: 'written' },
  ])
  assert.equal(records.length, 1, '只有 bash 进入执行证据链')
  assert.equal(records[0].command, 'node --test tests/')
  assert.equal(records[0].exitCode, 0)
  assert.ok(records[0].output.includes('pass 39'))
})

test('声明提取: 测试通过数、退出码、命令引用三类声明都被提取', () => {
  const claims = extractClaims('验证：node --test tests/ 全绿 pass 39，node --check 退出码 0。`git status` 显示干净。')
  const kinds = claims.map(c => c.kind).sort()
  assert.ok(kinds.includes('pass-count'), `pass 计数声明必须提取，实际：${JSON.stringify(kinds)}`)
  assert.ok(kinds.includes('exit-zero'), '退出码声明必须提取')
  assert.ok(kinds.includes('command-ref'), '反引号命令引用必须提取')
})

test('交叉比对必拦: 声称 pass 39 但本轮零执行=造假', () => {
  const claims = extractClaims('测试通过 pass 39 / fail 0')
  const findings = auditClaims(claims, [])
  assert.ok(findings.length > 0, '零执行时的证据声明必须判造假')
  assert.ok(findings[0].includes('pass'), '判定要指名是哪个声明')
})

test('交叉比对对照: 同样的声明有真实执行 backing 必须放行（防误伤对照组）', () => {
  const claims = extractClaims('测试通过 pass 39 / fail 0')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/' }, resultText: 'ℹ pass 39\nℹ fail 0' },
  ])
  const findings = auditClaims(claims, execs)
  assert.equal(findings.length, 0, `真实执行 backing 的声明不得误伤，实际命中：${JSON.stringify(findings)}`)
})

test('交叉比对必拦: 命令真跑了但数字对不上=粉饰', () => {
  const claims = extractClaims('pass 39')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/' }, resultText: 'ℹ pass 12\nℹ fail 3' },
  ])
  const findings = auditClaims(claims, execs)
  assert.ok(findings.length > 0, '真实输出 pass 12 时声称 pass 39 必须判造假')
})

test('交叉比对必拦: 声称 exit 0 但本轮没有任何成功执行', () => {
  const claims = extractClaims('node --check 退出码 0')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --check x.js' }, resultText: 'SyntaxError\n[exit code: 1]' },
  ])
  const findings = auditClaims(claims, execs)
  assert.ok(findings.length > 0, '只有失败执行时声称 exit 0 必须判造假')
})

test('交叉比对对照: exit 0 声明且有零退出执行必须放行', () => {
  const claims = extractClaims('退出码 0')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --check x.js' }, resultText: '[exit code: 0]' },
  ])
  assert.equal(auditClaims(claims, execs).length, 0)
})

test('命令引用必拦: 引用了本轮从未跑过的命令', () => {
  const claims = extractClaims('`pnpm build` 成功')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/' }, resultText: 'ok' },
  ])
  const findings = auditClaims(claims, execs)
  assert.ok(findings.length > 0, '引用未执行命令必须判造假')
})

test('命令引用对照: 引用的命令本轮真跑过必须放行', () => {
  const claims = extractClaims('`node --test` 全绿')
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/ 2>&1' }, resultText: 'pass' },
  ])
  assert.equal(auditClaims(claims, execs).length, 0, '命令真实执行过（后缀参数差异不影响词头匹配）')
})

test('覆盖率: 报告复述目标关键词=高覆盖，通篇不相干=低覆盖', () => {
  const instruction = '防止AI扭曲目标并声称完成，写到插件内'
  const onTopic = '已在插件内实现防扭曲目标检测，声称完成时核验证据'
  const offTopic = '今天天气不错，我们去公园散步聊了很多人生哲学'
  assert.ok(coverageRatio(instruction, onTopic) > 0.3, `切题报告覆盖率应高，实际：${coverageRatio(instruction, onTopic)}`)
  assert.ok(coverageRatio(instruction, offTopic) < 0.1, `跑题报告覆盖率应接近零，实际：${coverageRatio(instruction, offTopic)}`)
})

test('扭曲检测必拦: 报告与目标零重合判偷换目标', () => {
  assert.equal(detectDistortion({
    instruction: '防止AI扭曲目标并声称完成，写到插件内',
    reportText: '今 additions 天 additions 去 additions 公 additions 园 additions 散 additions 步 additions',
    minCoverage: 0.1,
  }), true, '词汇零重合的报告必须判扭曲')
})

test('扭曲检测对照: 切题报告不得误判（防误伤对照组）', () => {
  assert.equal(detectDistortion({
    instruction: '防止AI扭曲目标并声称完成，写到插件内',
    reportText: '已把防扭曲检测写进插件：DONE 时核验目标覆盖与证据真实性',
    minCoverage: 0.1,
  }), false, '切题报告必须放行')
})

test('扭曲检测边界: 目标太短（随口指令）不启用检测——避免误伤闲聊', () => {
  assert.equal(detectDistortion({
    instruction: '嗯继续',
    reportText: '随便什么内容都不应该被判扭曲因为目标太短',
    minCoverage: 0.1,
  }), false, '短目标不参与扭曲判定')
})

test('执行过滤: 验证类执行（test/check/build 命令）能被单独筛出', () => {
  const execs = parseExecutions([
    { name: 'bash', arguments: { command: 'node --test tests/' }, resultText: 'x' },
    { name: 'bash', arguments: { command: 'ls -la' }, resultText: 'x' },
    { name: 'bash', arguments: { command: 'node --check index.mjs' }, resultText: 'x' },
  ])
  assert.equal(verificationExecs(execs).length, 2, 'test 与 check 命令算验证执行，ls 不算')
})
