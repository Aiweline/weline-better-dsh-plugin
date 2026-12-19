/**
 * 更新检测与拉取的纯逻辑——零宿主依赖，fixture 仓离线可测。
 *
 * 职责边界：这里只做"查不查、说不说、怎么拉"的决策与执行；
 * 何时触发扫描、向哪个会话注入提示，是宿主 index.mjs 的事。
 *
 * 设计约束（从面板报错现场反推）：
 *   - 网络操作必须可数：一次检查最多一次 fetch，拉取后的复查走 fast 通道不再 fetch。
 *   - 失败是数据不是异常：所有函数 resolve 结果对象，错误以字符串字段呈现。
 *   - 通知决策幂等：同一版本同一会话只提示一次，避免每次 step 轰炸。
 */
import { execFile } from 'node:child_process'

/**
 * 在指定仓目录跑一条 git 命令。目录由调用方注入——纯逻辑不假定自己是谁。
 * @param {string} dir 仓目录（绝对路径）。
 * @param {string[]} args git 参数。
 * @param {number} timeoutMs 超时。
 * @returns {Promise<{code:number, stdout:string, stderr:string, spawnError:string}>}
 */
export function runGitIn(dir, args, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : 1)
      const spawnError = error !== null && typeof error.code !== 'number' ? String(error.code ?? error.message) : ''
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), spawnError })
    })
  })
}

/**
 * 探测仓相对远端的版本状态。
 *
 * @param {string} dir 仓目录。
 * @param {{fetch?: boolean, build?: string}} [options]
 *   fetch=false 时完全不碰网络：本地 refs 已经能给出 落后/领先 计数——
 *   这是拉取后复查的通道，把整个 POST 链路的网络往返从三次减到一次。
 * @returns {Promise<object>} 版本状态对象；失败字段以字符串呈现，绝不 throw。
 */
export async function probeUpdateRepo(dir, options = {}) {
  const doFetch = options.fetch !== false
  const state = {
    dir, build: typeof options.build === 'string' ? options.build : '',
    isRepo: false, remote: '', branch: '', current: '', latest: '',
    behind: 0, ahead: 0, dirty: false, latestTag: '', nearestTag: '', error: '',
  }
  const inside = await runGitIn(dir, ['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    state.error = inside.spawnError === 'ENOENT' ? 'git executable not found' : 'not a git repository'
    return state
  }
  state.isRepo = true
  const remote = await runGitIn(dir, ['remote', 'get-url', 'origin'])
  state.remote = remote.code === 0 ? remote.stdout.trim() : ''
  if (doFetch) {
    const fetched = await runGitIn(dir, ['fetch', '--tags', '--quiet', 'origin'], 60_000)
    if (fetched.code !== 0) {
      // stderr 为空也要报——超时被杀时 stderr 常常为空，静默跳过会让面板显示"无错误但没数据"。
      const detail = fetched.stderr.trim().length > 0 ? fetched.stderr.trim().slice(0, 200) : `git fetch exited ${fetched.code}${fetched.spawnError ? ` (${fetched.spawnError})` : ''}`
      state.error = `fetch failed: ${detail}`
    }
  }
  const branch = await runGitIn(dir, ['symbolic-ref', '--short', 'HEAD'])
  state.branch = branch.code === 0 ? branch.stdout.trim() : ''
  const head = await runGitIn(dir, ['rev-parse', 'HEAD'])
  state.current = head.code === 0 ? head.stdout.trim() : ''
  let target = state.branch || 'main'
  const headRef = await runGitIn(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (headRef.code === 0) target = headRef.stdout.trim().replace(/^origin\//u, '')
  const remoteHead = await runGitIn(dir, ['rev-parse', `origin/${target}`])
  state.latest = remoteHead.code === 0 ? remoteHead.stdout.trim() : ''
  if (state.latest !== '') {
    const behind = await runGitIn(dir, ['rev-list', '--count', `HEAD..origin/${target}`])
    state.behind = behind.code === 0 ? Number(behind.stdout.trim()) || 0 : 0
    const ahead = await runGitIn(dir, ['rev-list', '--count', `origin/${target}..HEAD`])
    state.ahead = ahead.code === 0 ? Number(ahead.stdout.trim()) || 0 : 0
  }
  const status = await runGitIn(dir, ['status', '--porcelain'])
  state.dirty = status.code === 0 && status.stdout.trim().length > 0
  if (doFetch) {
    const tags = await runGitIn(dir, ['tag', '--sort=-creatordate'])
    state.latestTag = tags.code === 0 ? (tags.stdout.trim().split('\n')[0] ?? '') : ''
    const describe = await runGitIn(dir, ['describe', '--tags', '--always'])
    state.nearestTag = describe.code === 0 ? describe.stdout.trim() : ''
  }
  return state
}

/**
 * fast-forward 拉取一个仓。只拉取——前置条件（干净、落后、不领先）由调用方判定，
 * 这里不重复检查，保持单一职责。
 * @param {string} dir 仓目录。
 * @returns {Promise<{ok:boolean, output:string, error:string}>}
 */
export async function pullUpdateRepo(dir) {
  const pulled = await runGitIn(dir, ['pull', '--ff-only'], 120_000)
  const output = `${pulled.stdout}${pulled.stderr}`.slice(0, 2000)
  return {
    ok: pulled.code === 0,
    output,
    error: pulled.code === 0 ? '' : (pulled.stderr.trim() || pulled.stdout.trim() || `git pull exited ${pulled.code}`).slice(0, 400),
  }
}

/**
 * 节流决策：现在该不该发起一次后台检查。
 * 时钟回拨（lastCheck 在未来）宁可多查也不漏查——漏查意味着用户永远不知道有新版。
 * @param {{lastCheck:number|undefined, now:number, intervalMs:number}} input
 * @returns {boolean}
 */
export function decideScan({ lastCheck, now, intervalMs }) {
  if (lastCheck === undefined || !Number.isFinite(lastCheck)) return true
  if (lastCheck > now) return true
  return now - lastCheck >= intervalMs
}

/**
 * 通知决策：这次检查结果要不要向用户提示。
 * fetch 失败（latest 为空）必须静默——失败不是新闻，凭旧 behind 计数提示是误导。
 * @param {{behind:number, latest:string, notifiedSha:string|undefined}} input
 * @returns {boolean}
 */
export function decideNotice({ behind, latest, notifiedSha }) {
  if (typeof latest !== 'string' || latest.length === 0) return false
  if (behind <= 0) return false
  return notifiedSha !== latest
}

/**
 * 一行中文提示文本：落后数、版本号前缀、去哪点更新。不夸大不催促。
 * @param {{behind:number, latest:string}} input
 * @returns {string}
 */
export function formatUpdateNotice({ behind, latest }) {
  const short = String(latest).slice(0, 7)
  return `插件 weline-better-dsh 有新版可更新（落后 ${behind} 个提交，最新 ${short}）——设置 → Weline Better DSH → 版本更新 → 立即更新，更新后重启 DSH 生效。`
}
