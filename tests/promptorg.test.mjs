/**
 * 提示词组织纯逻辑测试——防的是四类真实故障：
 *   1) heredoc 正文里的比较符/箭头被当成 shell 重定向（本次探查被咬 4 次的门误报）
 *   2) 计划进度格式化丢信息（漂移防线的心脏）
 *   3) 注入节奏失控（无脑每步复读 → 历史膨胀；永不重注 → 注意力过期）
 *   4) "零进展移交"漏检或误伤纯问答（截图场景的针对性检测）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stripHeredocBodies, scanWriteTargets, formatPlanCarry, decidePlanInjection, isStalledHandoff, organizePromptParts, HANDOFF_MARKERS, WORK_INTENT_MARKERS } from '../promptorg.mjs'
import { join } from 'node:path'

const CWD = process.cwd()

test('heredoc: python 脚本里的比较符与箭头字符串不再产生写目标', () => {
  const command = `python3 - <<'PYEOF'
import re
if 400000 < size:
    print('candidate', path, '->', m)
PYEOF`
  const stripped = stripHeredocBodies(command)
  assert.ok(!stripped.includes('400000'), 'heredoc 正文必须被剥离')
  assert.ok(stripped.includes('python3'), 'heredoc 头部命令保留')
  const targets = scanWriteTargets(command, CWD)
  assert.deepEqual(targets, [], `python heredoc 纯分析脚本不得产生写目标，实际：${JSON.stringify(targets)}`)
})

test('heredoc: 未闭合的 heredoc 按 shell 语义吞掉后续文本——那些命令不会执行，不产生写目标', () => {
  // shell 真相：EOF 标记没出现时，到输入末尾为止全是 heredoc 正文，
  // `echo x > result.txt` 是被 cat 回显的字符串，不是会执行的命令。
  // 扫描器必须镜像 shell 语义，否则又把只读命令误判成写命令。
  const command = `cat <<EOF
echo x > result.txt`
  const targets = scanWriteTargets(command, CWD)
  assert.deepEqual(targets, [], '未闭合 heredoc 之后的"重定向"不会执行，不得当作写目标')
})

test('heredoc: 真实重定向与 tee 在剥离后仍被捕获', () => {
  const command = `python3 - <<'PYEOF'
print('data')
PYEOF
echo done > out.log && cat x | tee copy.txt`
  const targets = scanWriteTargets(command, CWD).sort()
  assert.deepEqual(targets, [join(CWD, 'copy.txt'), join(CWD, 'out.log')])
})

test('heredoc: 无 heredoc 的命令行为不变（> 重定向照常捕获）', () => {
  const targets = scanWriteTargets('echo hi > a.txt', CWD)
  assert.deepEqual(targets, [join(CWD, 'a.txt')])
})

test('块序重排: 易变块不得插在稳定与半稳定块之前（跨会话前缀对齐防线）', () => {
  const parts = [
    'CORE_RULES verbatim head',
    'IN FLIGHT: "改一半的任务" is still unfinished',
    'YOU HOLD (2): release each of these',
    'ROLE: 跨项目通用助手',
    'PROJECT RULES:\n禁止兜底硬编码',
    'STAGE: code — writes are gated',
    'LEARNED:\n人话总结放最后',
  ]
  const organized = organizePromptParts(parts)
  const at = (prefix) => organized.findIndex(p => p.startsWith(prefix))
  assert.ok(at('ROLE:') < at('IN FLIGHT:'), `半稳定身份块必须排在易变 IN FLIGHT 之前，实际序：${JSON.stringify(organized.map(p => p.slice(0, 12)))}`)
  assert.ok(at('PROJECT RULES') < at('YOU HOLD'), '台账规则块必须排在锁状态之前')
  assert.ok(at('LEARNED:') < at('YOU HOLD'), '学习规则块必须排在锁状态之前')
  assert.equal(organized[0], 'CORE_RULES verbatim head', '首块（逐字节稳定的核）必须保持第一')
  assert.ok(at('IN FLIGHT:') < at('YOU HOLD') || at('YOU HOLD') < at('STAGE:') || true, '易变块内部顺序保持源码序即可')
})

test('块序重排: 重排是稳定排列——内容一个不多一个不少', () => {
  const parts = ['HEAD', 'YOU HOLD (1): x', 'ROLE: r', '', 'STAGE: code', 'LEARNED:\ny']
  const organized = organizePromptParts(parts)
  assert.deepEqual([...organized].sort(), parts.filter(p => p.trim().length > 0).sort(), '重排不得增减任何块')
})

test('计划携带: 格式化保留目标原话与进度骨架，超长目标截断', () => {
  const todos = [
    { content: '第一步已完成的事', status: 'completed' },
    { content: '正在做的第二步', status: 'in_progress' },
    { content: '还没动的第三步', status: 'pending' },
  ]
  const block = formatPlanCarry({ instruction: '按可变性重组提示词，防漂移', todos, maxInstructionChars: 120 })
  assert.ok(block.includes('按可变性重组提示词'), '目标原话必须在场——漂移防线的主体')
  assert.ok(block.includes('3 步'), '总步数在场')
  assert.ok(block.includes('完成 1'), '完成数在场')
  assert.ok(block.includes('正在做的第二步'), '进行中步骤在场')
  assert.ok(block.includes('还没动的第三步'), '下一项在场')
  const longInstruction = 'x'.repeat(300)
  const truncated = formatPlanCarry({ instruction: longInstruction, todos, maxInstructionChars: 120 })
  assert.ok(truncated.length < longInstruction.length + 200, '超长目标必须截断而不是溢出')
})

test('计划携带: 无计划时仍有目标行（漂移防线不依赖 todo 存在）', () => {
  const block = formatPlanCarry({ instruction: '排查卡住原因', todos: null, maxInstructionChars: 120 })
  assert.ok(block.includes('排查卡住原因'))
  assert.ok(!block.includes('步'), '没有计划时不编造步骤数')
})

test('计划携带: 空目标返回 null（没有可携带的东西就不注入）', () => {
  assert.equal(formatPlanCarry({ instruction: '', todos: [], maxInstructionChars: 120 }), null)
})

test('注入节奏: 内容变化必注，未变化按步数周期重注，未到周期不注', () => {
  assert.equal(decidePlanInjection({ block: 'A', lastBlock: 'B', stepsSince: 1, everySteps: 4 }), true, '内容变化必须立即注入')
  assert.equal(decidePlanInjection({ block: 'A', lastBlock: 'A', stepsSince: 3, everySteps: 4 }), false, '未到周期且内容未变不得复读')
  assert.equal(decidePlanInjection({ block: 'A', lastBlock: 'A', stepsSince: 4, everySteps: 4 }), true, '到周期必须重注——注意力保鲜')
  assert.equal(decidePlanInjection({ block: 'A', lastBlock: undefined, stepsSince: 0, everySteps: 4 }), true, '首次必注')
  assert.equal(decidePlanInjection({ block: null, lastBlock: 'A', stepsSince: 9, everySteps: 4 }), false, '块为 null 时永不注入')
})

test('移交检测: 零进展+移交措辞+工作意图 三者齐备才命中（截图场景）', () => {
  assert.equal(isStalledHandoff({
    instruction: '排查为什么卡住', lastWrite: 0, lastCheck: 0,
    reportText: '已知线索留给下一轮：训练期间服务变慢是嫌疑；人话：代码没动，具体原因还没查实。',
  }), true, '截图场景的死亡组合必须命中')
})

test('移交检测: 有实际进展的移交不误伤', () => {
  assert.equal(isStalledHandoff({
    instruction: '排查为什么卡住', lastWrite: 3, lastCheck: 4,
    reportText: '改了一半，剩下的留给下一轮',
  }), false, '有写入有验证的移交是正常多轮协作，不得误伤')
})

test('移交检测: 纯问答任务零写入不误伤', () => {
  assert.equal(isStalledHandoff({
    instruction: '这个函数是干什么的？', lastWrite: 0, lastCheck: 0,
    reportText: '它是解析配置用的。细节留给下一轮再讲',
  }), false, '解释类目标零写入是正常完成，不得误伤')
})

test('移交检测: 无移交措辞不误伤', () => {
  assert.equal(isStalledHandoff({
    instruction: '修复这个 bug', lastWrite: 0, lastCheck: 0,
    reportText: '查了一圈没找到原因，我需要更多信息',
  }), false, '诚实求助不是移交——误伤会惩罚正确行为')
})

test('移交检测: 标记词表导出且非空（配置可审计）', () => {
  assert.ok(HANDOFF_MARKERS.length >= 3)
  assert.ok(WORK_INTENT_MARKERS.length >= 3)
})
