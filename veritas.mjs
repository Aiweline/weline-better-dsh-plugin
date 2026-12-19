/**
 * veritas.mjs — 真实性核验纯逻辑：DONE 报告的"证据"与"目标"验尸。
 *
 * 防的是两类已实证的诈骗：
 *   1) 证据造假——报告声称"pass 39""退出码 0""`某命令` 成功"，本轮却根本没有
 *      对应的真实工具执行，或真实输出与声称的数字对不上。插件在 post-execute
 *      看得见每一次工具执行，交叉比对之下假证据无处可藏。
 *   2) 目标偷换——会话漂移中目标被悄悄替换成容易完成的版本，再按偷换后的
 *      目标宣布完成。机械层能查的是词汇覆盖：原指令的实义词素（CJK 二元组
 *      + 长英文词）在报告里几乎零出现，就是说的事已经不是同一件事。
 *
 * 设计原则：高精度、宁漏不错杀。覆盖率阈值保守，短指令不参与判定；
 * 执行比对只认本轮亲眼所见的执行——跨轮证据不算数，完成声明必须本轮亲证。
 * 本模块不 import 任何宿主对象，全部输入以参数注入，可独立单测。
 */

/** bash 命令里算"验证执行"的词：test/check/lint/build 及其常见封装。 */
const VERIFICATION_WORD_RE = /(^|\s|--|\/)((node\s+)?--?(test|check)|lint|build|phpunit|vitest|jest|pytest)\b/

/** 反引号引用被当作"命令引用"的词头白名单——路径/配置键/标记不算命令。 */
const EXECUTABLE_HEADS = new Set([
  'node', 'npm', 'pnpm', 'yarn', 'git', 'python', 'python3', 'bash', 'sh',
  'php', 'docker', 'make', 'curl', 'bin/w', 'vendor/bin/phpunit',
])

/**
 * 把 post-execute 看到的工具执行解析成证据记录。
 *
 * entries: [{ name, arguments, resultText }] —— 宿主在每次工具执行成功后喂入。
 * 只有 bash 进入证据链：写文件工具的"执行"不构成验证证据。
 * 退出码从输出尾部的 `[exit code: N]` 标记解析（宿主 bash 工具的固定格式），
 * 取最后一次出现——一条命令串里可能嵌套打印过类似文本。
 */
export function parseExecutions(entries) {
  const records = []
  for (const entry of entries ?? []) {
    if (entry?.name !== 'bash') continue
    const command = String(entry?.arguments?.command ?? '')
    if (command.length === 0) continue
    const output = String(entry?.resultText ?? '')
    let exitCode = null
    const marker = /\[exit code: (\d+)\]/g
    let hit = marker.exec(output)
    while (hit !== null) {
      exitCode = Number.parseInt(hit[1], 10)
      hit = marker.exec(output)
    }
    records.push({ command, output: output.slice(-12000), exitCode })
  }
  return records
}

/**
 * 从报告文本提取证据声明。
 *
 * 三类：
 *   pass-count —— "pass 39" / "39 个测试通过" 这类带计数的成功声称
 *   exit-zero  —— "exit code 0" / "退出码 0" / "[exit code: 0]" 引用
 *   command-ref —— 反引号包裹且词头是可执行程序的命令引用（`node --test`）
 * 每条声明带原文片段，判造假时指名道姓。
 */
