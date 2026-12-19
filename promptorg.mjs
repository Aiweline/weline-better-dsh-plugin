/**
 * 提示词组织纯逻辑层：可变性分层重排、计划携带、移交检测、heredoc 扫描。
 *
 * 为什么独立成模块：index.mjs 的接线代码依赖宿主对象（session、projections、
 * agents），无法单测；这里的函数只依赖纯输入，所以每一项行为都可以钉死。
 * 与 presence.mjs 同构：纯逻辑在此，宿主接线在 index.mjs。
 */
import { isAbsolute, join, resolve } from 'node:path'
import { canon } from './presence.mjs'

// ---------------------------------------------------------------------------
// heredoc 剥离与写目标扫描
// ---------------------------------------------------------------------------

/**
 * 把 heredoc 正文从 shell 命令里剥掉，只留命令骨架。
 *
 * 为什么必须剥：`python3 - <<'EOF'` 之类的脚本正文是另一种语言的源码，
 * 里面的 `>` 是比较符、`'->'` 是普通字符串，根本不是 shell 重定向；
 * 裸扫描会把它们当成写文件，只读探查命令因此被写门误拦。
 * 未闭合的 heredoc（EOF 标记没出现）只剥到文本末尾——后面的真实命令仍然可见，
 * 这是扫描安全性，不是宽松化。
 * @param {string} command 原始 shell 命令。
 * @returns {string} 剥离 heredoc 正文后的命令骨架。
 */
export function stripHeredocBodies(command) {
  if (typeof command !== 'string') return ''
  const lines = command.split('\n')
  const out = []
  let terminator = null
  for (const line of lines) {
    if (terminator !== null) {
      // Inside a heredoc body: only the terminator line ends it.
      if (line.trim() === terminator) terminator = null
      continue
    }
    out.push(line)
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/u)
    if (match !== null) terminator = match[1]
  }
  return out.join('\n')
}

/**
 * bash 命令可能写入的规范路径集。
 * 与 index.mjs 的 bashWriteTargets 同一算法，先剥 heredoc 正文再扫描；
 * 迁移到这里是为了让门的行为可以脱离宿主单测。
 * @param {string} command shell 命令文本。
 * @param {string} cwd 解析相对写入路径的基准目录。
 * @param {(path: string) => string} [canonicalize] 路径规范化函数——宿主传入
 *   realpath 版本让扫描与锁表字节对齐；缺省用 canon（纯拼接，无文件系统访问）。
 * @returns {string[]} 该命令可能写入的规范路径。
 */
export function scanWriteTargets(command, cwd, canonicalize = canon) {
  if (typeof command !== 'string') return []
  const skeleton = stripHeredocBodies(command)
  const found = new Set()
  const add = (raw) => {
    const cleaned = String(raw).replace(/^['"]|['"]$/gu, '').trim()
    if (cleaned.length === 0 || cleaned === '/dev/null') return
    if (/^\d+$/.test(cleaned)) return
    // Stderr-only redirections like `2>/dev/null` are plumbing, not a file write.
    if (/^\d+>?\/?dev\/null$/u.test(cleaned)) return
    found.add(canonicalize(typeof cwd === 'string' && isAbsolute(cwd) && !isAbsolute(cleaned)
      ? join(cwd, cleaned) : cleaned))
  }
  for (const match of skeleton.matchAll(/(?:^|[^>])>{1,2}\s*([^\s;&|)]+)/gu)) add(match[1])
  for (const match of skeleton.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|)]+)/gu)) add(match[1])
  // `sed -i ... file` — the last bare token is the file being edited in place.
  if (/\bsed\s+-i/u.test(skeleton)) {
    const tokens = skeleton.split(/\s+/u).filter(token => token.length > 0 && !token.startsWith('-'))
    add(tokens[tokens.length - 1])
  }
  for (const match of skeleton.matchAll(/\b(?:rm|mv|cp|touch|truncate)\s+([^;&|]+)/gu)) {
    for (const token of match[1].split(/\s+/u)) if (!token.startsWith('-')) add(token)
  }
  return [...found]
}

// ---------------------------------------------------------------------------
// 可变性分层重排
// ---------------------------------------------------------------------------

/**
 * 块的可变性层级：0=逐字节稳定（CORE_RULES 等首块）、1=半稳定（台账与声明态，
 * 只在配置/规则/指令变更时变）、2=易变（每步都可能变的反应式状态块）。
 * 未知的非首块按 2 处理——宁可牺牲对齐也不让易变内容混进前缀，这是缓存保守方向。
 */
const SEMI_STABLE_PREFIXES = [
  'ROLE:', 'HAVE:', 'EXPERT ', 'UNCITED', 'IDENTITY:',
  'PROJECT RULES:', 'LEARNED:', 'EXAMPLES (', 'EXAMPLES:',
  'CATALOGUE (', 'CATALOGUE:', 'PROMPT ENGINEERING:', 'STANDARDS:',
  'FRAMEWORK ', 'FRAMEWORK:', 'THINKING ', 'THINKING:', 'CATEGORY RULES:',
]

/**
 * 一个 prompt 块属于哪一层。
 * @param {string} part 块文本。
 * @param {number} index 在原始数组中的位置（首块特殊）。
 * @returns {number} 0 | 1 | 2。
 */