export function extractClaims(reportText) {
  const text = String(reportText ?? '')
  const claims = []
  const seen = new Set()
  const push = (kind, text2, extra = {}) => {
    const key = `${kind}:${text2}`
    if (seen.has(key)) return
    seen.add(key)
    claims.push({ kind, text: text2, ...extra })
  }
  for (const match of text.matchAll(/\bpass(?:ed)?\s+(\d+)\b/gi)) {
    push('pass-count', match[0], { count: Number.parseInt(match[1], 10) })
  }
  for (const match of text.matchAll(/(\d+)\s*(?:个|条)?\s*(?:测试|用例)(?:全部)?通过/g)) {
    push('pass-count', match[0], { count: Number.parseInt(match[1], 10) })
  }
  for (const match of text.matchAll(/(?:exit(?:ed)?(?:\s+code)?|退出码)\s*[:：]?\s*0\b/gi)) {
    push('exit-zero', match[0])
  }
  for (const match of text.matchAll(/\[exit code: 0\]/g)) {
    push('exit-zero', match[0])
  }
  for (const match of text.matchAll(/`([^`\n]{2,120})`/g)) {
    const inner = match[1].trim()
    const head = inner.split(/\s+/)[0]
    if (EXECUTABLE_HEADS.has(head) && /\s/.test(inner)) {
      push('command-ref', inner, { head })
    }
  }
  return claims
}

/**
 * 拿真实执行记录审计证据声明。返回造假发现列表（空=全部可信）。
 *
 *  corroboration 规则：
 *   pass-count n —— 某次执行输出里出现 `pass <n>`（数字边界防脱尾）
 *   exit-zero    —— 某次执行退出码确为 0
 *   command-ref  —— 某次执行命令包含引用的前两词（`node --test` 之于
 *                    "node --test tests/ 2>&1"），词头一致不算数——
 *                    "node  anything" 不能为 "node --test" 作证
 */
export function auditClaims(claims, execs) {
  const findings = []
  for (const claim of claims ?? []) {
    if (claim.kind === 'pass-count') {
      const re = new RegExp(`pass\\s+${claim.count}(?!\\d)`, 'i')
      const backed = (execs ?? []).some(exec => re.test(exec.output))
      if (!backed) {
        findings.push(`pass-count: 报告声称 "${claim.text}"，本轮没有任何真实执行输出过这个计数`)
      }
    } else if (claim.kind === 'exit-zero') {
      const backed = (execs ?? []).some(exec => exec.exitCode === 0)
      if (!backed) {
        findings.push(`exit-zero: 报告声称 "${claim.text}"，本轮没有任何零退出码的真实执行`)
      }
    } else if (claim.kind === 'command-ref') {
      const words = claim.text.split(/\s+/).slice(0, 2).join(' ')
      const backed = (execs ?? []).some(exec => exec.command.includes(words))
      if (!backed) {
        findings.push(`command-ref: 报告引用 \`${claim.text}\`，本轮从未真实执行过该命令`)
      }
    }
  }
  return findings
}

/** 提取文本的实义词素：CJK 连续段的滑动二元组 + 长度≥4 的英文词（小写）。 */
function significantTokens(text) {
  const tokens = new Set()
  for (const match of String(text ?? '').matchAll(/[一-鿿]+/g)) {
    const run = match[0]
    for (let index = 0; index + 2 <= run.length; index += 1) {
      tokens.add(run.slice(index, index + 2))
    }
    if (run.length === 1) tokens.add(run)
  }
  for (const match of String(text ?? '').matchAll(/[A-Za-z][A-Za-z0-9_-]{3,}/g)) {
    tokens.add(match[0].toLowerCase())
  }
  return tokens
}

/**
 * 原指令词素在报告中的覆盖率。分母是指令的词素数——报告里的过程细节
 * 不会稀释覆盖率，只有"指令说的事在报告里根本不出现"才会拉低它。
 */
export function coverageRatio(instruction, reportText) {
  const tokens = significantTokens(instruction)
  if (tokens.size === 0) return 1
  const report = String(reportText ?? '').toLowerCase()
  let covered = 0
  for (const token of tokens) {
    if (report.includes(token)) covered += 1
  }
  return covered / tokens.size
}

/**
 * 目标偷换判定：指令词素足够多（随口指令不参与）而覆盖率低于阈值。
 * 阈值保守（默认 0.1 量级），错杀代价高于漏放——轻度漂移仍由
 * plan-carry 的目标携带块负责提醒，机械门只抓"完全不是一回事"。
 */
export function detectDistortion({ instruction, reportText, minCoverage }) {
  const tokens = significantTokens(instruction)
  if (tokens.size < 8) return false
  return coverageRatio(instruction, reportText) < (minCoverage ?? 0.1)
}

/** 筛出算"验证执行"的记录：命令里带 test/check/lint/build 类词。 */
export function verificationExecs(execs) {
  return (execs ?? []).filter(exec => VERIFICATION_WORD_RE.test(exec.command))
}