export function partTier(part, index) {
  if (index === 0) return 0
  const head = String(part)
  for (const prefix of SEMI_STABLE_PREFIXES) {
    if (head.startsWith(prefix)) return 1
  }
  return 2
}

/**
 * 按可变性从低到高重排 prompt 块，层内保持源码序（稳定排列，不增不减）。
 *
 * 为什么这样做：宿主把系统提示整体作为消息流头部，块序决定同项目两个会话
 * 首装时共享前缀的长度。易变块（锁状态、各种 CHECK、IN FLIGHT）插在半稳定块
 * 中间时，它们之后的所有块字节对齐全毁；集中到尾部后，前面的身份/规则区在
 * 会话间逐字节一致，前缀缓存最大化。
 * @param {string[]} parts 按源码序产出的块。
 * @returns {string[]} 重排后的块，空块已剔除。
 */
export function organizePromptParts(parts) {
  const indexed = []
  parts.forEach((part, index) => {
    if (typeof part !== 'string' || part.trim().length === 0) return
    indexed.push({ part, index, tier: partTier(part, index) })
  })
  indexed.sort((a, b) => (a.tier - b.tier) || (a.index - b.index))
  return indexed.map(entry => entry.part)
}

// ---------------------------------------------------------------------------
// 计划携带（防漂移）
// ---------------------------------------------------------------------------

/**
 * 把当前目标与计划进度蒸馏成一个紧凑注入块。
 *
 * 为什么是蒸馏而不是全文：注入消息持久留在 transcript（宿主契约），
 * 体积必须配得上它的保值期——目标原话是漂移防线的主体，计划骨架是进度感。
 * @param {{instruction: string, todos: Array|null, maxInstructionChars: number, enforcement?: string|null}} input
 * @returns {string|null} 注入块文本；没有可携带的内容时为 null。
 */
export function formatPlanCarry({ instruction, todos, maxInstructionChars, enforcement }) {
  const goal = String(instruction ?? '').replace(/\s+/gu, ' ').trim()
  if (goal.length === 0) return null
  const cap = typeof maxInstructionChars === 'number' && maxInstructionChars > 0 ? maxInstructionChars : 120
  const clipped = goal.length > cap ? `${goal.slice(0, cap)}…` : goal
  const lines = [`当前目标（未达成前保持，不得替换、缩小或偷换）：${clipped}`]
  const list = Array.isArray(todos) ? todos.filter(item => item && typeof item.content === 'string') : []
  if (list.length > 0) {
    const done = list.filter(item => item.status === 'completed').length
    const active = list.find(item => item.status === 'in_progress')
    const pending = list.find(item => item.status === 'pending')
    const parts = [`计划进度：${list.length} 步 / 完成 ${done}`]
    if (active !== undefined) parts.push(`进行中：${active.content}`)
    if (pending !== undefined) parts.push(`下一项：${pending.content}`)
    lines.push(parts.join('；'))
  }
  if (typeof enforcement === 'string' && enforcement.length > 0) lines.push(enforcement)
  return lines.join('\n')
}

/**
 * 注入节奏：内容变化必注（新信息不能等），未变化按步数周期重注（注意力保鲜），
 * 未到周期不注（token 与历史体积防线）。
 * @param {{block: string|null, lastBlock: string|undefined, stepsSince: number, everySteps: number}} input
 * @returns {boolean} 本步是否注入。
 */
export function decidePlanInjection({ block, lastBlock, stepsSince, everySteps }) {
  if (block === null || block === undefined) return false
  if (block !== lastBlock) return true
  const cycle = typeof everySteps === 'number' && everySteps > 0 ? everySteps : 0
  if (cycle === 0) return false
  return stepsSince >= cycle
}

// ---------------------------------------------------------------------------
// 零进展移交检测（截图场景）
// ---------------------------------------------------------------------------

/** 移交式措辞：把未竟之事推给"下一轮的自己"。 */
export const HANDOFF_MARKERS = ['留给下一轮', '下一轮继续', '下一轮再', '后续再查', '后续评估', '下次继续', 'next round', 'follow-up round']

/** 工作意图动词：目标里出现它们，零写入才是问题；纯问答目标零写入是正常完成。 */
export const WORK_INTENT_MARKERS = ['修', '改', '做', '查', '实现', '排查', '定位', '部署', '重构', '迁移', 'fix', 'implement', 'build', 'investigate', 'debug']

/**
 * 一轮是不是"零进展移交"：工作意图的目标 + 零写入零验证 + 报告带移交措辞。
 * 三者齐备才命中——单看任何一个都会误伤：
 *   - 只看零写入：解释类任务被冤枉；
 *   - 只看移交措辞：有实质进展的多轮协作被冤枉；
 *   - 只看工作意图：诚实求助（"需要更多信息"）被冤枉。
 * @param {{instruction: string, lastWrite: number, lastCheck: number, reportText: string}} input
 * @returns {boolean}
 */
export function isStalledHandoff({ instruction, lastWrite, lastCheck, reportText }) {
  const text = String(reportText ?? '').toLowerCase()
  const handoff = HANDOFF_MARKERS.some(marker => text.includes(marker.toLowerCase()))
  if (!handoff) return false
  if ((lastWrite ?? 0) > 0 || (lastCheck ?? 0) > 0) return false
  const goal = String(instruction ?? '').toLowerCase()
  return WORK_INTENT_MARKERS.some(marker => goal.includes(marker.toLowerCase()))
}
