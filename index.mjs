/**
 * weline-better-dsh — engineer-grade guardrails for an AI agent working in a project.
 *
 * A local profile plugin with no npm dependencies (Node builtins only). The profile
 * mounts it by relative path (`name: "./weline-better-dsh.mjs"`), so it needs no
 * package, no lockfile entry and no install step.
 *
 * Four gates, all enforced at `tools/pre-execute` so waste is prevented rather than
 * narrated afterwards. A denial is the only feedback this plugin emits, which keeps
 * zero tokens in the session history.
 *
 *   1. identity  — the project must declare who the agent is before any write.
 *   2. experts   — a declared expert list must exist; missing expertise is escalated
 *                  to the user instead of being improvised.
 *   3. plan      — understanding stated, steps written, exactly one step in progress.
 *   4. lock      — a file must be LOCKed for this session before it is modified.
 *
 * Alongside the gates it keeps two stores in the project, under `.dsh/routes/`:
 *
 *   route.yml   — requirements already solved, with the steps and pitfalls that
 *                 worked, so a similar requirement is replayed instead of
 *                 re-explored. Matching is measured, not guessed; see
 *                 {@link ROUTE_MATCH_MIN} for why it never auto-follows.
 *   digest.json — one summary per touched file, bound to the content hash it
 *                 describes, so reading a known file is cheap and a changed file's
 *                 summary is provably out of date rather than quietly wrong.
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canon, sameProject, shortId, truncate, createSharedStore, formatAwareness } from './presence.mjs'
import { stripHeredocBodies, scanWriteTargets, organizePromptParts, formatPlanCarry, decidePlanInjection, isStalledHandoff } from './promptorg.mjs'
import { parseExecutions, extractClaims, auditClaims, detectDistortion } from './veritas.mjs'
import { probeUpdateRepo, pullUpdateRepo, decideScan, decideNotice, formatUpdateNotice } from './updatecheck.mjs'

/**
 * The schema library DSH ships with, loaded from the running bundle.
 *
 * `schemastery` is what `dsh-settings` expects from `Config`: its `describe()`
 * calls `new z(schema.toJSON())`, so a hand-built look-alike cannot pass. The
 * profile deliberately has no `node_modules`, so the package is resolved from
 * the app bundle that is already executing this plugin. A missing library keeps
 * the plugin working with the built-in defaults instead of failing to load.
 */
const z = await (async () => {
  const candidates = [
    join(process.resourcesPath ?? '', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
    join(process.resourcesPath ?? '', 'dsh', 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs'),
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const module = await import(pathToFileURL(candidate).href)
      if (typeof module.default?.object === 'function') return module.default
    } catch {
      // Try the next layout; the plugin still runs without a schema.
    }
  }
  return undefined
})()

/** Project-scoped identity file, relative to the session working directory. */
const PROJECT_IDENTITY = '.dsh/identity.yml'
/** Deployment-wide fallback identity. */
const GLOBAL_IDENTITY = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'identity.yml')
/** Shared lock table, the same file `~/.dsh/bin/filelock.py` maintains. */
const LOCK_TABLE = process.env.FILE_LOCK_TABLE
  || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'file-locks.txt')
/** Cited experts, shared by every project so research is not repeated. */
const EXPERT_LIBRARY = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'experts.yml')

/**
 * Where a project's reusable routes and file digests live.
 *
 * Both are per-project: a route through `brain/service.py` is meaningless in
 * another repository, and a digest is keyed by an absolute path anyway. Keeping
 * them beside the project (rather than in `~/.dsh`) also means deleting a project
 * removes its index with it.
 */
const ROUTE_DIR = '.dsh/routes'
/** `route.yml`: solved requirements with the steps and pitfalls that worked. */
const ROUTE_FILE = 'route.yml'
/** `digest.json`: one summary per touched file, bound to the hash it describes. */
const DIGEST_FILE = 'digest.json'
/** `vocabulary.json`: terms this project used per language, mapped to a discipline. */
const VOCABULARY_FILE = 'vocabulary.json'
/** `categories.json`: the disciplines this project actually worked in, with usage counts. */
const CATEGORY_FILE = 'categories.json'
/** Shipped, editable catalogue of generic constraints distilled from other rule sets. */
const CATALOGUE_FILE = fileURLToPath(new URL('./data/categories.json', import.meta.url))
/** The directory this plugin's own files live in — the only path the update route may touch. */
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * Prompt frameworks the router may choose between, written as their slot order.
 *
 * Data, not policy: the plugin only checks that the chosen name is one of these and
 * renders its slots. It never decides a framework from the wording by itself,
 * because that decision is a judgement about the task, not a string match.
 */
const PROMPT_FRAMEWORKS = {
  RTF: 'Role | Task | Format',
  ICIO: 'Instruction | Context | Input | Output',
  'CO-STAR': 'Context | Objective | Style | Tone | Audience | Response',
  CRISPE: 'Capacity+Role | Insight | Statement | Personality | Experiment',
}

/** Thinking methods, each with the one instruction that actually changes the work. */
const THINKING_METHODS = {
  CoT: 'reason one step per line, carry the intermediate result forward, then answer',
  ToT: 'list 2-3 candidate approaches, score each against the requirement, keep the best and say why the others lost',
}

/**
 * A candidate must reach this similarity to be shown at all.
 *
 * Measured, not guessed. On 8 pairs that must match and 11 that must not, cosine
 * over these features gave worst-match 0.401 / best-mismatch 0.696, i.e. the two
 * sets OVERLAP and no single cut separates them (Jaccard -0.167, containment
 * -0.196: all three overlap). So this value is only a "worth showing" floor, never
 * an "auto-follow" decision. `match` returns the full steps so the caller judges
 * whether the recorded route actually fits, and a route that keeps working earns a
 * higher `uses` count rather than a higher score.
 */
const ROUTE_MATCH_MIN = 0.5
/** Below this, do not even show the candidate. */
const ROUTE_HINT_MIN = 0.3
/** Steps a route must carry before it counts as a route rather than a note. */
const ROUTE_MIN_STEPS = 2
/** How many stale digests a single prompt may name before the rest are dropped. */
const STALE_REPORT_LIMIT = 5

/** Tools that modify the workspace. Anything absent here is never gated. */
const DEFAULT_GUARDED = [
  'bash', 'edit', 'write', 'apply_patch', 'pwsh',
  'notebook_edit', 'multi_edit', 'delete', 'move',
]

/** Tools whose arguments name exactly one file, so the lock gate can read the target. */
const DEFAULT_LOCK_TOOLS = ['edit', 'write', 'apply_patch']

/** Build identity of this file, so a stale process is visible instead of silent. */
const BUILD = '2026-12-19.2'

/** The only tool callable while the identity gate is closed. */
const IDENTITY_TOOL = 'better_dsh'

/** Read-only state document the settings panel fetches; the browser uses it document-relative. */
const STATE_ROUTE = '/weline-better-dsh/state'
/** Version-update route: GET compares with the GitHub remote, POST is the user's explicit fast-forward. */
const UPDATE_ROUTE = '/weline-better-dsh/update'

/**
 * Projects this process has seen, newest last.
 *
 * Keyed by absolute path so one project's numbers can never be shown as another's;
 * the panel picks one explicitly, and each entry is computed from that project's own
 * `.dsh/` files.
 */
const seenProjects = new Map()

/**
 * The standing contract, written as compact logic lines.
 * Every line is a rule the gates below actually enforce, so the prompt never
 * promises something the plugin would not reject.
 */
const CORE_RULES = `IDENTITY: project .dsh/identity.yml, else ~/.dsh/identity.yml. No identity -> ask the user to set one; writes are rejected until then.
EXPERTS: identity.experts[] (it also carries a ready-made library other projects share). Route the task to a listed expert yourself. If none covers it, STOP and ask the user whether to create one; never improvise missing expertise.
EXPERT-BUILD: research the web first (>=2 sources), distil capabilities + numbered procedure + failure modes, cite source URLs, then record with better_dsh(op:"expert"). An uncited expert does not count and work stays blocked.
ANALYSE: understand the instruction, then match it. DOMAINS come from that analysis, not from a glance. Put the analysis in your reply or in analysis:"..." (>= minUnderstandingChars). Declare better_dsh(op:"domain", domains:["coding"], tags:["debug","ui"]). Tags are the capability labels a later op:"match" uses, so tag what the work actually needs.
UNDERSTAND: after a requirement arrives and before any guarded tool runs, your reply must present three things to the user: your understanding of the requirement in your own words, a plain-language version a non-engineer understands (a line starting with "人话："), and the constraint points you will work under — assumptions, boundaries, risks. The plugin refuses the first write until all three appear; presenting them is part of the work, not a formality.
DOMAIN-SHIFT: a new user instruction re-opens it. If it leaves the declared domains (coding -> operations), declare the new one and get an expert that covers it before writing again.
STANDARDS: frontend, design, UI and framework backend work is not written without a recorded standard. Record the one you will hold yourself to with better_dsh(op:"standard", domains:[...], rules:[...]) before the first write; a standard with no rule does not count.
SOLID: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：开发的时候遵守solid原则，这个是死的系统规则，必须在编码的时候遵守 — every code change keeps single responsibility, open/closed, Liskov, interface segregation and dependency inversion; check all five before writing, and when a rule above would force a design that breaks one, say so before writing instead of writing it.
CODE-REVIEW: before reporting a code change done, re-read the diff and answer five things in the report: WHY (the requirement that forces this change), IMPACT (behaviour it changes + callers/configs/docs/tests that must change with it), BUG-SCAN (boundary, junk-input, error-path and regression checks actually run, with their output quoted), SOLID-CHECK (single responsibility, open/closed, Liskov, interface segregation, dependency inversion — flag any violation and fix or justify it), REQUIREMENT-FIT (does the code actually do what was asked, no more no less — name any gap). A change reported without this triage is not finished. For OOP-style languages (Python/Java/C#/TS classes), prefer class-based design with clear interfaces over procedural scripts; when a rule above would force a design that breaks SOLID, say so before writing instead of writing it.
NO-FALLBACK-HARDCODE: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：禁止兜底硬编码 — never write fallback/hardcoded values that mask a missing abstraction, config, or dependency. When a required value is absent, fail loudly or demand configuration; do not silently degrade to a default that hides the gap. This applies to magic strings, hardcoded URLs/paths/IDs, silent catch-and-continue, and default parameters that paper over missing setup. During CODE-REVIEW, BUG-SCAN must include a check for fallback hardcoding: grep the diff for default values, magic strings, and silent catch blocks that hide missing setup.
TEST-INTEGRITY: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：验证用例禁止自欺欺人 — never write fake or self-deceiving test cases just to make checks pass. After writing test cases, re-read them against the actual requirement: does each case assert the real expected behaviour, or does it only confirm what the code happens to do? If the test logic is wrong, fix the test design first, then continue development. A test that cannot fail when the requirement is violated is not a test.
DEPLOY-USER: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：操作 Weline 框架部署时必须遵守框架配置的部署用户 — identify which user the framework is configured to deploy as (weline) before running any deploy command, and never run framework commands as root directly. If the current shell is root or the deploy user is unknown, stop and confirm the deploy user first.
EVIDENCE-TRUTH: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：结论必须分三档 — verified（附命令原文 + exit code + 输出原文片段）、inferred（写明依据与缺哪一环）、unverified（明说不知道与下一步命令）；unverified 不计入完成数。数字取不到写 n/a 或 blocked，禁止估算、禁止四舍五入冒充实测、禁止用记忆或旧报告冒充本轮实测——每轮必须重新取数并记录时间。工具失败记 blocked 并附原始错误串，不用常识或行业通例顶替。
NO-DISCARD: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：禁止用 checkout/restore/clean/stash 等丢弃未提交改动——工作区可能有其他会话的在制品；确需回退先备份再动手，并在报告里说明动了什么。
COMMIT-SCOPE: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：git commit 只包含本次任务实际改动的文件，禁止 git add -A 裹挟无关改动；push 前检查 origin 独有 commit，存在他人/他会话的提交时先说明再决定 rebase 或照常推送。
NO-COPY: 死规则，写死在插件系统规则（CORE_RULES）里，不属于任何项目台账，任何项目无条件注入：禁止会话私自创建项目副本——不开 git worktree、不 clone 项目、不用 cp/rsync/ditto 把项目目录复制到别处开发；所有功能代码必须落在当前会话工作区的开发分支里，否则功能散落在影子副本中、开发分支空空如也。用户明确要求新建副本时除外（先记录 approval 再动手）。
MARKERS: plugin-level protocol, unconditional for every project. The plugin watches your replies for markers and enforces each phase. PIPELINE for any instruction that changes files: first emit <<<WBD:STAGE:split>>> — decompose the requirement into a numbered detail list, self-check it for omissions and defects, present it and wait for the user's confirmation; only after the user confirms emit <<<WBD:CONFIRM>>> on its own line, then record the confirmed plan with todo_write (atomic independent items may run in parallel; mark each completed as it finishes). On its own line write <<<WBD:STAGE:name>>> when you ENTER a work phase — use requirement, testcase, code or review (debug and deploy also have rules), or a short custom name; the plugin injects that phase's governing rules and gates writes by it: nothing may be written before a stage is declared, code/testcase writes are refused until <<<WBD:CONFIRM>>> was emitted, and the testcase stage allows only test files. Before <<<WBD:DONE>>> run <<<WBD:STAGE:accept>>>: carry the original requirement and the split list, scan the diff, and verify every detail is covered. When you believe ALL work for the user's instruction is complete — written, checked, reviewed — end the reply with a final line containing only <<<WBD:DONE>>>; the plugin verifies the evidence (a check ran after the last write, the report carries the five CODE-REVIEW labels, plan steps are done, an accept pass was declared) and only then steers you to git commit and push — a DONE without evidence is sent back. Never emit <<<WBD:DONE>>> while work remains, a check failed, or you are waiting on the user.
LOCK: before edit/write/apply_patch run filelock.py lock --owner <sessionId>; release when done. A file another owner holds is not yours to write. If another session holds it, the plugin registers it in this session waiting locks: move on to other work, recheck only when that edit step comes up, and block-wait only when nothing else can proceed without it.
LEARN: self-learning is judged by you, not by keywords — no marker list decides what counts. Whenever you judge that the user's message carries a durable constraint, a correction of your behaviour, or a standing preference — however it is phrased, including a closing criticism at the end of a long request — emit a line <<<WBD:LEARN:one short normative sentence>>> where the text is the distilled rule itself, not a copy of the message. The plugin persists every LEARN marker into the project's rules, which are injected into every later request, so a rule that only lives in the transcript is lost. Skip one-off requests and anything an existing rule already covers. When a tool call fits better, better_dsh(op:"rule") still works; do not emit both for the same rule. Praise or criticism of an approach is a pattern, not a rule: record the distilled line with better_dsh(op:"example", kind:"positive" for what worked or "negative" for what to avoid, text:"<one short line>", tags:["<domains it applies to>"]); tagged examples are injected into later requirement analysis when the declared domains match, untagged ones always are.
REPORT: the user wants the RESULT, not the process — lead with what now works (or does not), then what it means for them and what is left to do; keep the hard evidence and one plain-language line under a marker such as "人话："/"Plain:" — a reader who is not in this codebase must understand what changed and whether it worked. Verdict last.
PLAN: understand -> say the understanding -> todo_write one item per step -> keep exactly one in_progress -> mark completed when proven.`

/** Deny reasons. One short line each: shown once, as a failed call. */
const DENY_IDENTITY = 'Rejected: this project has no agent identity. Ask the user what role you should take here, then record it with better_dsh(op:"identity").'
const DENY_EXPERT = 'Rejected: no cited expert covers this project. Ask the user whether to create one, research it on the web (>=2 sources) and record capabilities + procedure + sources with better_dsh(op:"expert").'
const DENY_UNCITED = 'Rejected: the recorded experts carry no sources, so they do not count. Research the expert on the web, then re-record it with sources[] and procedure via better_dsh(op:"expert").'
const DENY_DOMAIN = 'Rejected: this instruction\'s disciplines are not settled. Declare them with better_dsh(op:"domain", domains:[...], tags:[...], framework:"...", thinking:"...") after re-reading the instruction. An expert covers a discipline when its domains[] equals it or one of its capabilities[] contains it, so check the expert list before choosing names; for a discipline no cited expert covers, research that expert on the web (>=2 sources) and record it with op:"expert" first.'
const DENY_STANDARD = 'Rejected: this discipline has no recorded standard, so there is nothing to hold the work to. Record the style/quality standard you will follow with better_dsh(op:"standard", domains:[...], rules:[...]) — sources[] if you looked one up — then retry.'
const DENY_FRAMEWORK = 'Rejected: the prompt framework and thinking method for this instruction are not chosen yet. Pick them from what the requirement actually needs — better_dsh(op:"domain", domains:[...], framework:"RTF|ICIO|CO-STAR|CRISPE", thinking:"CoT|ToT") — then retry.'
const DENY_UNDERSTANDING = 'Rejected: no understanding stated yet. Reply first with what this task needs and how you will do it, then write the steps.'
const DENY_PLAN = 'Rejected: no plan yet. Call todo_write with one item per concrete step, then retry.'
const DENY_STALLED = 'Rejected: steps are pending but none is in_progress. Set the next step in_progress, finish it, then retry.'

/** Minimum independent sources an expert must cite before it counts. */
const MIN_SOURCES = 2
/** Minimum numbered procedure steps an expert must record. */
const MIN_STEPS = 3

/**
 * The stage markers the MARKERS rule asks the assistant to emit.
 * `<<<WBD:STAGE:name>>>` opens a phase; `<<<WBD:DONE>>>` claims the work is
 * complete and lets the plugin steer the commit-and-push step.
 */
const MARKER_STAGE_RE = /<<<WBD:STAGE:([a-z][a-z0-9-]{0,31})>>>/gu
const MARKER_DONE_RE = /<<<WBD:DONE>>>/u
/**
 * `<<<WBD:CONFIRM>>>` — the assistant declares the user confirmed the split
 * detail list, opening the implementation phases. It is a claim like every
 * other marker: the write gate trusts it, the reminder text defines what must
 * have happened before it is emitted.
 */
const MARKER_CONFIRM_RE = /<<<WBD:CONFIRM>>>/u
/**
 * `<<<WBD:LEARN:text>>>` — the assistant judged a user message worth keeping
 * and distilled it into one normative sentence. The plugin persists it into
 * the project identity's rules, so learning does not depend on the model
 * remembering to call better_dsh(op:"rule").
 */
const MARKER_LEARN_RE = /<<<WBD:LEARN:([^\n>](?:[^\n]*?[^\n>])?)>>>/gu

/**
 * What the plugin injects when a stage marker appears. The marker names the
 * phase; this table carries the rule that phase must obey, so the reminder
 * lands exactly when the work it governs starts instead of as one blanket
 * preamble the model has already forgotten by the time it matters.
 */
const STAGE_REMINDERS = {
  requirement: '阶段 requirement：回顾需求——动手前先把用户原始需求复述或对齐，确认本阶段目标与验收方式。',
  split: '阶段 split：需求分解——把用户需求拆成编号细节清单，逐条做遗漏与缺陷自检（边界、错误路径、调用方、配置、测试），向用户呈现并等待确认；本阶段只分析，禁止任何写入。用户确认后先发 <<<WBD:CONFIRM>>>，再用 todo_write 记录任务清单：原子独立项可以并发，完成一个标记一个 completed，全部完成才进 code。',
  testcase: '阶段 testcase：TEST-INTEGRITY——写用例前先对照需求确认每条用例断言的是真实预期；写完复查用例逻辑，逻辑有问题先修用例设计再继续开发。',
  code: '阶段 code：回顾需求——写代码前确认需求点；写完整体检查有无 bug/缺陷、是否符合需求；遵守 SOLID，禁止兜底硬编码。',
  review: '阶段 review：CODE-REVIEW——汇报完成前重读 diff，逐项回答 WHY / IMPACT / BUG-SCAN / SOLID-CHECK / REQUIREMENT-FIT。',
  debug: '阶段 debug：链式定位：锚症状（报错原文+日志首现行+首现时间）再读码；沿链反向逐跳判「输入好输出坏？」，首分叉点即根因候选，超两层二分；窗口±60行，禁整读全扫顺读；台账记真/假/未验证，连错两次回锚；三件套（file:line+复现+观测值）齐才谈修复。',
  deploy: '阶段 deploy：DEPLOY-USER——先确认部署用户（weline）再跑框架命令，禁止 root 直跑；先整理快照再发版。',
  accept: '阶段 accept：需求验收——携带原始需求与 split 细节清单，扫描本次改动（git diff / touched 文件），逐条核对每个细节是否有对应实现并标 covered/missing；有 missing 先补再 <<<WBD:DONE>>>。',
}

/** Reminder for a stage name the table does not know: still name the phase goal. */
function stageReminder(stage) {
  return STAGE_REMINDERS[stage]
    ?? `阶段 ${stage}：先对照需求确认本阶段目标与验收方式，再开始该阶段工作。`
}

/**
 * Marker protocol state per session.
 *
 * pendingStages — stage markers seen since the last pre-step, each with the
 *   event seq that carried it; consumed (and cleared) when reminders are
 *   appended to the next step's messages.
 * remindedStages — stages already reminded for the current user instruction,
 *   so a repeated marker does not spam the same rule every step.
 * doneSeq — seq of the newest <<<WBD:DONE>>> marker, or undefined.
 * currentStage — the last stage marker seen, so gates can tell which phase
 *   the work is in instead of treating every write alike.
 * doneAttempts — how many times DONE was sent back for missing evidence;
 *   capped so a model that cannot satisfy the checks cannot loop forever.
 * finishSteered — the unverified-writes reminder was already spent for this
 *   instruction, so a turn that ends without DONE is only nudged once.
 * pushSteered — the auto commit-and-push steer was already spent for this
 *   user instruction; without it a DONE marker repeated after the steer would
 *   loop the turn forever.
 */
const markerStates = new Map()

function markerStateFor(session) {
  const key = session?.id ?? session
  let state = markerStates.get(key)
  if (state === undefined) {
    state = {
      pendingStages: new Map(), remindedStages: new Set(), doneSeq: undefined,
      currentStage: undefined, doneAttempts: 0, finishSteered: false, pushSteered: false,
    }
    markerStates.set(key, state)
  }
  return state
}

/** A new user instruction starts a fresh marker episode. */
function resetMarkerState(session) {
  markerStates.set(session?.id ?? session, {
    pendingStages: new Map(), remindedStages: new Set(), doneSeq: undefined,
    currentStage: undefined, doneAttempts: 0, finishSteered: false, pushSteered: false,
  })
}

/**
 * Split-confirm pipeline state per session.
 *
 * Unlike markerStates this survives resetMarkerState: the user's confirmation
 * reply IS a new instruction, so per-instruction state cannot carry "the user
 * already said yes" across the turn boundary. The flow resets only when a new
 * instruction is not a short confirmation — a real new requirement demands a
 * fresh split.
 *
 * splitSeen — <<<WBD:STAGE:split>>> was declared for the current task.
 * confirmed — <<<WBD:CONFIRM>>> was emitted after the user confirmed.
 */
const flowStates = new Map()

function flowStateFor(session) {
  const key = session?.id ?? session
  let flow = flowStates.get(key)
  if (flow === undefined) {
    flow = { splitSeen: false, confirmed: false }
    flowStates.set(key, flow)
  }
  return flow
}

/**
 * A short affirmative reply continues the pending split instead of starting a
 * new task. Anything longer — or any new requirement — resets the pipeline.
 */
const CONFIRM_REPLY_RE = /^[\s。，,！!？?~～]*(?:确认|可以(?:开始)?|好的?|ok(?:ay)?|yes|继续|同意|没问题|开始吧|请开始|是的?|对|嗯+|行|go ahead|proceed)[\s。，,！!？?~～]*$/iu

/** Text of one assistant/message event, or '' when it carries none. */
function assistantEventText(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/**
 * Fold one committed session event into the marker state.
 * Only assistant/message events can carry markers; everything else returns fast.
 */
function noteSessionEvent(session, event) {
  if (event?.type !== 'assistant/message') return
  const text = assistantEventText(event)
  if (!text.includes('<<<WBD:')) return
  const state = markerStateFor(session)
  let lastStage
  for (const match of text.matchAll(MARKER_STAGE_RE)) {
    const stage = match[1]
    if (!state.pendingStages.has(stage)) state.pendingStages.set(stage, event.seq)
    if (stage === 'split') flowStateFor(session).splitSeen = true
    lastStage = stage
  }
  if (MARKER_CONFIRM_RE.test(text)) flowStateFor(session).confirmed = true
  // The last marker in the message is the phase the model says it is in now;
  // earlier ones in the same reply are transitions it already announced.
  if (lastStage !== undefined) state.currentStage = lastStage
  if (MARKER_DONE_RE.test(text) && (state.doneSeq === undefined || event.seq > state.doneSeq)) {
    state.doneSeq = event.seq
  }
}

/**
 * Build the reminder messages for stages whose marker arrived since the last
 * step, skipping stages already reminded for this user instruction.
 * @returns {object[]} UserMessage-shaped objects to append to the step.
 */
function pendingStageReminders(session) {
  const state = markerStateFor(session)
  const reminders = []
  for (const stage of state.pendingStages.keys()) {
    state.pendingStages.delete(stage)
    if (state.remindedStages.has(stage)) continue
    state.remindedStages.add(stage)
    reminders.push({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: `[weline-better-dsh] ${stageReminder(stage)}` }],
      source: { kind: 'weline-better-dsh', form: 'notice' },
    })
  }
  return reminders
}

/** The steer that turns a DONE marker into the commit-and-push step. */
function commitPushSteer() {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{
      type: 'text',
      text: '[weline-better-dsh] <<<WBD:DONE>>> received: you declared the work complete. '
        + 'Now finish the delivery: inspect `git status`, stage the intended changes, '
        + '`git commit` with a concise message, and `git push` to the current branch\'s upstream. '
        + 'If the working directory is not a git repository, has no remote, or there is nothing to commit, '
        + 'skip silently and just confirm done. Report the commit hash and push result.',
    }],
    source: { kind: 'weline-better-dsh', form: 'notice' },
  }
}

/** Every rule text one assistant reply distilled into LEARN markers. */
function learnedRulesIn(text) {
  if (typeof text !== 'string' || !text.includes('<<<WBD:LEARN:')) return []
  const rules = []
  for (const match of text.matchAll(MARKER_LEARN_RE)) {
    const rule = match[1].trim()
    if (rule.length > 0 && rule.length <= 400) rules.push(rule)
  }
  return rules
}

/**
 * Persist one AI-distilled rule into the project's identity rules.
 *
 * The judgement already happened — the model emitted the marker — so this is
 * mechanical: dedupe against the project file's own rules (never the global
 * fallback, which must not be copied down), then append via writeIdentity.
 * Learning is best-effort: a missing cwd, a broken file or a duplicate must
 * never break the session, so every failure path returns false quietly.
 * @returns {boolean} true when a new rule was written.
 */
function persistLearnedRule(session, rule) {
  const cwd = session?.header?.cwd
  const target = projectIdentityPath(cwd)
  if (target === undefined || typeof rule !== 'string') return false
  const text = rule.trim()
  if (text.length === 0 || text.length > 400) return false
  try {
    let current = []
    if (existsSync(target)) {
      const parsed = parseIdentity(readFileSync(target, 'utf8'))
      current = strings(parsed?.rules)
    }
    const seen = current.some(existing => existing === text
      || (text.length >= 8 && existing.length >= 8 && (existing.includes(text) || text.includes(existing))))
    if (seen) return false
    writeIdentity(cwd, { rules: [...current, text] })
    return true
  } catch {
    return false
  }
}

/**
 * The five labels CODE-REVIEW demands in the report. DONE is only believed
 * when the last reply actually carries them — a report without the triage is
 * a claim, not a review.
 */
const TRIAGE_MARKERS = ['why', 'impact', 'bug-scan', 'solid-check', 'requirement-fit']

/** How many times DONE may be sent back for missing evidence before fail-open. */
const MAX_DONE_CORRECTIONS = 2

/**
 * Which write targets the declared stage allows.
 *
 * The stage flag is the phase contract: `requirement` is analysis, so nothing
 * may be written; `testcase` may only touch test files (TEST_FILE_PATTERN);
 * `code`, `review` and custom stages may write anything — review legitimately
 * needs fix-up writes, and an unknown stage must not deadlock the session.
 * `split` is analysis too. `code` and `testcase` additionally require the
 * split-confirm pipeline to be open (<<<WBD:CONFIRM>>> seen): the requirement
 * must be decomposed, self-checked and confirmed by the user before any
 * implementation write. Review/debug/deploy and custom stages stay open —
 * they run after the pipeline or must never deadlock the session.
 * @param stage currentStage from the marker state, undefined when none seen.
 * @param paths canonical write targets about to be modified.
 * @param confirmed flowStateFor(session).confirmed — <<<WBD:CONFIRM>>> seen.
 * @returns {{ ok: boolean, reason?: string }}
 */
function stageWriteAllowed(stage, paths, confirmed) {
  if (stage === 'requirement' || stage === 'split') {
    return {
      ok: false,
      reason: `Rejected: stage "${stage}" is analysis only — nothing may be written. `
        + 'Present the requirement/decomposition to the user first; writes belong to a later phase.',
    }
  }
  if (stage === undefined) {
    return {
      ok: false,
      reason: `Rejected: no work stage declared yet (current: ${stage ?? 'none'}). `
        + 'Writes belong to a phase: emit <<<WBD:STAGE:split>>> first to decompose the '
        + 'requirement into a confirmed detail list, <<<WBD:STAGE:testcase>>> for test '
        + 'files or <<<WBD:STAGE:code>>> for implementation on its own line, then retry '
        + 'the same call.',
    }
  }
  if (stage === 'testcase') {
    const offender = paths.find(path => !TEST_FILE_PATTERN.test(String(path)))
    if (offender !== undefined) {
      return {
        ok: false,
        reason: `Rejected: stage "testcase" allows only test files; ${offender} is not one. `
          + 'Emit <<<WBD:STAGE:code>>> to leave the test phase, or write the test file instead.',
      }
    }
  }
  if ((stage === 'code' || stage === 'testcase') && confirmed !== true) {
    return {
      ok: false,
      reason: 'Rejected: the split-confirm pipeline is closed (no <<<WBD:CONFIRM>>> yet). '
        + 'First emit <<<WBD:STAGE:split>>> on its own line, decompose the requirement into a '
        + 'numbered detail list, self-check it for omissions and defects, and present it to '
        + 'the user. Only after the user confirms, emit <<<WBD:CONFIRM>>> on its own line, '
        + 'record the plan with todo_write, then retry this write.',
    }
  }
  return { ok: true }
}

/**
 * Which CODE-REVIEW labels the report is missing, compared lowercase.
 * @param report last assistant text.
 * @returns missing marker names; empty when the triage is present.
 */
function missingTriageMarkers(report) {
  const text = String(report ?? '').toLowerCase()
  return TRIAGE_MARKERS.filter(marker => !text.includes(marker))
}

/** The steer that sends a premature DONE back with its missing evidence named. */
function doneCorrectionSteer(gaps) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{
      type: 'text',
      text: '[weline-better-dsh] <<<WBD:DONE>>> rejected — evidence missing: '
        + `${gaps.join('; ')}. Do not commit yet: close each gap (re-run the check, write the `
        + 'five-part review triage, finish the plan steps), then emit <<<WBD:DONE>>> again.',
    }],
    source: { kind: 'weline-better-dsh', form: 'notice' },
  }
}

/** The one-time nudge for a turn that ends with writes no check ever verified. */
function unverifiedFinishSteer() {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{
      type: 'text',
      text: '[weline-better-dsh] this turn ends with files written after the last check command. '
        + 'Run the relevant verification (test / lint / build / node --check) and quote its output, '
        + 'or state precisely in the report why no check applies. Then end again — or emit '
        + '<<<WBD:DONE>>> if the work is truly complete.',
    }],
    source: { kind: 'weline-better-dsh', form: 'notice' },
  }
}

/**
 * Editable settings, declared as the plugin's `Config`.
 *
 * DSH renders this schema itself: `dsh-settings` reads `entry.fiber.runtime.Config`,
 * prepares a form from the fields marked `volatile`, and persists edits through
 * `configEditor` into the profile patch. That is why no settings file lives here:
 * the profile layer is the single place a user's choice is stored, and it survives
 * plugin upgrades.
 *
 * Fields are `volatile` so an edit applies without remounting the plugin; the
 * prompt text is read on the next tool call, not captured at load.
 */
const CONFIG_FIELDS = {
  requireIdentity: { label: 'Gate: require an agent identity', default: 'on' },
  requireExperts: { label: 'Gate: require a cited expert', default: 'on' },
  strongMode: { label: 'Strong mode: every new requirement must have an expert for its own discipline', default: 'on' },
  inferIntent: { label: 'Infer the intent behind the whole conversation before planning', default: 'on' },
  tdd: { label: 'Decompose into TDD steps: failing check first, then the change', default: 'on' },
  challenge: { label: 'Challenge risky or conflicting requests before acting', default: 'on' },
  askPolicy: { label: 'When a gate blocks: decide (default) or ask the user', default: 'decide' },
  requireUrls: { label: 'A change to frontend or route files must report the URLs it affects', default: 'on' },
  debugFirst: { label: 'A bug report must be diagnosed to a root cause before any write', default: 'on' },
  scopeGuard: { label: 'A write outside the project must be raised before it happens', default: 'on' },
  noCopy: { label: 'Gate: a session may not fork the project into a worktree or directory copy', default: 'on' },
  carryOver: { label: 'An interruption amends the work in flight; only an explicit stop cancels it', default: 'on' },
  archDoc: { label: 'An architecture change must update ARCHITECTURE.md with a diagram and a dated entry', default: 'on' },
  finishFix: { label: 'A change must fix what it broke and re-verify before the report', default: 'on' },
  promptEngineering: { label: 'Refine user requests into structured, verifiable prompts before acting', default: 'on' },
  requireDomain: { label: 'Gate: require the request\'s domains to be declared and covered', default: 'on' },
  requireStandards: { label: 'Gate: require a recorded standard for design and backend work', default: 'on' },
  requireFramework: { label: 'Gate: require a prompt framework and a thinking method', default: 'on' },
  standardDomains: { label: 'Disciplines that must have a recorded standard', default: ['frontend', 'design', 'ui', 'backend', 'framework'] },
  requirePlan: { label: 'Gate: require understanding and a plan', default: 'on' },
  requireUnderstand: { label: 'Gate: present understanding + plain version + constraints before work', default: 'on' },
  stageGate: { label: 'Gate: writes require a declared stage; testcase allows only test files', default: 'on' },
  verifyDone: { label: 'Gate: DONE marker needs verification + review evidence before commit', default: 'on' },
  enforceLock: { label: 'Gate: require a file lock before writing', default: 'on' },
  crossSession: { label: 'Cross-session presence, architecture notices and mail between sessions of one project', default: 'on' },
  planCarry: { label: 'Carry the objective and plan progress as a tail injection so the session cannot drift', default: 'on' },
  planCarrySteps: { label: 'Re-inject the objective every N steps even when unchanged (attention refresh)', default: 4, natural: true },
  truthAudit: { label: 'Audit DONE reports: evidence claims must match real executions, objective coverage must hold', default: 'on' },
  driftMinCoverage: { label: 'Objective-to-report coverage below which DONE counts as goal substitution (0-1)', default: 0.1 },
  updateScan: { label: 'Proactively check for plugin updates in the background and nudge the session when one exists', default: 'on' },
  updateScanHours: { label: 'Hours between background update checks (throttle)', default: 6, natural: true },
  presenceInject: { label: 'Inject who-is-doing-what awareness into the prompt when a sibling session is active', default: 'on' },
  requireDigest: { label: 'Report stale file digests in the prompt', default: 'on' },
  lockStaleHours: { label: 'A lock this old counts as left behind by an interrupted session', default: 12, natural: true },
  yieldToPlanMode: { label: 'Stand down while plan mode is active', default: 'on' },
  minUnderstandingChars: { label: 'Minimum understanding characters (0 = no limit)', default: 0, natural: true },
  plainMarker: { label: 'Plain-language marker a report must contain', default: '人话：' },
  minSources: { label: 'Sources an expert must cite to count', default: 2, natural: true },
  minProcedureSteps: { label: 'Procedure steps an expert must list to count', default: 3, natural: true },
  routeMatchMin: { label: 'Route score that counts as a close match (0-1)', default: 0.5 },
  routeHintMin: { label: 'Lowest route score still shown (0-1)', default: 0.3 },
  routeMinSteps: { label: 'Steps a route must have to be stored', default: 2, natural: true },
  tagWeight: { label: 'Share of a route score taken by capability tags (0-1)', default: 0.7 },
  staleReportLimit: { label: 'Stale digests named per prompt', default: 5, natural: true },
  maxDenialsPerTurn: { label: 'Fail open after N denials per turn', default: 3, natural: true },
  rules: { label: 'Project rules (one per entry)', default: [] },
}

/** The gate switches, spelled as strings so DSH's native form can edit them. */
const GATE_KEYS = [
  'requireIdentity', 'requireExperts', 'requireDomain', 'requireStandards', 'requireFramework',
  'requirePlan', 'requireUnderstand', 'stageGate', 'verifyDone', 'enforceLock', 'requireDigest', 'yieldToPlanMode',
  'promptEngineering',
]

/**
 * Rewrite boolean gate values to `on` / `off`.
 *
 * The fields are strings because DSH's native settings form only renders text and
 * number controls; a boolean would appear as a checkbox nobody can tick. A config
 * written by an older build (or by hand) still holds booleans, and the schema would
 * reject them before the plugin ever activated, which silently disabled every gate.
 * This runs inside the `internal/config` waterfall, i.e. before validation.
 * @param raw raw config handed to this entry.
 * @returns the same config with gate booleans spelled as strings.
 */
function coerceGates(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw
  let changed = false
  const next = { ...raw }
  for (const key of GATE_KEYS) {
    if (typeof next[key] !== 'boolean') continue
    next[key] = next[key] ? 'on' : 'off'
    changed = true
  }
  return changed ? next : raw
}

/** Build the schemastery schema, or undefined when the library is unavailable. */function buildConfigSchema(library) {
  if (library === undefined) return undefined
  const fields = {}
  for (const [key, field] of Object.entries(CONFIG_FIELDS)) {
    const base = Array.isArray(field.default)
      ? library.array(library.string())
      : field.natural === true ? library.natural() : library[typeof field.default]()
    fields[key] = base.default(field.default).description(field.label).volatile()
  }
  return library.object(fields)
}

/** Built-in defaults, used when no schema library is available. */
function defaultSettings() {
  return Object.fromEntries(Object.entries(CONFIG_FIELDS).map(([key, field]) => [key, field.default]))
}

/**
 * Unwrap one config value into a plain JS value.
 *
 * A `volatile` field is handed to the plugin as a live reference, not a scalar:
 * it exposes `.get()` and a write symbol. Reading it once at load would freeze a
 * stale value, and treating the reference itself as the value yields `[object
 * Object]`. Everything here therefore reads through `.get()` on demand.
 */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Read the loader-supplied config as settings.
 *
 * With a schema, the loader has already validated and defaulted every field, so
 * the object is complete. Without one, the raw config is used over the built-in
 * defaults. `chosen` records which keys the user actually set, so a deliberate
 * `false` is never confused with a missing value.
 */
function readSettings(raw) {
  const settings = defaultSettings()
  const supplied = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const chosen = new Set()
  for (const [key, field] of Object.entries(CONFIG_FIELDS)) {
    if (!(key in supplied)) continue
    const value = unwrap(supplied[key])
    if (value === undefined) continue
    chosen.add(key)
    if (Array.isArray(field.default)) {
      const list = unwrap(value)
      if (Array.isArray(list)) settings[key] = list.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
      continue
    }
    // Gate fields are strings so DSH's native form can edit them (it has no
    // boolean control). A config written by an older build still holds
    // booleans, so those are accepted and stored in the same spelling.
    if (typeof field.default === 'string' && typeof value === 'boolean') { settings[key] = value ? 'on' : 'off'; continue }
    if (typeof field.default === 'boolean') { if (typeof value === 'boolean') settings[key] = value; continue }
    if (typeof field.default === 'number') {
      const number = Number(value)
      if (!Number.isFinite(number)) continue
      // `natural` fields are counts and get floored; ratio fields keep their
      // fraction, otherwise 0.7 would silently become 0 and invert the weighting.
      settings[key] = field.natural === true
        ? Math.max(key === 'maxDenialsPerTurn' ? 1 : 0, Math.floor(number))
        : number
      continue
    }
    if (typeof value === 'string') settings[key] = value
  }
  return { settings, chosen }
}

/**
 * Apply defaults to the loader-supplied config and flatten it for the gates.
 *
 * `Config` already carries the defaults, so this only normalizes types and turns
 * the tool lists into sets. The prompt and deny reasons have a single source:
 * the same config a user edits on the plugin's page.
 */
function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const strings = (value) => {
    const list = unwrap(value)
    return Array.isArray(list) ? list.filter(item => typeof item === 'string' && item.length > 0) : []
  }
  const { settings } = readSettings(config)
  /**
   * Read one gate switch.
   *
   * Gates are stored as the strings `on` / `off` because DSH's native settings form
   * only renders text and number controls; a boolean field would appear as a
   * checkbox nobody can tick. Boolean input is still accepted so a profile written
   * by an older build keeps working.
   * @param value raw setting value.
   * @returns whether the gate is active.
   */
  const flag = (value) => {
    const text = String(unwrap(value) ?? '').trim().toLowerCase()
    if (text.length === 0) return true
    return ['on', 'true', '1', 'yes', 'enabled'].includes(text)
  }
  const count = (value, fallback, minimum) => {
    const number = Number(unwrap(value))
    return Number.isFinite(number) ? Math.max(minimum, Math.floor(number)) : fallback
  }
  /** A 0-1 share, clamped so a hand-edited config cannot invert a threshold. */
  const ratio = (value, fallback) => {
    const number = Number(unwrap(value))
    if (!Number.isFinite(number)) return fallback
    return Math.min(1, Math.max(0, number))
  }
  return {
    guarded: new Set(strings(config.guardedTools).length > 0 ? strings(config.guardedTools) : DEFAULT_GUARDED),
    lockTools: new Set(strings(config.lockTools).length > 0 ? strings(config.lockTools) : DEFAULT_LOCK_TOOLS),
    allowTools: new Set(strings(config.allowTools)),
    // Wording is not a setting: one wording per gate keeps the prompt and the
    // refusals honest, and a tunable string nobody edits is just misconfiguration.
    prompt: CORE_RULES,
    deny: {
      identity: DENY_IDENTITY,
      expert: DENY_EXPERT,
      uncited: DENY_UNCITED,
      domain: DENY_DOMAIN,
      standard: DENY_STANDARD,
      framework: DENY_FRAMEWORK,
      understanding: DENY_UNDERSTANDING,
      plan: DENY_PLAN,
      stalled: DENY_STALLED,
    },
    settings,
    rules: settings.rules,
    requireIdentity: flag(settings.requireIdentity),
    requireExperts: flag(settings.requireExperts),
    strongMode: flag(settings.strongMode),
    inferIntent: flag(settings.inferIntent),
    tdd: flag(settings.tdd),
    challenge: flag(settings.challenge),
    // Shown as one switch in the panel: ON means "decide it yourself", OFF means "stop
    // and ask". The strings 'decide'/'ask' are accepted too, for a hand-edited profile.
    requireUrls: flag(settings.requireUrls),
    debugFirst: flag(settings.debugFirst),
    scopeGuard: flag(settings.scopeGuard),
    noCopy: flag(settings.noCopy),
    carryOver: flag(settings.carryOver),
    archDoc: flag(settings.archDoc),
    finishFix: flag(settings.finishFix),
    promptEngineering: flag(settings.promptEngineering),
    askPolicy: ['ask', 'off', 'false'].includes(String(settings.askPolicy ?? 'decide').toLowerCase()) ? 'ask' : 'decide',
    requireDomain: flag(settings.requireDomain),
    requireStandards: flag(settings.requireStandards),
    requireFramework: flag(settings.requireFramework),
    standardDomains: new Set(strings(settings.standardDomains).map(item => item.toLowerCase())),
    requirePlan: flag(settings.requirePlan),
    requireUnderstand: flag(settings.requireUnderstand),
    stageGate: flag(settings.stageGate),
    verifyDone: flag(settings.verifyDone),
    enforceLock: flag(settings.enforceLock),
    crossSession: flag(settings.crossSession),
    planCarry: flag(settings.planCarry),
    planCarrySteps: count(settings.planCarrySteps, 4, 0),
    truthAudit: flag(settings.truthAudit),
    driftMinCoverage: ratio(settings.driftMinCoverage, 0.1),
    updateScan: flag(settings.updateScan),
    updateScanHours: count(settings.updateScanHours, 6, 1),
    presenceInject: flag(settings.presenceInject),
    requireDigest: flag(settings.requireDigest),
    lockStaleHours: count(settings.lockStaleHours, 12, 1),
    minUnderstandingChars: count(settings.minUnderstandingChars, 0, 0),
    plainMarker: typeof settings.plainMarker === 'string' && settings.plainMarker.length > 0 ? settings.plainMarker : '人话：',
    maxDenialsPerTurn: count(settings.maxDenialsPerTurn, 3, 1),
    // Tunables that change what the plugin accepts, not how it reads.
    minSources: count(settings.minSources, MIN_SOURCES, 1),
    minProcedureSteps: count(settings.minProcedureSteps, MIN_STEPS, 1),
    routeMatchMin: ratio(settings.routeMatchMin, ROUTE_MATCH_MIN),
    routeHintMin: ratio(settings.routeHintMin, ROUTE_HINT_MIN),
    routeMinSteps: count(settings.routeMinSteps, ROUTE_MIN_STEPS, 1),
    tagWeight: ratio(settings.tagWeight, 0.7),
    staleReportLimit: count(settings.staleReportLimit, STALE_REPORT_LIMIT, 0),
    yieldToPlanMode: flag(settings.yieldToPlanMode),
  }
}

/**
 * Parse an identity file. JSON is a subset of YAML, so the file we write parses in
 * any YAML reader; the block fallback keeps a hand-edited YAML file usable,
 * including the nested shape an expert list needs (`- name:` with sub-lists).
 * Supports exactly what this plugin stores: scalars, lists, and lists of maps.
 * @param {string} text raw file contents.
 */
function parseIdentity(text) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('{')) {
    try {
      const value = JSON.parse(trimmed)
      return value !== null && typeof value === 'object' ? value : undefined
    } catch {
      return undefined
    }
  }
  const out = {}
  /** The top-level key owning the bullets being collected (`rules:`, `experts:`). */
  let listKey
  /** Indent of that list's own bullets; undefined until its first bullet opens it. */
  let listIndent
  /** The bullet map being filled inside that list (`- name: ...`). */
  let item
  /** The sub-key inside `item` whose bullets are being collected. */
  let itemKey
  const unquote = value => value.replace(/^["']|["']$/gu, '')
  // A mapping needs whitespace after the colon, so `https://x` stays a plain scalar.
  const asPair = body => /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/u.exec(body)
  for (const line of text.split('\n')) {
    const bare = line.replace(/(?:^|\s)#.*$/u, '').trimEnd()
    if (bare.trim().length === 0) continue
    const indent = bare.length - bare.trimStart().length
    const body = bare.trim()
    const bullet = /^-\s*(.*)$/u.exec(body)
    if (bullet !== null) {
      if (listKey === undefined) continue
      out[listKey] ??= []
      if (listIndent === undefined) listIndent = indent
      if (indent > listIndent) {
        // A bullet indented under the open sub-key belongs to that sub-list.
        if (item === undefined || itemKey === undefined) continue
        const entry = unquote(bullet[1].trim())
        if (entry.length > 0) item[itemKey].push(entry)
        continue
      }
      if (indent < listIndent) {
        // Shallower than the opened list: this list has ended.
        listKey = undefined
        listIndent = undefined
        item = undefined
        itemKey = undefined
        continue
      }
      const inline = bullet[1].trim()
      const pair = asPair(inline)
      if (pair !== null) {
        // A map bullet: start a new item and open a sub-list for a bare key.
        item = { [pair[1]]: unquote((pair[2] ?? '').trim()) }
        itemKey = (pair[2] ?? '').trim().length === 0 ? pair[1] : undefined
        if (itemKey !== undefined) item[itemKey] = []
        out[listKey].push(item)
      } else if (inline.length > 0) {
        out[listKey].push(unquote(inline))
        item = undefined
        itemKey = undefined
      }
      continue
    }
    const pair = asPair(body)
    if (pair === null) continue
    const value = (pair[2] ?? '').trim()
    if (indent > 0) {
      // Nested under the current bullet map.
      if (item === undefined) continue
      if (value.length === 0) {
        itemKey = pair[1]
        item[itemKey] = []
      } else {
        item[pair[1]] = unquote(value)
        itemKey = undefined
      }
      continue
    }
    item = undefined
    itemKey = undefined
    listIndent = undefined
    if (value.length === 0) {
      listKey = pair[1]
      out[listKey] ??= []
    } else {
      listKey = undefined
      out[pair[1]] = unquote(value)
    }
  }
  return out
}

/**
 * Locate this project's identity: the project file wins, the global one is the
 * "already configured general identity" fallback.
 * @param {string | undefined} cwd session working directory.
 */
function readIdentity(cwd) {
  const candidates = []
  if (typeof cwd === 'string' && isAbsolute(cwd)) candidates.push({ path: join(cwd, PROJECT_IDENTITY), scope: 'project' })
  candidates.push({ path: GLOBAL_IDENTITY, scope: 'global' })
  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue
    let parsed
    try {
      parsed = parseIdentity(readFileSync(candidate.path, 'utf8'))
    } catch {
      continue
    }
    if (parsed === undefined) continue
    const identity = typeof parsed.identity === 'string' ? parsed.identity.trim() : ''
    // Experts recorded for this project live under .weline-better-dsh/; the identity
    // file stays the fallback so an older project keeps working.
    const localExperts = join(dirname(candidate.path), '..', PROJECT_EXPERTS)
    let experts = normalizeExperts(parsed.experts)
    try {
      if (existsSync(localExperts)) {
        const local = parseIdentity(readFileSync(localExperts, 'utf8'))
        const merged = [...experts, ...normalizeExperts(local?.experts)]
        const seen = new Set()
        experts = merged.filter(entry => (seen.has(entry.name) ? false : (seen.add(entry.name), true)))
      }
    } catch {
      /* a broken local file must not hide the identity file */
    }
    // An expert-only file is a real state: an expert can be recorded before the
    // identity is decided. Only a file with neither is treated as absent.
    if (identity.length === 0 && experts.length === 0) continue
    const rules = strings(parsed.rules)
    const standards = normalizeStandards(parsed.standards)
    return { path: candidate.path, scope: candidate.scope, identity, experts, rules, standards }
  }
  return undefined
}

/** Trim a list of strings, dropping empties and non-strings. */
function strings(value) {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
    : []
}

/* ------------------------------------------------------------------ routes */

/** The routes file for a session, or undefined when the cwd is unusable. */
function routePaths(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  const dir = join(cwd, ROUTE_DIR)
  return { dir, route: join(dir, ROUTE_FILE), digest: join(dir, DIGEST_FILE) }
}

/**
 * Reduce a requirement to the feature set routes are matched on.
 *
 * This is a bag of content words, not a model call: it must be cheap enough to
 * run on every prompt assembly and stable enough that the same requirement twice
 * scores 1.0. Words are lowercased, path-ish tokens are kept whole (they are the
 * strongest signal a route shares with a task), and CJK runs are indexed per
 * bigram because there are no spaces to split on.
 * @param {string} text requirement text.
 */
function routeFeatures(text) {
  const features = new Map()
  if (typeof text !== 'string') return features
  const lower = text.toLowerCase()
  // Paths and identifiers first: `brain/service.py` must survive as one feature.
  for (const match of lower.matchAll(/[\w./-]*[/._][\w./-]*/gu)) {
    const token = match[0].replace(/^[./-]+|[./-]+$/gu, '')
    if (token.length < 3) continue
    features.set(token, (features.get(token) ?? 0) + 2)
  }
  for (const match of lower.matchAll(/[a-z0-9]+/gu)) {
    const token = match[0]
    if (token.length < 2) continue
    if (STOPWORDS.has(token)) continue
    features.set(token, (features.get(token) ?? 0) + 1)
  }
  // CJK bigrams: `建立摘要` yields 建立/立摘/摘要.
  const cjk = lower.replace(/[^\u3400-\u9fff]+/gu, ' ')
  for (const run of cjk.split(/\s+/u)) {
    if (run.length < 2) continue
    for (let index = 0; index + 2 <= run.length; index += 1) {
      const gram = run.slice(index, index + 2)
      features.set(gram, (features.get(gram) ?? 0) + 1)
    }
  }
  return features
}

/** Words that say nothing about which route applies. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'then', 'than', 'from', 'into', 'when', 'what',
  'how', 'why', 'its', 'it', 'is', 'are', 'was', 'be', 'to', 'of', 'in', 'on', 'at', 'as', 'by',
  'or', 'if', 'no', 'not', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'please', 'need', 'needs', 'want', 'use', 'using', 'make', 'made', 'get', 'got', 'let', 'me',
  'my', 'we', 'our', 'you', 'your', 'all', 'any', 'some', 'one', 'two', 'also', 'just', 'only',
])

/**
 * Cosine similarity of two feature maps, in [0, 1].
 *
 * Cosine rather than Jaccard: a long, detailed requirement should still match a
 * short route summary of the same work, and Jaccard punishes the length gap.
 */
function similarity(left, right) {
  if (left.size === 0 || right.size === 0) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (const weight of left.values()) leftNorm += weight * weight
  for (const [feature, weight] of right) {
    rightNorm += weight * weight
    const shared = left.get(feature)
    if (shared !== undefined) dot += shared * weight
  }
  if (dot === 0) return 0
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

/** Read the project's routes; an unreadable file is treated as empty. */
function readRoutes(cwd) {
  const paths = routePaths(cwd)
  if (paths === undefined || !existsSync(paths.route)) return []
  let parsed
  try {
    parsed = JSON.parse(readFileSync(paths.route, 'utf8'))
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.routes) ? parsed.routes : []
  return list.flatMap(entry => {
    if (entry === null || typeof entry !== 'object') return []
    const requirement = typeof entry.requirement === 'string' ? entry.requirement.trim() : ''
    const steps = strings(entry.steps)
    if (requirement.length === 0 || steps.length < ROUTE_MIN_STEPS) return []
    return [{
      requirement,
      steps,
      pitfalls: strings(entry.pitfalls),
      files: strings(entry.files),
      tags: normalizeTags(entry.tags),
      uses: Number.isFinite(Number(entry.uses)) ? Math.max(0, Math.floor(Number(entry.uses))) : 0,
      recordedAt: typeof entry.recordedAt === 'string' ? entry.recordedAt : '',
    }]
  })
}

/** Persist the route list atomically, so a crash cannot truncate the index. */
function writeRoutes(cwd, routes) {
  const paths = routePaths(cwd)
  if (paths === undefined) throw new Error('this session has no absolute working directory')
  mkdirSync(paths.dir, { recursive: true })
  const temporary = `${paths.route}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ routes }, null, 2)}\n`, 'utf8')
  renameSync(temporary, paths.route)
  return paths.route
}

/**
 * Record a route, replacing any earlier route for the same requirement.
 *
 * The requirement text is the identity: re-recording the same task updates its
 * steps instead of growing a near-duplicate that would split future matches.
 */
function recordRoute(cwd, entry) {
  const routes = readRoutes(cwd)
  const kept = routes.filter(route => route.requirement !== entry.requirement)
  const previous = routes.find(route => route.requirement === entry.requirement)
  const next = [...kept, {
    requirement: entry.requirement,
    steps: entry.steps,
    pitfalls: entry.pitfalls,
    files: entry.files,
    // Tags survive a re-record unless the caller supplies new ones: the capability
    // a job needed does not change because its steps were corrected.
    tags: entry.tags !== undefined && entry.tags.length > 0 ? entry.tags : (previous?.tags ?? []),
    uses: previous?.uses ?? 0,
    recordedAt: new Date().toISOString(),
  }].sort((left, right) => (left.recordedAt < right.recordedAt ? 1 : -1))
  return { path: writeRoutes(cwd, next), routes: next }
}

/**
 * Rank the stored routes against a requirement.
 *
 * Returns every route that clears {@link ROUTE_HINT_MIN}, best first, so the
 * caller can decide whether a hit is strong enough to follow or only worth
 * mentioning. `score` is reproducible: the same pair of strings always scores the
 * same, and the caller can verify a claimed match.
 */
function matchRoutes(cwd, requirement, tags, tuning) {
  const wanted = routeFeatures(requirement)
  const wantedTags = normalizeTags(tags)
  const hintMin = tuning?.hintMin ?? ROUTE_HINT_MIN
  const weight = tuning?.tagWeight ?? 0.7
  return readRoutes(cwd)
    .map(route => {
      const text = similarity(wanted, routeFeatures(route.requirement))
      const shared = tagOverlap(wantedTags, route.tags ?? [])
      // With tags the score is half wording, half capability match: a route that
      // needed the same capabilities outranks a route that merely reads alike.
      // Without tags nothing changes, so an old index keeps its old behaviour.
      const score = wantedTags.length === 0 ? text : (1 - weight) * text + weight * shared
      return { route, text, shared, score }
    })
    .filter(hit => hit.score >= hintMin)
    .sort((left, right) => right.score - left.score)
}

/* ----------------------------------------------------------------- digests */

/**
 * Read the digest index: absolute path -> { summary, hash, size, mtimeMs }.
 * @param {string} cwd session working directory.
 */
function readDigests(cwd) {
  const paths = routePaths(cwd)
  if (paths === undefined || !existsSync(paths.digest)) return { paths, entries: {} }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(paths.digest, 'utf8'))
  } catch {
    return { paths, entries: {} }
  }
  const raw = parsed?.files !== null && typeof parsed?.files === 'object' ? parsed.files : {}
  const entries = {}
  for (const [path, value] of Object.entries(raw)) {
    if (value === null || typeof value !== 'object') continue
    const summary = typeof value.summary === 'string' ? value.summary.trim() : ''
    if (summary.length === 0) continue
    entries[path] = {
      summary,
      hash: typeof value.hash === 'string' ? value.hash : '',
      size: Number.isFinite(Number(value.size)) ? Number(value.size) : -1,
      recordedAt: typeof value.recordedAt === 'string' ? value.recordedAt : '',
    }
  }
  return { paths, entries }
}

/** Persist the digest index atomically. */
function writeDigests(paths, entries) {
  if (paths === undefined) throw new Error('this session has no absolute working directory')
  mkdirSync(paths.dir, { recursive: true })
  const temporary = `${paths.digest}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ files: entries }, null, 2)}\n`, 'utf8')
  renameSync(temporary, paths.digest)
}

/** Content hash of one file, or undefined when it cannot be read. */
function fileHash(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * Whether a stored digest still describes the file on disk.
 *
 * The size check is the cheap filter; the hash decides. A missing file counts as
 * stale, which is what lets `gc` and the freshness report share one predicate.
 * @returns {{ state: 'current' | 'stale' | 'missing', hash?: string }}
 */
function digestState(path, entry) {
  if (!existsSync(path)) return { state: 'missing' }
  let size
  try {
    size = statSync(path).size
  } catch {
    return { state: 'missing' }
  }
  if (entry.size !== size) return { state: 'stale' }
  const hash = fileHash(path)
  if (hash === undefined) return { state: 'stale' }
  return { state: hash === entry.hash ? 'current' : 'stale', hash }
}

/**
 * Refresh the index for a set of files: fill in missing digests, flag stale ones.
 *
 * This never invents a summary. A file with no entry is reported as `missing` so
 * the caller writes one; a file whose hash moved is reported `stale` with its old
 * summary attached, because the model needs to see what to correct rather than
 * silently losing it.
 * @param {string} cwd session working directory.
 * @param {readonly string[]} files paths, absolute or relative to the cwd.
 */
function digestReport(cwd, files) {
  const { paths, entries } = readDigests(cwd)
  const report = []
  for (const file of files) {
    const absolute = canonicalPath(isAbsolute(file) ? file : join(cwd, file))
    if (absolute === undefined) continue
    const entry = entries[absolute]
    if (entry === undefined) {
      report.push({ path: absolute, state: existsSync(absolute) ? 'missing' : 'absent', summary: '' })
      continue
    }
    const state = digestState(absolute, entry)
    report.push({ path: absolute, state: state.state, summary: entry.summary })
  }
  return { paths, entries, report }
}

/**
 * Store (or replace) one digest, binding it to the file's current hash.
 * @returns the record that was written.
 */
function writeDigest(cwd, file, summary) {
  const absolute = canonicalPath(isAbsolute(file) ? file : join(cwd, file))
  if (absolute === undefined) throw new Error('file must be a non-empty path')
  const text = typeof summary === 'string' ? summary.trim() : ''
  if (text.length === 0) throw new Error('summary is required')
  const { paths, entries } = readDigests(cwd)
  let size = -1
  try {
    size = statSync(absolute).size
  } catch {
    // A digest for a file that does not exist yet is allowed: it records intent,
    // and the first freshness check will report it as missing.
  }
  entries[absolute] = {
    summary: text,
    hash: fileHash(absolute) ?? '',
    size,
    recordedAt: new Date().toISOString(),
  }
  writeDigests(paths, entries)
  return { path: absolute, entry: entries[absolute] }
}

/**
 * Names of files whose stored digest no longer matches the file on disk.
 *
 * Deliberately cheap: it stats first and only hashes entries whose size still
 * matches, and it stops after {@link STALE_REPORT_LIMIT} so a large index cannot
 * flood the prompt. Returns one `relative — what changed` line per entry.
 */
function staleDigests(cwd) {
  const { entries } = readDigests(cwd)
  const lines = []
  for (const [path, entry] of Object.entries(entries)) {
    if (lines.length >= STALE_REPORT_LIMIT) break
    const state = digestState(path, entry)
    if (state.state === 'current') continue
    const relative = typeof cwd === 'string' && path.startsWith(cwd) ? path.slice(cwd.length + 1) : path
    lines.push(state.state === 'missing'
      ? `${relative} — deleted; run better_dsh op:"prune"`
      : `${relative} — changed since its summary`)
  }
  return lines
}

/**
 * Drop digests that no longer describe a file on disk.
 *
 * Two ways an entry goes stale beyond use: its file was deleted, or it changed so
 * often that its summary is a lie. Only the first is removed automatically here —
 * silently deleting a changed file's summary would throw away the only record of
 * what the file used to do. `stale` entries are reported instead.
 */
function pruneDigests(cwd) {
  const { paths, entries } = readDigests(cwd)
  const removed = []
  for (const [path, entry] of Object.entries(entries)) {
    if (digestState(path, entry).state !== 'missing') continue
    delete entries[path]
    removed.push(path)
  }
  if (removed.length > 0) writeDigests(paths, entries)
  return { removed, remaining: Object.keys(entries).length }
}


/**
 * Accept every expert shape this file has ever held: the original one-line string,
 * and the structured record. A bare string is a name with no evidence, which the
 * gate then refuses — so an old file cannot silently satisfy the citations rule.
 * @param {unknown} value raw `experts` entry list.
 */
function normalizeExperts(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      const name = entry.trim()
      if (name.length > 0) out.push({ name, capabilities: [], domains: [], procedure: [], sources: [], failureModes: [] })
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (name.length === 0) continue
    out.push({
      name,
      capabilities: strings(entry.capabilities),
      domains: strings(entry.domains),
      procedure: strings(entry.procedure),
      sources: strings(entry.sources),
      failureModes: strings(entry.failureModes),
    })
  }
  return out
}

/**
 * Normalize a declared domain list: trimmed, deduplicated case-insensitively,
 * capped so one call cannot flood the state.
 * @param value raw domains argument.
 * @returns ordered domain labels as declared.
 */
function normalizeDomains(value) {
  const out = []
  const seen = new Set()
  for (const item of strings(value)) {
    const label = item.trim()
    const key = label.toLowerCase()
    if (label.length === 0 || seen.has(key)) continue
    seen.add(key)
    out.push(label)
    if (out.length >= 8) break
  }
  return out
}

/**
 * Whether one expert covers one declared domain.
 *
 * Coverage is read from what the expert itself recorded: its explicit `domains`
 * list, or its capability wording. There is deliberately no domain -> expert
 * table in this file: a hardcoded map would answer for disciplines nobody
 * researched, which is the failure this gate exists to prevent.
 * @param expert a normalized expert.
 * @param domain the declared domain label.
 * @returns true when the expert claims that ground.
 */
function coversDomain(expert, domain, strict) {
  const wanted = domain.toLowerCase()
  if (expert.domains.some(item => item.toLowerCase() === wanted)) return true
  // Strong mode: only an explicit `domains[]` entry counts. A capability that merely
  // mentions the word is how "one expert covers everything" slipped through before.
  if (strict === true) return false
  return expert.capabilities.some(item => item.toLowerCase().includes(wanted))
}

/**
 * Normalize requirement tags: lowercase, deduplicated, capped.
 *
 * A tag is the discrete half of routing: text similarity over requirements was
 * measured to overlap (same-job pairs 0.401-0.801, different-job pairs up to 0.800),
 * so wording alone cannot separate "same job" from "same area". Tags can, because
 * two sessions that need the same capability name it the same way.
 * @param value raw tags argument.
 * @returns canonical tags.
 */
function normalizeTags(value) {
  return normalizeDomains(value).map(tag => tag.toLowerCase())
}

/**
 * How much two tag sets overlap, 0 when the wanted set is empty.
 * @param wanted requested tags.
 * @param stored tags recorded with a route.
 * @returns share of the requested tags the route carries.
 */
function tagOverlap(wanted, stored) {
  if (wanted.length === 0) return 0
  const have = new Set(stored)
  return wanted.filter(tag => have.has(tag)).length / wanted.length
}

/**
 * Normalize recorded standards: one entry per discipline, holding the rules the
 * work is judged by and the sources they were taken from.
 * @param value raw `standards` value from an identity file.
 * @returns normalized entries; a rule-less entry is dropped because it holds the
 * work to nothing.
 */
function normalizeStandards(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue
    const domain = typeof entry.domain === 'string' ? entry.domain.trim() : ''
    if (domain.length === 0) continue
    const rules = strings(entry.rules)
    if (rules.length === 0) continue
    out.push({ domain, rules, sources: strings(entry.sources) })
  }
  return out
}

/**
 * Normalize recorded examples: user-verified patterns worth repeating
 * (positive) or avoiding (negative). A bare string reads as positive; objects
 * carry kind, text and optional tags that scope where the example surfaces.
 * Bounded so a long-lived project cannot grow the prompt without limit.
 */
function normalizeExamples(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text.length > 0) out.push({ kind: 'positive', text })
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    if (text.length === 0) continue
    const kind = item.kind === 'negative' ? 'negative' : 'positive'
    const tags = strings(item.tags)
    out.push(tags.length > 0 ? { kind, text, tags } : { kind, text })
  }
  return out.slice(-40)
}

/**
 * The recorded standard covering one declared discipline.
 * @param standards normalized standards.
 * @param domain the declared discipline.
 * @returns the entry, or undefined when none applies.
 */
function standardFor(standards, domain) {
  const wanted = domain.toLowerCase()
  return standards.find(entry => entry.domain.toLowerCase() === wanted && entry.rules.length > 0)
}

/**
 * Flatten a catalogue entry's triggers into one alias list.
 *
 * Language is not a routing input: the session names the disciplines and tags, and
 * these aliases only let a tag or a phrase resolve to a category. Keeping one flat
 * list means a Chinese phrase and its English equivalent are equal citizens, with no
 * detection to get wrong.
 * @param value either an array of aliases or a `{ zh, en }` map from an older file.
 * @returns every alias, deduplicated.
 */
function normalizeTriggers(value) {
  if (Array.isArray(value)) return [...new Set(strings(value))]
  if (value === null || typeof value !== 'object') return []
  return [...new Set([...strings(value.zh), ...strings(value.en)])]
}

/**
 * Learn the words this project actually uses.
 *
 * A translation table in the plugin would be a guess; recording what a session
 * declared is evidence. `vocabulary.json` maps language -> term -> discipline, so a
 * Chinese phrase that hit once hits again without anything being re-typed.
 */
function readVocabulary(cwd) {
  const paths = routePaths(cwd)
  if (paths === undefined) return { aliases: {} }
  const target = join(paths.dir, VOCABULARY_FILE)
  if (!existsSync(target)) return { aliases: {} }
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    const aliases = parsed?.aliases !== null && typeof parsed?.aliases === 'object' ? parsed.aliases : {}
    // An older file keyed by language still reads: its terms are merged in.
    const legacy = Object.values(parsed ?? {}).filter(value => value !== null && typeof value === 'object')
    for (const table of legacy) for (const [term, discipline] of Object.entries(table)) {
      if (typeof discipline === 'string' && aliases[term] === undefined) aliases[term] = discipline
    }
    return { aliases }
  } catch {
    return { aliases: {} }
  }
}

/** Record one or more terms of one language against one discipline. */
function learnVocabulary(cwd, terms, discipline) {
  const paths = routePaths(cwd)
  if (paths === undefined || typeof discipline !== 'string' || discipline.length === 0) return
  const { aliases } = readVocabulary(cwd)
  for (const term of terms) {
    const key = String(term).trim().toLowerCase()
    if (key.length === 0) continue
    aliases[key] = discipline
  }
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(join(paths.dir, VOCABULARY_FILE), `${JSON.stringify({ aliases }, null, 2)}\n`, 'utf8')
}

/**
 * Suggest catalogue categories whose triggers the requirement mentions.
 *
 * A suggestion only: the router decides. Matching is on the requirement's own
 * wording and the catalogue's own trigger list, so deleting a trigger is how you
 * stop a suggestion — there is no second hidden table.
 * @param text the requirement, as the session pasted it.
 * @param catalogue the shipped catalogue.
 * @returns up to three suggestions, best first.
 */
function suggestCategories(text, catalogue, options) {
  const wanted = String(text ?? '').toLowerCase()
  if (wanted.length === 0) return []
  // Learned aliases are keyed by discipline, so one table serves every language the
  // session actually used.
  const vocabulary = options?.vocabulary ?? {}
  const rows = catalogue.categories
    .map(entry => {
      const learned = Object.entries(vocabulary.aliases ?? {})
        .filter(([, discipline]) => discipline === entry.discipline)
        .map(([term]) => term)
      const hits = [...(entry.triggers ?? []), ...learned]
        .filter(trigger => trigger.length > 1 && wanted.includes(trigger.toLowerCase()))
      return { entry, hits }
    })
    .filter(row => row.hits.length > 0)
    .sort((left, right) => right.hits.length - left.hits.length)
    .slice(0, 3)
    .map(row => ({ name: row.entry.name, kind: row.entry.kind,
      discipline: row.entry.discipline, hits: row.hits, rules: row.entry.rules }))
  return rows
}

/**
 * Whether a declared domain satisfies a discipline a matched category demands.
 * A declaration wins when it equals the discipline or contains it, so `config-ui`
 * satisfies `ui`/`frontend` and `frontend-work` satisfies `frontend`.
 * @param declared declared domain labels.
 * @param discipline the discipline the catalogue entry asks for.
 * @returns true when one declared domain covers it.
 */
function disciplineDeclared(declared, discipline) {
  const wanted = discipline.toLowerCase()
  if (wanted === 'any' || wanted.length === 0) return true
  return declared.some(domain => {
    const label = domain.toLowerCase()
    return label === wanted || label.includes(wanted)
  })
}

/**
 * Locks left behind by a session that is no longer working.
 *
 * An interrupted session keeps its rows: the table is append-only and nothing expires
 * on its own. The takeover rule is 'decide, then act' — release what is abandoned,
 * re-lock what you continue — so a dead session cannot block a live one forever.
 * @param table the lock table path.
 * @param hours an age at or above this counts as stale.
 * @param self the current session's owner id, whose own locks are not reported.
 * @returns stale locks, oldest first.
 */
function staleLocks(table, hours, self) {
  const now = Date.now()
  const out = []
  for (const [path, row] of readLocks(table)) {
    if (row.status !== 'LOCK' || row.owner === self) continue
    const at = Date.parse(row.time)
    if (!Number.isFinite(at)) continue
    const age = (now - at) / 3_600_000
    if (age >= hours) out.push({ path, owner: row.owner, hours: Math.round(age) })
  }
  return out.sort((left, right) => right.hours - left.hours)
}

/** Locks the current session still holds. */
function heldBy(table, self) {
  return [...readLocks(table)].filter(([, row]) => row.status === 'LOCK' && row.owner === self).map(([path]) => path)
}

/**
 * Record that a session is waiting on a lock someone else holds, so the wait
 * survives in the prompt instead of living only in one denial. The session
 * keeps working on other files and only comes back to this path when the
 * step that edits it is due.
 * @param {Map<string, Map<string, string>>} bySession waiting paths per session id.
 * @param {string} self the waiting session's owner id.
 * @param {string} path canonical lock-table key of the wanted file.
 * @param {string} holder the owner currently holding the lock.
 * @returns {Map<string, string>} the session's waiting map.
 */
function noteWaiting(bySession, self, path, holder) {
  let waits = bySession.get(self)
  if (waits === undefined) {
    waits = new Map()
    bySession.set(self, waits)
  }
  waits.set(path, holder)
  return waits
}

/**
 * Drop waiting entries that no longer block the session: the lock is gone,
 * or the session ended up holding it itself. Holders are refreshed in place
 * so the prompt names the current owner, not a stale one.
 * @param {string} table lock table path.
 * @param {string} self the waiting session's owner id.
 * @param {Map<string, string>} waiting path -> holder, mutated in place.
 * @returns {string[]} paths that just became available to this session.
 */
function pruneWaiting(table, self, waiting) {
  const locks = readLocks(table)
  const freed = []
  for (const path of [...waiting.keys()]) {
    const held = locks.get(path)
    if (held === undefined || held.status !== 'LOCK' || held.owner === self) {
      waiting.delete(path)
      freed.push(path)
    } else {
      waiting.set(path, held.owner)
    }
  }
  return freed
}

/**
 * The user's explicit approval for this project, if one is standing.
 *
 * The plugin cannot hear the user, so an approval has to be written down: the
 * session records the user's own words through `op:"approval"`, and the gates read
 * that record. It expires, and it never bypasses the identity or expert checks —
 * only the routing, standard, framework and plan gates, which are the ones a
 * "just do it" instruction is unlikely to satisfy.
 */
function approvalPath(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  return join(cwd, '.dsh', 'approval.json')
}

/** Read the standing approval for a project. */
function readApproval(cwd) {
  const target = approvalPath(cwd)
  if (target === undefined || !existsSync(target)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''
    if (reason.length === 0) return undefined
    return {
      reason,
      scope: typeof parsed.scope === 'string' ? parsed.scope : 'routing',
      at: typeof parsed.at === 'string' ? parsed.at : '',
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
    }
  } catch {
    return undefined
  }
}

/** Commands that only read: they never need a plan, a discipline or a standard. */
const READ_ONLY_COMMANDS = [
  'grep', 'rg', 'ls', 'll', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'shasum', 'md5',
  'which', 'whereis', 'type', 'echo', 'pwd', 'date', 'env', 'ps', 'lsof', 'df', 'du',
  'git status', 'git diff', 'git log', 'git show', 'git branch', 'git rev-parse',
  'python3 -m unittest', 'node --check', 'zstd -dc', 'jq',
]

/** Anything that can create, change or delete state. */
const WRITE_MARKERS = ['>', '>>', 'tee', 'rm ', 'mv ', 'cp ', 'mkdir', 'touch', 'chmod', 'chown',
  'sed -i', 'python3 -c', 'python -c', 'python3 -', '<<', 'git add', 'git commit', 'git checkout',
  'git reset', 'npm i', 'pnpm', 'pip install', 'curl -X', 'truncate', 'dd ']

/**
 * Whether one bash call only reads.
 *
 * A gate that demands a plan before `grep` teaches sessions to write filler plans,
 * which is worse than no gate. Only an allow-listed first command with no write
 * marker counts, so the bypass cannot smuggle a change through.
 *
 * Redirects to /dev/null and pipes to read-only commands (head, tail, grep, sed,
 * wc, shasum, jq) are plumbing, not writes — `ls docs/ 2>/dev/null | head -4`
 * stays read-only even though it contains `>`.
 * @param command the shell command.
 * @returns true when the call cannot modify the workspace.
 */
function isReadOnlyCommand(command) {
  if (typeof command !== 'string') return false
  const text = command.trim()
  if (text.length === 0) return false
  // Strip read-only plumbing: redirects to /dev/null, fd-to-fd redirects like
  // `2>&1`, and pipes to read-only filters.
  const stripped = text
    .replace(/\s*\d*>\/dev\/null\s*/gu, ' ')
    .replace(/\s*\d*>>\/dev\/null\s*/gu, ' ')
    .replace(/\s*\d*>&1\s*/gu, ' ')
    .replace(/\s*\d*>&2\s*/gu, ' ')
    .replace(/\|\s*(head|tail|grep|rg|wc|shasum|md5|jq|sed|cut|awk|sort|uniq)\b(\s[^|>]*)?/gu, ' ')
  if (WRITE_MARKERS.some(marker => stripped.includes(marker))) return false
  const first = READ_ONLY_COMMANDS.find(name => stripped === name || stripped.startsWith(`${name} `))
  return first !== undefined
}

/**
 * File paths a bash command can modify.
 *
 * Only the shapes that name a target are recognised: redirects, `tee`, `sed -i`,
 * and the operands of rm/mv/cp/touch. A heredoc that writes files from inside an
 * interpreter cannot be seen from here — that stays a documented gap rather than a
 * silent one.
 * @param command the shell command.
 * @param cwd session working directory, used to resolve relative paths.
 * @returns canonical paths the command may write.
 */
function bashWriteTargets(command, cwd) {
  // Scanning logic lives in promptorg.mjs so the gate's behaviour is unit-testable
  // without the host. Heredoc bodies are stripped there first — a python script's
  // `>` comparisons and `'->'` strings are not shell redirections.
  // canonicalPath (realpath) is injected so scan results byte-match the lock table.
  return scanWriteTargets(command, cwd, canonicalPath)
}

/** Longest a plain-language line may be before it stops being plain. */
const PLAIN_MAX_CHARS = 160

/** Words that mark a reply as pushing back rather than complying. */
const CHALLENGE_MARKERS = ['反驳', '风险', '不建议', '建议改', '更稳妥', '确认', 'objection', 'risk', 'instead', 'safer']

/** Words a user uses when they override the pushback and insist. */
const INSIST_MARKERS = ['我确认', '确认执行', '必须这样', '就这样做', '别问了', '不用问', '我知道风险', '强硬', '按我说的做', 'i confirm', 'do it anyway']

/** Instructions that destroy or overwrite state: these always deserve a question. */
const HIGH_RISK_MARKERS = ['删', '清空', '清掉', '覆盖', '重写', '回滚', '重置', '全部改', '改成全部', 'drop ', 'rm -rf', 'reset --hard', 'overwrite', 'wipe', 'truncate']

/**
 * The last assistant message of the turn that ended at `beforeSeq`.
 * @param session the agent session.
 * @param beforeSeq the current turn's first event.
 * @returns the text, empty when there is none.
 */
function lastAssistantText(session, beforeSeq) {
  let last = ''
  for (const event of session.snapshotEvents(0, beforeSeq)) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const joined = content.filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n')
    if (joined.trim().length > 0) last = joined
  }
  return last
}

/** Markers of a reply that is asking rather than reporting. */
const QUESTION_MARKERS = ['要不要', '是否', '哪个', '请确认', '需要我', '要我', '可以吗', '行吗', 'shall i', 'should i', 'do you want']

/** Whether a reply is asking the user something. */
function asksQuestion(text) {
  const wanted = String(text ?? '').toLowerCase()
  if (wanted.trim().length === 0) return false
  // A report ending with "要不要我再…" is offering, not blocking on the user.
  const OFFERS = ['要不要', '需不需要', '需要我', '要我继续', '要我加', '要我改', '我可以加', 'shall i also', 'want me to']
  if (OFFERS.some(offer => wanted.includes(offer))) return false
  if (/[?？]/u.test(wanted)) return true
  return QUESTION_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** The four parts of the analysis that actually change what gets built. */
const INTENT_GROUPS = [
  { name: 'the explicit need', markers: ['明需求', '显性需求', 'explicit'] },
  { name: 'the implicit need', markers: ['隐形需求', '隐性需求', '隐形需要', '隐含', 'implicit'] },
  { name: 'which modules it touches', markers: ['影响模块', '涉及模块', '模块', 'modules', 'affected'] },
  { name: 'which case proves it', markers: ['用例', '测试', 'test', '验证'] },
  { name: 'how the result will be reported', markers: ['汇报', '报告', '怎么说', '看得懂', 'report', 'explain', '结果'] },
]

/**
 * Which parts of the analysis a reply skipped.
 * @param text the analysis or report.
 * @returns the missing parts, empty when all four are covered.
 */
function intentGaps(text) {
  const wanted = String(text ?? '').toLowerCase()
  if (wanted.trim().length === 0) return []
  return INTENT_GROUPS.filter(group => !group.markers.some(marker => wanted.includes(marker.toLowerCase())))
    .map(group => group.name)
}

/** Roots a write may touch without asking: the project, the harness home, and scratch. */
function allowedRoots(cwd) {
  const roots = []
  if (typeof cwd === 'string' && isAbsolute(cwd)) roots.push(canonicalPath(cwd))
  roots.push(canonicalPath(process.env.DSH_HOME || join(homedir(), '.dsh')))
  roots.push(canonicalPath(tmpdir()))
  return roots.filter(root => typeof root === 'string' && root.length > 0)
}

/** Whether a path sits inside one of the allowed roots. */
function insideRoots(path, roots) {
  if (typeof path !== 'string' || path.length === 0) return true
  return roots.some(root => path === root || path.startsWith(`${root}/`))
}

const GIT_WORKTREE_ADD_RE = /\bgit\s+(?:-C\s+\S+\s+)?worktree\s+add\b/u
const GIT_CLONE_RE = /\bgit\s+(?:-C\s+\S+\s+)?clone\b/u
const RECURSIVE_COPY_RE = /\b(?:cp\s+(?:-\S*[rR]\S*|--recursive)|rsync|ditto)\b/u

/**
 * Whether a bash command forks the project into a second working copy: a
 * `git worktree add`, a clone of the project, or a recursive cp/rsync/ditto
 * whose source resolves into the project root. Worktree-add always counts;
 * clones and directory copies count only when a source token is the project
 * root, a path under it, or '.' run from the root — so cloning a dependency
 * or copying a single file stays allowed.
 * @param command the bash command line.
 * @param cwd the session project root.
 * @param workdir the command's working directory, when the call sets one.
 */
function createsProjectCopy(command, cwd, workdir) {
  if (typeof command !== 'string' || command.trim().length === 0) return false
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false
  if (GIT_WORKTREE_ADD_RE.test(command)) return true
  const root = canonicalPath(cwd)
  const base = typeof workdir === 'string' && isAbsolute(workdir) ? canonicalPath(workdir) : root
  const tokens = command.split(/\s+/).map(token => token.replace(/^['"]+|['"]+$/g, ''))
  const sourcesRoot = tokens.some(token => token === root || token === `${root}/`
    || token.startsWith(`${root}/`)
    || ((token === '.' || token === './') && base === root))
  if (!sourcesRoot) return false
  return GIT_CLONE_RE.test(command) || RECURSIVE_COPY_RE.test(command)
}

/** How the gates group in the panel and in the project file. */
const GATE_GROUPS = {
  process: ['requireIdentity', 'requireExperts', 'strongMode', 'requireDomain', 'requireStandards', 'requireFramework', 'requirePlan', 'stageGate', 'verifyDone'],
  quality: ['debugFirst', 'tdd', 'finishFix', 'requireUrls', 'requireDigest'],
  safety: ['enforceLock', 'scopeGuard', 'noCopy'],
  manner: ['inferIntent', 'askPolicy', 'challenge', 'carryOver', 'archDoc', 'yieldToPlanMode'],
}

/** Project-local gate overrides: what this project turns on or off for itself. */
const PROJECT_GATES = join('.weline-better-dsh', 'gates.yml')

/** Read this project's gate overrides. */
function readProjectGates(cwd) {
  const target = typeof cwd === 'string' && isAbsolute(cwd) ? join(cwd, PROJECT_GATES) : undefined
  if (target === undefined || !existsSync(target)) return {}
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    const gates = parsed?.gates !== null && typeof parsed?.gates === 'object' ? parsed.gates : {}
    const out = {}
    for (const [name, value] of Object.entries(gates)) {
      if (typeof value === 'boolean') out[name] = value
      else if (typeof value === 'string') out[name] = !['off', 'false', 'no'].includes(value.toLowerCase())
    }
    return out
  } catch {
    return {}
  }
}

/** Apply this project's gate overrides to the profile config. */
function withProjectGates(config, cwd) {
  const overrides = readProjectGates(cwd)
  if (Object.keys(overrides).length === 0) return config
  const merged = { ...config }
  for (const [name, value] of Object.entries(overrides)) merged[name] = value
  return merged
}

/** Project-local home for this plugin's own records. */
const PROJECT_DIR = '.weline-better-dsh'
/** Experts researched for this project, kept beside it rather than in the repo root. */
const PROJECT_EXPERTS = join(PROJECT_DIR, 'experts.yml')

/** File the architecture is recorded in, at the project root. */
const ARCH_FILE = 'ARCHITECTURE.md'

/** Words that make a request architecture work rather than a local change. */
const ARCH_MARKERS = ['架构', '架构图', '模块划分', '分层', '依赖方向', '接口边界', '调用链', '重构结构', 'architecture', 'layering', 'module boundary', 'dependency direction']

/** Whether an instruction changes the shape of the system. */
function isArchitectureWork(text) {
  const wanted = String(text ?? '').toLowerCase()
  return ARCH_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/**
 * Whether the architecture file records today's change with a diagram.
 * @param cwd the project.
 * @param today YYYY-MM-DD.
 * @returns the problem to report, undefined when the file is up to date.
 */
function architectureGap(cwd, today) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  const target = join(cwd, ARCH_FILE)
  if (!existsSync(target)) {
    return `${ARCH_FILE} does not exist; create it with the system map and a "${today}" entry before changing code`
  }
  let text = ''
  try {
    text = readFileSync(target, 'utf8')
  } catch {
    return `${ARCH_FILE} cannot be read`
  }
  if (!text.includes(today)) return `${ARCH_FILE} has no ${today} entry; every architecture change is dated`
  if (!/```[\s\S]*?```/u.test(text)) return `${ARCH_FILE} has no diagram; add an ASCII diagram in a fenced block`
  return undefined
}

/**
 * Lay down what this project needs and report what is still missing.
 *
 * Never invents expertise: it creates the places (project directory, expert file,
 * architecture document) and says which are empty, so the session researches and
 * records the experts instead of guessing.
 * @param cwd the project directory.
 * @param identity the current identity record, when there is one.
 * @param currentExperts experts already recorded.
 * @returns the tool payload, or undefined when there is no project.
 */
function runProjectInit(cwd, identity, currentExperts) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  const today = new Date().toISOString().slice(0, 10)
  const localDir = join(cwd, PROJECT_DIR)
  mkdirSync(localDir, { recursive: true })
  const expertFile = join(cwd, PROJECT_EXPERTS)
  if (!existsSync(expertFile)) writeFileSync(expertFile, `${JSON.stringify({ experts: [] }, null, 2)}\n`, 'utf8')
  const archPath = join(cwd, ARCH_FILE)
  if (!existsSync(archPath)) {
    writeFileSync(archPath, `# 架构\n\n## ${today} 初版\n\n\`\`\`\n(画出模块、边界与依赖方向)\n\`\`\`\n\n`
      + `## 变更记录\n\n- ${today}: 初始化架构文档，待补全模块与依赖\n`, 'utf8')
  }
  const cited = currentExperts.filter(isCited)
  return {
    identity: identity?.identity ?? '',
    experts: currentExperts.map(item => `${item.name} [${isCited(item) ? 'cited' : 'UNCITED'}]`),
    rules: identity?.rules ?? [],
    path: localDir,
    categories: [
      `identity: ${(identity?.identity ?? '').length > 0 ? 'ok' : 'MISSING — record with op:"identity"'}`,
      `experts: ${cited.length} cited (>=${MIN_SOURCES} sources, >=${MIN_STEPS} steps)`
        + (cited.length === 0 ? ' — research the ones this project needs and record them here' : ''),
      `standards: ${(identity?.standards ?? []).length} recorded`,
      `architecture: ${existsSync(archPath) ? archPath : 'created'}`,
      `experts file: ${expertFile}`,
      `project dir: ${localDir}`,
    ],
  }
}

/** Commands that count as verification. */
const CHECK_PATTERN = /(unittest|pytest|case\.py|node --check|--test|verify\.py|generalize\.py)/iu

/** Paths that mark a file as a test case, so the post-write audit adds TEST-INTEGRITY. */
const TEST_FILE_PATTERN = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.(?:py|go|rs)$|(?:^|\/)test_[^/]+\.py$/iu

/** Words in a report that mean something is still failing. */
const FAILURE_MARKERS = ['报错', '失败', '不通过', '挂了', '回归失败', 'failed', 'failure', 'broken', 'regression', 'traceback', 'error:']

/** Whether a reply admits something is still broken. */
function admitsFailure(text) {
  const wanted = String(text ?? '').toLowerCase()
  return FAILURE_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Words a user uses when they really mean "drop the work in flight". */
const CANCEL_MARKERS = ['停', '算了', '不做了', '取消', '别做了', '先放一放', 'stop', 'cancel', 'never mind', 'abort', 'drop it']

/** Whether a message cancels the work in flight rather than amending it. */
function cancelsWork(text) {
  const wanted = String(text ?? '').toLowerCase()
  return CANCEL_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Words that make an instruction a bug report rather than a change request. */
const BUG_MARKERS = ['报错', '失败', '异常', '崩溃', '挂了', '不对', '跑不通', '复现', '间歇', '为什么', 'traceback', 'error', 'failed', 'bug', 'broken', 'regression', 'flaky']

/** Words that show a diagnosis rather than a guess. */
const CAUSE_MARKERS = ['根因', '原因是', '因为', '导致', 'root cause', 'caused by', 'because']

/** Words that carry evidence of what was observed. */
const EVIDENCE_MARKERS = ['file:', '.py:', '.js:', '日志', '复现', 'traceback', '输出', 'log', 'repro', 'expected', '实际', 'observed']

/** Whether the instruction reports a fault. */
function isBugInstruction(text) {
  const wanted = String(text ?? '').toLowerCase()
  return BUG_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Whether a reply diagnoses the fault: a cause plus something observed. */
function statesRootCause(text) {
  const wanted = String(text ?? '').toLowerCase()
  const cause = CAUSE_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
  const evidence = EVIDENCE_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
  return cause && evidence
}

/** Files whose change implies a visible surface: frontend assets and route tables. */
const FRONTEND_PATTERN = /(\.(css|scss|less|sass|tsx|jsx|vue|svelte|html|phtml)$)|(\/(theme|view|views|templates|static|components|pages|client)\b)/iu
const ROUTE_PATTERN = /(\/(controller|controllers|routes?|router|api|middleware)\b)|(^|\/)(urls?\.(py|js|ts))$|(\bserver\.(py|js|ts|mjs)$)/iu

/** Whether a changed file implies a user-visible surface. */
function isDeliverySensitive(path) {
  const text = String(path ?? '')
  return FRONTEND_PATTERN.test(text) || ROUTE_PATTERN.test(text)
}

/** Whether a report names a URL the reader can open. */
function namesUrl(text) {
  return /https?:\/\/[^\s)`]+|\/api\/[^\s)`]+/iu.test(String(text ?? ''))
}

/** Words that show the session looked before it asked. */
const SELF_CHECK_MARKERS = ['查过', '已查', '查了', 'grep', '读过', '试过', '搜过', 'checked', 'looked at', 'searched']

/** Whether a question was preceded by evidence of a self-check. */
function statesSelfCheck(text) {
  const wanted = String(text ?? '').toLowerCase()
  return SELF_CHECK_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Whether an instruction could lose work if acted on blind. */
function isHighRiskInstruction(text) {
  const wanted = String(text ?? '').toLowerCase()
  return HIGH_RISK_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Whether the user has already overridden the pushback. */
function statesInsistence(text) {
  const wanted = String(text ?? '').toLowerCase()
  return INSIST_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Words that mark a step as a check rather than a change. */
const CHECK_MARKERS = ['test', '测试', '用例', '复现', 'repro', 'verify', '验证', 'pytest', 'unittest', '断言', 'expect', '基线', 'baseline']

/**
 * Whether any current step names the check it starts from.
 * @param todos the projected todo list.
 * @returns true when at least one step reads like a check.
 */
function hasCheckStep(todos) {
  return (todos ?? []).some(todo => {
    const text = String(todo?.content ?? '').toLowerCase()
    return CHECK_MARKERS.some(marker => text.includes(marker))
  })
}

/** Words a user says when they are setting a standing constraint. */
const CONSTRAINT_MARKERS = ['注意', '以后', '禁止', '不要', '必须', '记住', '不许', 'always', 'never', 'must not', 'from now on']

/**
 * Whether an instruction states a standing constraint the project should keep.
 * @param text the user's message.
 * @returns true when it reads like a rule rather than a one-off request.
 */
function statesConstraint(text) {
  const wanted = String(text ?? '').toLowerCase()
  return CONSTRAINT_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Words that mark praise or criticism of an approach, worth a positive/negative example. */
const FEEDBACK_MARKERS = [
  '不错', '很好', '很规范', '漂亮', '赞', '满意', '符合', 'good job', 'well done', 'great', 'nice', 'impressive',
  '不对', '错了', '有问题', '差劲', '不行', '太啰嗦', '太复杂', '没必要', '多余', 'wrong', 'incorrect', 'sloppy',
  'overengineered', 'overkill', 'unnecessary', 'too verbose',
]

/**
 * Whether an instruction carries feedback on an approach — praise to reinforce
 * or criticism to avoid — rather than a one-off request. Like statesConstraint
 * this only triggers a reminder; the model still judges whether an example is
 * worth recording.
 */
function statesFeedback(text) {
  const wanted = String(text ?? '').toLowerCase()
  return FEEDBACK_MARKERS.some(marker => wanted.includes(marker.toLowerCase()))
}

/** Phrases that count as hard evidence in a report. */
const EVIDENCE_HINTS = ['exit=', 'exit code', '退出码', 'sha256', 'stdout', 'passed', 'passed,', '通过', 'bash ', 'command:', 'file:']

/**
 * What the previous turn's final message was missing.
 *
 * Structural only: this cannot judge whether prose is understandable, but it can
 * enforce that a plain-language line exists next to the numbers, which is the part
 * sessions skip.
 * @param session the agent session.
 * @param beforeSeq the current turn's first event.
 * @param marker the plain-language marker from settings.
 * @returns the missing pieces, empty when the report is complete.
 */
function reportGaps(session, beforeSeq, marker) {
  const text = assistantTextSince(session, 0)
  if (text === 0) return []
  let last = ''
  for (const event of session.snapshotEvents(0, beforeSeq)) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    const joined = content.filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('\n')
    if (joined.trim().length > 0) last = joined
  }
  if (last.length === 0) return []
  const lower = last.toLowerCase()
  const markers = [marker, '人话', 'plain:', '通俗']
  const gaps = []
  // The line is found first, then judged: a marker in front of jargon is exactly the
  // report this rule exists to stop.
  const plainLine = last.split('\n').find(line => markers
    .some(item => item.length > 0 && line.toLowerCase().includes(item.toLowerCase())))
  if (plainLine === undefined) {
    gaps.push(`no plain-language line (start it with "${marker}")`)
  } else {
    const body = plainLine.replace(/^[\s>*#-]*/, '').trim()
    if (body.length > PLAIN_MAX_CHARS) {
      gaps.push(`the plain line is ${body.length} characters; keep it under ${PLAIN_MAX_CHARS} or it is a paragraph, not a summary`)
    }
    const jargon = ['()', '{}', '[]', '=>', '_', 'passed', 'exit', 'sha256', 'stdout', 'file:']
      .filter(token => body.includes(token))
    if (jargon.length > 0) {
      gaps.push(`the plain line contains code, not prose (${jargon.join(', ')}) — say what changed and whether it works`)
    }
  }
  if (!EVIDENCE_HINTS.some(hint => lower.includes(hint.toLowerCase()))) {
    gaps.push('no hard evidence (a command, an exit code or the matching output)')
  }
  return gaps
}

/** Whether an approval still stands. */
function approvalActive(approval) {
  if (approval === undefined) return false
  if (approval.expiresAt.length === 0) return true
  const until = Date.parse(approval.expiresAt)
  return Number.isFinite(until) ? Date.now() < until : false
}

/** Write the approval record; `minutes` is the lifetime, 0 means until revoked. */
function recordApproval(cwd, entry) {
  const target = approvalPath(cwd)
  if (target === undefined) throw new Error('this session has no absolute working directory; cannot record an approval')
  const minutes = Number(entry.minutes)
  const lifetime = Number.isFinite(minutes) && minutes > 0 ? minutes : 0
  const next = {
    reason: entry.reason,
    scope: entry.scope ?? 'routing',
    at: new Date().toISOString(),
    expiresAt: lifetime === 0 ? '' : new Date(Date.now() + lifetime * 60_000).toISOString(),
  }
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return { path: target, approval: next }
}

/**
 * The shipped catalogue of generic constraints.
 *
 * Read fresh on every call so editing or deleting an entry takes effect without a
 * restart; a missing or malformed file simply means "no suggestions" rather than a
 * failed tool call.
 * @returns the parsed catalogue, or a catalogue with no categories.
 */
function readCatalogue() {
  try {
    const parsed = JSON.parse(readFileSync(CATALOGUE_FILE, 'utf8'))
    const categories = Array.isArray(parsed?.categories) ? parsed.categories : []
    return {
      source: typeof parsed?.source === 'string' ? parsed.source : '',
      categories: categories.filter(entry => entry !== null && typeof entry === 'object'
        && typeof entry.name === 'string' && entry.name.length > 0).map(entry => ({
        name: entry.name,
        kind: typeof entry.kind === 'string' ? entry.kind : 'any',
        discipline: typeof entry.discipline === 'string' ? entry.discipline : 'any',
        triggers: normalizeTriggers(entry.triggers),
        rules: strings(entry.rules),
      })),
    }
  } catch {
    return { source: '', categories: [] }
  }
}

/**
 * Categories this project has actually worked in: what the plugin learned.
 * @param cwd session working directory.
 * @returns the learned record, empty when nothing has been learned yet.
 */
function readLearned(cwd) {
  const base = routePaths(cwd)
  if (base === undefined) return { categories: [] }
  const target = join(base.dir, CATEGORY_FILE)
  if (!existsSync(target)) return { categories: [] }
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'))
    const list = Array.isArray(parsed?.categories) ? parsed.categories : []
    return {
      categories: list.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.name === 'string')
        .map(entry => ({
          name: entry.name,
          uses: Number.isFinite(entry.uses) ? entry.uses : 0,
          frameworks: entry.frameworks !== null && typeof entry.frameworks === 'object' ? entry.frameworks : {},
          thinking: entry.thinking !== null && typeof entry.thinking === 'object' ? entry.thinking : {},
          experts: strings(entry.experts),
          lastAt: typeof entry.lastAt === 'string' ? entry.lastAt : '',
        })),
    }
  } catch {
    return { categories: [] }
  }
}

/**
 * Learn one declaration: bump the discipline's usage, the framework it chose, the
 * thinking method it chose, and the expert that covers it.
 *
 * This is the whole "learn the categories" mechanism. There is no taxonomy in the
 * code: the categories are the disciplines a session declared, counted over time,
 * so a project's own vocabulary is what shows up in the panel.
 * @param cwd session working directory.
 * @param sample the declaration to record.
 * @returns the updated learned record.
 */
function learnCategory(cwd, sample) {
  const base = routePaths(cwd)
  if (base === undefined) return { categories: [] }
  const learned = readLearned(cwd)
  const at = new Date().toISOString()
  for (const domain of sample.domains) {
    const key = domain.toLowerCase()
    let entry = learned.categories.find(item => item.name.toLowerCase() === key)
    if (entry === undefined) {
      entry = { name: domain, uses: 0, frameworks: {}, thinking: {}, experts: [], lastAt: at }
      learned.categories.push(entry)
    }
    entry.uses += 1
    if (sample.framework !== undefined) entry.frameworks[sample.framework] = (entry.frameworks[sample.framework] ?? 0) + 1
    if (sample.thinking !== undefined) entry.thinking[sample.thinking] = (entry.thinking[sample.thinking] ?? 0) + 1
    if (sample.expert !== undefined && !entry.experts.includes(sample.expert)) entry.experts.push(sample.expert)
    entry.lastAt = at
  }
  // Newest first: the panel reads this order, and a project with many disciplines
  // should show the ones it is working in now.
  learned.categories.sort((left, right) => (left.lastAt < right.lastAt ? 1 : -1))
  mkdirSync(base.dir, { recursive: true })
  writeFileSync(join(base.dir, CATEGORY_FILE), `${JSON.stringify(learned, null, 2)}\n`, 'utf8')
  return learned
}

/** Whether an expert carries enough research to be trusted: sources and a procedure. */
function isCited(expert, limits) {
  const sources = limits?.sources ?? MIN_SOURCES
  const steps = limits?.steps ?? MIN_STEPS
  return expert.sources.length >= sources && expert.procedure.length >= steps
}

/** Where a new identity is written: always the project, since identity is per project. */
function projectIdentityPath(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return undefined
  return join(cwd, PROJECT_IDENTITY)
}

/** Persist one project identity record, creating `.dsh/` when needed. */
function writeIdentity(cwd, next) {
  const target = projectIdentityPath(cwd)
  if (target === undefined) throw new Error('this session has no absolute working directory; cannot record an identity')
  // Merge against this file only: a global identity must never be copied into a
  // project just because a project field was written.
  let current
  if (existsSync(target)) {
    try {
      current = parseIdentity(readFileSync(target, 'utf8'))
    } catch {
      current = undefined
    }
  }
  const merged = {
    identity: next.identity ?? (typeof current?.identity === 'string' ? current.identity : ''),
    experts: next.experts ?? normalizeExperts(current?.experts),
    rules: next.rules ?? strings(current?.rules),
    standards: next.standards ?? normalizeStandards(current?.standards),
    examples: next.examples ?? normalizeExamples(current?.examples),
  }
  mkdirSync(dirname(target), { recursive: true })
  // JSON is valid YAML: readable by any YAML parser and by JSON.parse.
  writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return target
}

/**
 * The shared expert library: every project's cited experts, so a new project can
 * reuse research that was already paid for instead of re-deriving it.
 */
function readExpertLibrary() {
  if (!existsSync(EXPERT_LIBRARY)) return []
  let parsed
  try {
    parsed = parseIdentity(readFileSync(EXPERT_LIBRARY, 'utf8'))
  } catch {
    return []
  }
  return normalizeExperts(parsed?.experts).filter(isCited)
}

/** Add or replace one expert in the shared library, keyed by name. */
function recordExpert(entry) {
  const existing = readExpertLibrary()
  const next = existing.filter(item => item.name !== entry.name)
  next.push(entry)
  mkdirSync(dirname(EXPERT_LIBRARY), { recursive: true })
  writeFileSync(EXPERT_LIBRARY, `${JSON.stringify({ experts: next }, null, 2)}\n`, 'utf8')
  return EXPERT_LIBRARY
}

/**
 * Last entry per path in the shared lock table.
 * @param {string} table lock table path.
 */
function readLocks(table) {
  if (!existsSync(table)) return new Map()
  const state = new Map()
  let text
  try {
    text = readFileSync(table, 'utf8')
  } catch {
    return state
  }
  for (const line of text.split('\n')) {
    const bare = line.trim()
    if (bare.length === 0 || bare.startsWith('#')) continue
    const [status, path, owner, time] = bare.split('|', 5)
    if (status === undefined || path === undefined) continue
    const key = canonicalPath(path.trim())
    if (key === undefined) continue
    state.set(key, {
      status: status.trim().toUpperCase(),
      owner: (owner ?? '').trim(),
      time: (time ?? '').trim(),
    })
  }
  return state
}

/**
 * Resolve a path the same way `filelock.py` does, so both agree on the key.
 *
 * Python's `os.path.realpath` resolves symlinks in the parts of a path that DO
 * exist even when the leaf does not (`/tmp/x` -> `/private/tmp/x` on macOS).
 * `realpathSync` throws for a missing leaf, and falling back to `resolve` would
 * then produce the unresolved spelling, so a file that does not exist yet would
 * never match its own lock row. Resolve the deepest existing ancestor instead.
 */
function canonicalPath(path) {
  if (typeof path !== 'string' || path.trim().length === 0) return undefined
  const absolute = resolve(path.trim())
  let head = absolute
  const tail = []
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse())
    } catch {
      const parent = dirname(head)
      // Reached the filesystem root without finding anything real: use it as-is.
      if (parent === head) return absolute
      tail.push(head.slice(parent.length).replace(/^\//u, ''))
      head = parent
    }
  }
}

/** Total visible assistant text since a log position, for the understanding gate. */
function assistantTextSince(session, fromSeq) {
  let total = 0
  for (const event of session.snapshotEvents(fromSeq, session.seq)) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') total += block.text.length
    }
  }
  return total
}

/** All assistant text written since a log position, joined — for content checks. */
function assistantBlobSince(session, fromSeq) {
  const parts = []
  for (const event of session.snapshotEvents(fromSeq, session.seq)) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** Minimum size of the understanding itself before the presentation counts. */
const UNDERSTAND_MIN_CHARS = 200

/** Words that count as naming the constraint points of a plan. */
const CONSTRAINT_HINT_RE = /约束|constraint|前提|假设|assumption|boundary|out of scope|限制|风险/i

/**
 * What an understanding presentation still owes, empty when complete.
 * Three parts: the analysis itself, the plain-language line, and the
 * constraint points — matching the UNDERSTAND rule in CORE_RULES.
 * @param text assistant replies joined since the instruction started.
 * @param plainMarker the configured plain-language marker (default 人话：).
 */
function understandingGaps(text, plainMarker) {
  const blob = String(text ?? '')
  const gaps = []
  if (blob.length < UNDERSTAND_MIN_CHARS) {
    gaps.push(`the understanding itself (>= ${UNDERSTAND_MIN_CHARS} characters, ${blob.length} so far)`)
  }
  if (!blob.includes(plainMarker)) {
    gaps.push(`the plain-language line starting with "${plainMarker}"`)
  }
  if (!CONSTRAINT_HINT_RE.test(blob)) {
    gaps.push('the constraint points (assumptions, boundaries, risks)')
  }
  return gaps
}

/** Read the calling session's todo list; `null` means this turn has not written one. */
function readTodos(projections, session) {
  try {
    const value = projections.snapshot(session, ['todos'])?.values?.todos
    return Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Whether plan mode owns this session. An absent key means plan-mode is not composed. */
function planModeActive(projections, session) {
  try {
    return projections.snapshot(session, ['plan'])?.values?.plan?.active === true
  } catch {
    return false
  }
}

/** The single file a guarded tool is about to modify, when its arguments name one. */
function targetPath(tool, args) {
  if (args === null || typeof args !== 'object') return undefined
  if (tool === 'apply_patch') {
    const patch = typeof args.patch_text === 'string' ? args.patch_text : typeof args.input === 'string' ? args.input : ''
    const hit = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/mu.exec(patch) ?? /^\+\+\+ b\/(.+)$/mu.exec(patch)
    return hit?.[1]?.trim()
  }
  const candidate = args.file_path ?? args.path
  return typeof candidate === 'string' ? candidate : undefined
}

/**
 * Run one git command inside the plugin's own directory, never a user-chosen path.
 * Resolves instead of throwing: every failure is data the panel shows verbatim.
 */
function runGit(args, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    execFile('git', ['-C', PLUGIN_DIR, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error === null ? 0 : (typeof error.code === 'number' ? error.code : 1)
      const spawnError = error !== null && typeof error.code !== 'number' ? String(error.code ?? error.message) : ''
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), spawnError })
    })
  })
}

/**
 * Compare this plugin's directory with its GitHub remote. Read-only. Thin adapter:
 * the probing logic lives in updatecheck.mjs where fixture repos can test it offline;
 * this shell only injects PLUGIN_DIR and BUILD. `fresh=false` skips the fetch —
 * the post-pull recheck must not pay a second network round trip, which is what
 * used to push the POST endpoint past the client's patience and surface as the
 * panel's "无法连接更新接口".
 */
async function checkUpdate({ fresh = true } = {}) {
  return probeUpdateRepo(PLUGIN_DIR, { fetch: fresh, build: BUILD })
}

/**
 * The user's explicit choice to update: exactly one network exchange. The pre-check
 * fetches; the pull fast-forwards; the recheck reads local refs only — three git
 * operations, one of them networked, instead of the old five with three networked.
 * Anything else — dirty tree, local commits, no remote, nothing behind — is refused
 * with the reason instead of being forced.
 * @returns {Promise<object>} ok flag, git output, and the state after the attempt.
 */
async function applyUpdate() {
  const before = await checkUpdate({ fresh: true })
  if (!before.isRepo) return { ok: false, error: before.error || 'not a git repository', output: '', state: before }
  if (before.dirty) return { ok: false, error: 'working tree has uncommitted changes; commit or stash them first', output: '', state: before }
  if (before.behind <= 0) return { ok: false, error: 'already up to date with the remote', output: '', state: before }
  if (before.ahead > 0) return { ok: false, error: `local has ${before.ahead} unpushed commit(s); push or reset them first`, output: '', state: before }
  const pulled = await pullUpdateRepo(PLUGIN_DIR)
  const after = await checkUpdate({ fresh: false })
  return {
    ok: pulled.ok,
    error: pulled.error,
    output: pulled.output,
    state: after,
    note: pulled.ok ? 'updated; restart or reload DSH so the running instance loads the new code' : '',
  }
}

export const name = 'weline-better-dsh'
export const inject = ['systemPrompt']
/**
 * The plugin's editable configuration, rendered by DSH's own settings page.
 *
 * `undefined` when the schema library could not be found: a plugin without a
 * `Config` still runs, it just keeps the built-in defaults and shows no form.
 */
export const Config = buildConfigSchema(z)
/** Internal seams, exported so the parser and citation rule stay directly testable. */
export const __internals = {
  parseIdentity, normalizeExperts, isCited, MIN_SOURCES, MIN_STEPS,
  routeFeatures, similarity, readRoutes, recordRoute, matchRoutes,
  readDigests, writeDigest, digestReport, digestState, pruneDigests, staleDigests,
  ROUTE_MATCH_MIN, ROUTE_HINT_MIN, ROUTE_MIN_STEPS,
  resolveConfig, readCatalogue, suggestCategories, disciplineDeclared, coversDomain,
  normalizeTags, readVocabulary, learnVocabulary, matchRoutes, normalizeTriggers,
  reportGaps, readApproval, recordApproval, approvalActive, isReadOnlyCommand, statesConstraint, bashWriteTargets,
  hasCheckStep, CHECK_MARKERS, isHighRiskInstruction, statesInsistence, lastAssistantText, CHALLENGE_MARKERS,
  asksQuestion, statesSelfCheck, SELF_CHECK_MARKERS, isDeliverySensitive, namesUrl, staleLocks, heldBy, noteWaiting, pruneWaiting,
  isBugInstruction, statesRootCause, intentGaps, INTENT_GROUPS, allowedRoots, insideRoots, cancelsWork, CANCEL_MARKERS,
  createsProjectCopy,
  isArchitectureWork, architectureGap, ARCH_FILE, GATE_GROUPS, readProjectGates, withProjectGates, PROJECT_GATES, admitsFailure, CHECK_PATTERN,
  checkUpdate, applyUpdate, runGit, UPDATE_ROUTE, PLUGIN_DIR,
  MARKER_STAGE_RE, MARKER_DONE_RE, STAGE_REMINDERS, stageReminder, markerStateFor, resetMarkerState,
  MARKER_CONFIRM_RE, flowStateFor, CONFIRM_REPLY_RE,
  noteSessionEvent, pendingStageReminders, commitPushSteer, assistantEventText,
  TRIAGE_MARKERS, MAX_DONE_CORRECTIONS, stageWriteAllowed, missingTriageMarkers,
  doneCorrectionSteer, unverifiedFinishSteer,
  MARKER_LEARN_RE, learnedRulesIn, persistLearnedRule,
  assistantBlobSince, understandingGaps, UNDERSTAND_MIN_CHARS, CONSTRAINT_HINT_RE,
  statesFeedback, FEEDBACK_MARKERS, normalizeExamples,
}

/**
 * Cross-session shared store: presence files, architecture events and per-session
 * mailboxes. One instance per host process — the plugin row composes at the root,
 * so every session's listeners reach this same object. The root follows DSH_HOME
 * like the lock table; it is a rendezvous point, not a fallback value.
 */
const SHARED_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'better-dsh-shared')
const sharedStore = createSharedStore({ root: SHARED_ROOT })
/** Agents service captured when available; undefined in a profile without it. */
let agentsService
/** Awareness text last injected per session id, so unchanged blocks are not re-sent. */
const lastAwarenessBySession = new Map()
/** Plan-carry injection state per session: the block last sent and steps since it. */
const planCarryBySession = new Map()
/**
 * Background update scan state. `lastCheck` is process-global: all sessions share one
 * GitHub probe — a second session must never pay a second fetch for the same answer.
 * `result` is the latest scan outcome; `notified` remembers per-session which SHA was
 * already announced so the nudge lands once per version per session, not every step.
 * A scan failure writes no result: a failed probe is not news and must not nudge.
 */
const updateScan = { lastCheck: undefined, inFlight: false, result: undefined, notified: new Map() }
/**
 * Throttled background probe. Fire-and-forget by design: the scan must never block
 * the agent's step; its outcome lands in `updateScan.result` and surfaces at a later
 * step as a one-line nudge. `lastCheck` is stamped at kickoff so concurrent steps
 * cannot pile up overlapping fetches.
 */
function maybeUpdateScan(config) {
  if (!config.updateScan || updateScan.inFlight) return
  if (!decideScan({ lastCheck: updateScan.lastCheck, now: Date.now(), intervalMs: config.updateScanHours * 3600 * 1000 })) return
  updateScan.lastCheck = Date.now()
  updateScan.inFlight = true
  probeUpdateRepo(PLUGIN_DIR, { fetch: true, build: BUILD })
    .then((state) => { updateScan.result = state })
    .catch(() => { /* 失败静默：网络抖动不是新闻，面板手动检查仍给出完整报错 */ })
    .finally(() => { updateScan.inFlight = false })
}
/**
 * 本轮亲眼所见的 bash 执行（命令+退出码+输出快照），每 agent 一条。
 * DONE 报告的"证据"必须与这里的真实执行交叉比对——跨轮证据不算数，
 * 完成声明必须本轮亲证。新指令到达时清空，与 progress 记账同生命周期。
 */
const executionsByAgent = new WeakMap()

/**
 * Deliver a cross-session note to one session: inbox-inject when the agent is
 * live (it lands at the next step boundary, never interrupting a running turn),
 * append to the file mailbox otherwise — that is the store-and-forward path for
 * archived or not-yet-created sessions. Errors fall through to the mailbox:
 * a note that cannot be injected is not lost.
 */
function deliverNote(sessionId, note) {
  const target = agentsService?.get(sessionId)
  let injected = false
  if (target !== undefined && typeof target.inject === 'function') {
    try {
      target.inject(note)
      injected = true
    } catch {
      injected = false
    }
  }
  if (!injected) sharedStore.appendMail(sessionId, note)
  return injected ? 'injected' : 'mailed'
}

/**
 * Broadcast one architecture-change note to every relevant sibling session:
 * same project (cwd identical or nested), never the author, never unrelated
 * projects — "无关的就别通知" enforced by the sameProject boundary.
 */
function broadcastArchNote(selfSessionId, cwd, task) {
  const event = { project: cwd, sessionId: selfSessionId, task, kind: 'arch', ts: Date.now() }
  sharedStore.appendEvent(event)
  const note = {
    from: selfSessionId, fromTask: task, cwd, ts: event.ts,
    text: `架构改动通知：${shortId(selfSessionId)}（${truncate(task, 60)}）更新了 ARCHITECTURE.md`
      + '。若你的改动触及同一架构面，先读该文件最新条目再继续；可用 better_dsh op:"events" 查看。',
    kind: 'arch',
  }
  const delivered = []
  for (const record of sharedStore.readPresenceAll()) {
    if (record.sessionId === selfSessionId) continue
    if (!sameProject(record.cwd, cwd)) continue
    delivered.push({ sessionId: record.sessionId, via: deliverNote(record.sessionId, note) })
  }
  return delivered
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  /**
   * Re-read the live config on every decision.
   *
   * A `volatile` field is edited without remounting the plugin, so the value
   * captured at load would be stale. The loader keeps the validated config on the
   * fiber; reading it each time makes a settings-page edit take effect on the next
   * tool call. Falls back to the load-time snapshot when the fiber is unavailable.
   */
  /**
   * Raw config from the most recent resolution of this entry.
   *
   * A settings-page edit does not remount the plugin: every field is volatile, so
   * `dsh-settings` resolves the entry's next raw config in place
   * (`fiber.resolveConfig(next)`) and leaves the activation alone. Reading
   * `ctx.fiber.effectiveConfig` therefore keeps returning the load-time snapshot,
   * which is why a switched-off gate stayed on. The `internal/config` waterfall is
   * the one hook that sees the new raw value, so it is cached here.
   */
  let latestRaw
  ctx.on('internal/config', (fiber, next) => {
    // Normalize before validation: the schema types the gates as strings, and a
    // boolean would fail validation and leave the whole plugin inactive.
    const raw = coerceGates(next())
    if (fiber === undefined || fiber === ctx.fiber) latestRaw = raw
    return raw
  })
  const live = () => {
    if (latestRaw !== undefined) return resolveConfig(latestRaw)
    try {
      const effective = ctx.fiber?.effectiveConfig
      return effective !== undefined && effective !== null ? resolveConfig(effective) : config
    } catch {
      return config
    }
  }
  /** Files each agent has written this turn, used to demand the URLs a change affects. */
  const touchedByAgent = new WeakMap()
  /** Order of the last write and the last verification, per agent, per turn. */
  const progressByAgent = new WeakMap()
  /** Per-turn gate state: seq of the turn's first event, and how often we denied. */
  const turns = new WeakMap()
  /** Locks each session is waiting on, path -> holder, until they free or are taken. */
  const waitingBySession = new Map()
  // Captured from the injected scope below. The system-prompt section cannot read
  // `ctx.sessionProjections` itself: this plugin only injects `systemPrompt`, and
  // Cordis throws on touching an uninjected service.
  let projections

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'weline:better-dsh',
    order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') + 1,
    text: (context) => {
      const session = context.agent?.session
      if (session === undefined) return ''
      const current = live()
      if (current.yieldToPlanMode && projections !== undefined
        && planModeActive(projections, session)) return ''
      const parts = [current.prompt]
      const identity = readIdentity(session.header?.cwd)
      if (identity !== undefined) {
        parts.push(`ROLE: ${identity.identity}`)
        const limits = { sources: current.minSources, steps: current.minProcedureSteps }
        const cited = identity.experts.filter(expert => isCited(expert, limits))
        if (cited.length > 0) {
          parts.push(`HAVE: ${cited.map(expert => `${expert.name} — ${expert.capabilities.join(', ') || 'no capability listed'}`).join('; ')}`)
          for (const expert of cited) {
            // Only cited experts pay prompt space, and only their procedure line.
            parts.push(`EXPERT ${expert.name}: ${expert.procedure.map((step, index) => `${index + 1}) ${step}`).join(' ')}`)
          }
        }
        const uncited = identity.experts.filter(expert => !isCited(expert, limits))
        if (uncited.length > 0) {
          parts.push(`UNCITED (do not count as experts): ${uncited.map(expert => expert.name).join('; ')}`)
        }
      }
      if (current.finishFix) {
        const done = turns.get(context.agent)?.previousProgress
        const previousReply = lastAssistantText(session, turns.get(context.agent)?.baseSeq ?? session.seq)
        const unverified = done !== undefined && done.lastWrite > 0 && done.lastCheck < done.lastWrite
        const broken = previousReply.trim().length > 0 && admitsFailure(previousReply)
        if (unverified || broken) {
          parts.push('FINISH CHECK: ' + (unverified
            ? 'the last change was never verified after it was written. '
            : 'the last report admits something is still failing. ')
            + 'One request is finished only when what it broke is fixed and the check has been re-run — '
            + 'fix it and re-run, or state precisely why it cannot be fixed. Do not stop to ask instead of fixing; '
            + 'asking is not a fix.')
        }
      }
      const carriedNow = turns.get(context.agent)?.carry
      if (current.carryOver && carriedNow !== undefined) {
        parts.push(`IN FLIGHT: "${carriedNow.instruction.slice(0, 160)}" is still unfinished. This new message amends `
          + 'it unless the user says stop — continue that work, fold the addition in, and do not silently restart '
          + 'or drop the earlier change. Say which earlier step it touches.')
      }
      if (current.carryOver && turns.get(context.agent)?.cancelled === true) {
        parts.push('CANCELLED: the user asked to stop. Drop the work in flight, release its locks, and report what '
          + 'was already changed so nothing is left half-done.')
      }
      if (current.archDoc && isArchitectureWork(turns.get(context.agent)?.instruction ?? '')) {
        const today = new Date().toISOString().slice(0, 10)
        parts.push(`ARCHITECTURE: this request changes the shape of the system. Update `
          + `${join(session.header?.cwd ?? '', ARCH_FILE)} first — the system map, an ASCII diagram in a fenced block, `
          + `and a dated "## ${today}" entry with what changed, why, and what it supersedes. `
          + 'The document is part of the deliverable, not a summary written afterwards.')
      }
      if (current.requireUrls) {
        parts.push('DELIVERY: when this turn changes a frontend, theme, template or route/controller file, the report '
          + 'must end with the URL(s) that show the change — full scheme + host + path per affected surface, and what '
          + 'to look at. A change with no address is not delivered.')
      }
      if (current.askPolicy === 'decide') {
        parts.push('ASK POLICY: decide and proceed, stating the assumption you took. Never ask what you can check '
          + 'yourself (files, logs, configs, the web). At most one question per turn, and only for a choice that is '
          + 'irreversible or genuinely the user\'s to make.')
      }
      if (current.inferIntent) {
        // Compressed on purpose: nine questions, one line each, cheap enough to send
        // every turn and concrete enough to check afterwards.
        parts.push('READ THE ASK (answer these before planning, in a few lines):\n'
          + '1) WHY did they say it now — what changed in the conversation?\n'
          + '2) EXPLICIT need, in their words.\n'
          + '3) IMPLICIT need: what they will actually rely on that they did not spell out.\n'
          + '4) What do they want to DO with the result?\n'
          + '5) What is the best outcome for them — the angle that helps most, not the most literal reading?\n'
          + '6) What will I do.\n'
          + '7) Which modules does it touch.\n'
          + '8) What else must change with it (callers, configs, docs, tests).\n'
          + '9) Which case proves it afterwards.\n'
          + '10) How will I report it so they understand: the result first, what it means for them, what is left to do.\n'
          + 'A one-off question needs no plan at all.')
      }
      if (current.challenge) {
        const instructionNow = turns.get(context.agent)?.instruction ?? ''
        if (statesInsistence(instructionNow)) {
          parts.push('USER INSISTED: they overrode the pushback in their own words. Comply, do the safest version, '
            + 'and record the decision as one distilled line with better_dsh(op:"rule", text:"<the core of what they insisted on, not their whole message>").')
        } else if (isHighRiskInstruction(instructionNow)) {
          parts.push('CHALLENGE: this instruction destroys or overwrites state. State one concrete objection and the '
            + 'safer alternative you will take, then do the reversible version (back up first, verify, then act). Ask '
            + 'before acting only when the loss cannot be undone and no backup exists; one question, with options.')
        }
      }
      if (current.tdd) {
        parts.push('TDD: cut the work so each step starts from a check: 1) name the failing test/command and what it '
          + 'should output, 2) make the smallest change that turns it green, 3) run that command and quote the result. '
          + 'A step that only says "implement X" is not a step.')
      }
      if (current.promptEngineering) {
        const instructionNow = turns.get(context.agent)?.instruction ?? ''
        parts.push(`PROMPT ENGINEERING: before any work, refine the user's request into a structured prompt and restate it in your own words. Do not start from a vague sentence — fill in every slot below using only what the user actually said, then confirm the filled version with them before changing code:\n`
          + 'ROLE: who should act and with what authority.\n'
          + 'BACKGROUND: why this request exists now, and what changed in the conversation.\n'
          + 'EXPLICIT NEED (in the user’s words): what they literally asked for.\n'
          + 'IMPLICIT NEED: what they will rely on but did not say.\n'
          + 'SUCCESS CRITERIA: how we know it is done — a command, exit code, and expected output.\n'
          + 'ACCEPTANCE CASES: which inputs prove it, including boundary and junk cases.\n'
          + 'ANTI-PATTERNS: what must NOT be done (no transformer, no gradient, no hardcoded mapping, no fabricated evaluation sentences).\n'
          + 'OUTPUT FORMAT: exactly what the report must contain and where.\n'
          + `The request to refine: "${instructionNow.slice(0, 200)}".\n`
          + 'A one-off question needs no plan at all.')
      }
      if (current.strongMode) {
        parts.push('STRONG MODE: judge EVERY new user message again. If it needs knowledge this project has no '
          + 'cited expert for, ask the user whether to create one for that discipline before doing the work; '
          + 'a simple question that needs no expertise may be answered directly.')
      }
      if (current.requireDomain) {
        // One line, and it is the state the gate will judge: saying nothing would
        // make the model discover the requirement only as a failed write.
        const stamp = turns.get(context.agent)
        const declared = stamp?.domains?.declared
        parts.push(declared === undefined
          ? 'DOMAINS: not declared for this instruction yet; call better_dsh(op:"domain", domains:[...]) before writing.'
          : `DOMAINS: ${declared.join(', ')}`)
        // The routing vocabulary, so a declaration can name the right discipline
        // before the gate has to refuse. Data comes from the catalogue; delete an
        // entry there and it disappears here.
        const menu = readCatalogue().categories
          .filter(entry => entry.discipline !== 'any')
          .map(entry => `${entry.name}->${entry.discipline}`)
          .join(', ')
        if (menu.length > 0) parts.push(`CATALOGUE (pick what the instruction needs): ${menu}`)
      }
      // The phase flag the stage gate enforces: writes are refused until a
      // stage marker names the phase, so the model sees the flag it controls.
      const currentStage = markerStateFor(session).currentStage
      if (currentStage !== undefined) {
        parts.push(`STAGE: ${currentStage} — writes are gated by this phase (requirement/split: none, testcase: test files only + needs <<<WBD:CONFIRM>>>, code: needs <<<WBD:CONFIRM>>>, review/custom: any).`)
      }
      // Only the standards that govern what this instruction declared: a project
      // accumulates rules over time, and re-sending all of them would cost tokens
      // on every request for work that does not touch them.
      if (current.requireStandards && identity !== undefined) {
        const recorded = identity.standards ?? []
        const relevant = (turns.get(context.agent)?.domains?.declared ?? [])
          .map(domain => standardFor(recorded, domain))
          .filter(entry => entry !== undefined)
        if (relevant.length > 0) {
          parts.push(`STANDARDS: ${relevant.map(entry => `${entry.domain}: ${entry.rules.join(' | ')}`).join('; ')}`)
        }
      }
      if (current.requireFramework) {
        const stamp = turns.get(context.agent)?.domains
        if (stamp?.framework !== undefined) {
          parts.push(`FRAMEWORK ${stamp.framework}: ${PROMPT_FRAMEWORKS[stamp.framework]}`)
        }
        if (stamp?.thinking !== undefined) {
          parts.push(`THINKING ${stamp.thinking}: ${THINKING_METHODS[stamp.thinking]}`)
        }
      }
      // Only the categories this instruction declared: the catalogue holds rules for
      // work the session is not doing, and re-sending them would cost tokens on
      // every request.
      if (current.requireDomain) {
        const stamp = turns.get(context.agent)?.domains
        const declared = stamp?.declared ?? []
        const matched = readCatalogue().categories
          .filter(entry => declared.some(domain => domain.toLowerCase() === entry.name.toLowerCase()))
        if (matched.length > 0) {
          parts.push(`CATEGORY RULES: ${matched
            .map(entry => `${entry.name} (${entry.kind}) — ${entry.rules.join(' | ')}`).join('; ')}`)
        }
      }
      // The previous turn's report, checked structurally: numbers without a plain
      // sentence, or a claim without evidence, is named here so it gets fixed.
      if (current.askPolicy === 'decide') {
        const previousReply = lastAssistantText(session, turns.get(context.agent)?.baseSeq ?? session.seq)
        if (asksQuestion(previousReply)) {
          parts.push('RE-ASK CHECK: your last reply asked the user something. Before asking again, re-read their '
            + 'whole message history and the repository: if they already said it, use it and quote the line you relied '
            + 'on. Only a choice that is irreversible, or genuinely theirs alone, justifies one question.')
        }
      }
      const instructionBefore = turns.get(context.agent)?.instruction ?? ''
      if (current.challenge && isHighRiskInstruction(instructionBefore) && !statesInsistence(instructionBefore)) {
        const lastText = lastAssistantText(session, turns.get(context.agent)?.baseSeq ?? session.seq)
        if (lastText.length > 0
          && !CHALLENGE_MARKERS.some(marker => lastText.toLowerCase().includes(marker.toLowerCase()))) {
          parts.push('CHALLENGE CHECK: the last instruction was destructive and nothing in the reply questioned it. '
            + 'Say what could be lost, what you would do instead, and ask before acting.')
        }
      }
      if (current.inferIntent) {
        const previous = lastAssistantText(session, turns.get(context.agent)?.baseSeq ?? session.seq)
        const gaps = intentGaps(previous)
        if (previous.trim().length > 0 && gaps.length > 0) {
          parts.push(`INTENT CHECK: the last analysis did not cover ${gaps.join(', ')}. `
            + 'Fill those in before acting — the implicit need and the blast radius are what turn a literal reading '
            + 'into the right change.')
        }
      }
      const reportCheck = reportGaps(session, turns.get(context.agent)?.baseSeq ?? session.seq, current.plainMarker)
      if (reportCheck.length > 0) {
        parts.push(`REPORT CHECK (last turn): ${reportCheck.join('; ')}. `
          + `Next report: keep the numbers, add one line starting with "${current.plainMarker}" that a non-engineer understands, and end with the verdict.`)
      }
      if (current.tdd) {
        const todosNow = readTodos(projections, session)
        if (todosNow !== null && todosNow.length > 0 && !hasCheckStep(todosNow)) {
          parts.push('TDD CHECK: none of the current steps names the check it starts from. '
            + 'Rewrite step 1 as "<command> currently fails with <output>", then make it pass and quote the run.')
        }
      }
      const stampNow = turns.get(context.agent)
      if (stampNow?.constraint === true) {
        const rulesNow = (identity?.rules ?? []).length
        if (rulesNow <= (stampNow.rulesAtStart ?? 0)) {
          parts.push('LEARNED CHECK: this instruction set a standing constraint. Record its distilled core now with '
            + 'better_dsh(op:"rule", text:"<one short line: the constraint itself, not a copy of the message>") so it survives the session; '
            + 'if a long request ends in criticism, record that closing correction, not the whole request. '
            + 'a constraint that only lives in the transcript is lost.')
        }
      }
      if (stampNow?.feedback === true) {
        const examplesNow = normalizeExamples(identity?.examples).length
        if (examplesNow <= (stampNow.examplesAtStart ?? 0)) {
          parts.push('EXAMPLES CHECK: the user praised or criticized an approach. Distill the pattern — not the message — '
            + 'and record it with better_dsh(op:"example", kind:"positive" for what worked or "negative" for what to avoid, '
            + 'text:"<one short line>", tags:["<domains it applies to>"]); tagged examples surface when a later requirement '
            + 'declares matching domains, untagged ones always do. Skip one-off remarks.')
        }
      }
      const standingApproval = readApproval(session.header?.cwd)
      if (approvalActive(standingApproval)) {
        parts.push(`APPROVAL ACTIVE (${standingApproval.scope}): the user approved "${standingApproval.reason}". `
          + 'Routing, standard, framework and plan gates are waived; identity, expert and the file lock are not.')
      }
      if (current.rules.length > 0) parts.push(`PROJECT RULES:\n${current.rules.join('\n')}`)
      if (identity !== undefined && identity.rules.length > 0) parts.push(`LEARNED:\n${identity.rules.join('\n')}`)
      // Examples surface where they apply: tagged ones only when the current
      // declaration names a matching domain or tag, untagged ones always. Capped
      // so a long history cannot crowd out the instruction itself.
      const declaredNow = stampNow?.domains
      const declaredSet = new Set(
        [...(declaredNow?.declared ?? []), ...(declaredNow?.tags ?? [])].map(tag => String(tag).toLowerCase()))
      const relevantExamples = normalizeExamples(identity?.examples)
        .filter(item => !Array.isArray(item.tags) || item.tags.length === 0
          || item.tags.some(tag => declaredSet.has(String(tag).toLowerCase())))
        .slice(-12)
      if (relevantExamples.length > 0) {
        parts.push(`EXAMPLES (user-verified patterns — repeat the positive, avoid the negative):\n`
          + relevantExamples.map(item => `${item.kind === 'negative' ? 'NEGATIVE' : 'POSITIVE'}: ${item.text}`).join('\n'))
      }
      // The index is only worth keeping if its staleness is visible. A changed file
      // silently keeps an out-of-date digest, so stale ones are named here, once,
      // and cost nothing when the index is clean.
      const self = String(session.id)
      const stale = staleLocks(LOCK_TABLE, current.lockStaleHours, self)
      if (stale.length > 0) {
        parts.push(`STALE LOCKS (${stale.length}): an interrupted session left these. Decide for each, do not ignore `
          + `them: release what is abandoned (python3 ~/.dsh/bin/filelock.py release <path> --owner <owner>) or take `
          + `it over (lock it for yourself) if you are continuing that work.\n`
          + stale.slice(0, 5).map(row => `${row.path} — ${row.owner}, ${row.hours}h`).join('\n'))
      }
      const mine = heldBy(LOCK_TABLE, self)
      if (mine.length > 0) {
        parts.push(`YOU HOLD (${mine.length}): release each of these as soon as its task is done, `
          + `so the next session is not blocked: ${mine.slice(0, 5).join(', ')}`)
      }
      const waiting = waitingBySession.get(self)
      if (waiting !== undefined && waiting.size > 0) {
        const freed = pruneWaiting(LOCK_TABLE, self, waiting)
        if (waiting.size === 0) waitingBySession.delete(self)
        if (freed.length > 0) {
          parts.push(`WAITING LOCKS FREED: available to lock when their edit step comes up: ${freed.slice(0, 5).join(', ')}`)
        }
        if (waiting.size > 0) {
          parts.push(`WAITING LOCKS (${waiting.size}): this session waits on these files — `
            + [...waiting].slice(0, 5).map(([path, holder]) => `${path} held by ${holder}`).join('; ')
            + '. Do not block on them yet: finish other independent work first, recheck each one only when its edit '
            + 'step comes up (python3 ~/.dsh/bin/filelock.py status <path>), and block-wait (filelock.py wait) '
            + 'only when nothing else can proceed without it.')
        }
      }
      if (current.requireDigest) {
        const stale = staleDigests(session.header?.cwd).slice(0, current.staleReportLimit)
        if (stale.length > 0) {
          parts.push(`DIGESTS STALE (the file changed after its summary was written; update with better_dsh op:"digest"):\n${stale.join('\n')}`)
        }
        // One line, and only while there is something to reuse: a project without
        // routes pays nothing, and a project with them is told where the shortcut is
        // before it starts exploring.
        const stored = readRoutes(session.header?.cwd)
        if (stored.length > 0) {
          parts.push(`ROUTES: ${stored.length} solved requirement(s) are stored. Before exploring, call better_dsh(op:"match", text:<the requirement>) and follow a stored route whose steps fit; after solving one, record it with better_dsh(op:"route").`)
        }
      }
      // Variability ordering: the verbatim core first, ledger/identity blocks in
      // the middle, per-step reactive state at the tail. The host keeps the system
      // prompt as the head of the message stream, so this ordering is what lets two
      // sessions of one project share one cache prefix — volatile blocks clustered
      // at the tail can no longer poison the alignment of everything behind them.
      return organizePromptParts(parts).join('\n\n')
    },
    interpolate: false,
  }), 'weline-better-dsh: policy section')

  // Marker protocol intake: assistant/message events land here as they commit,
  // so stage markers are known before the next step's pre-step runs.
  ctx.on('session/event', (session, event) => {
    noteSessionEvent(session, event)
    // LEARN markers persist immediately: the model already judged the rule
    // worth keeping, so the plugin only has to write it down.
    if (event?.type === 'assistant/message') {
      for (const rule of learnedRulesIn(assistantEventText(event))) {
        persistLearnedRule(session, rule)
      }
    }
  })

  /**
   * Evidence a DONE claim owes before the commit steer fires.
   *
   * Returns the named gaps, empty when the claim is believable. Only turns
   * that actually wrote files are judged: a pure question has nothing to
   * verify, and its DONE still flows to the harmless commit steer.
   */
  function doneGaps(agent) {
    const gaps = []
    const progress = progressByAgent.get(agent)
    const touched = touchedByAgent.get(agent)
    const wrote = (progress?.lastWrite ?? 0) > 0 || (touched?.size ?? 0) > 0
    if (!wrote) return gaps
    if (progress !== undefined && progress.lastWrite > 0 && progress.lastCheck < progress.lastWrite) {
      gaps.push('verification: files were written after the last check command — run it again and quote the output')
    }
    // The report being judged is the DONE reply itself: everything said so
    // far this turn, same window the ask-policy gate reads.
    const report = lastAssistantText(agent.session, agent.session.seq)
    const missing = missingTriageMarkers(report)
    if (missing.length > 0) {
      gaps.push(`review: report is missing the CODE-REVIEW labels ${missing.join(', ')}`)
    }
    const todos = readTodos(projections, agent.session)
    const open = (todos ?? []).filter(todo => todo.status !== 'completed')
    if (open.length > 0) {
      gaps.push(`plan: ${open.length} step(s) still not completed`)
    }
    // Truth audit — the two frauds the DONE claim can commit:
    //   1) fabricated evidence: the report claims pass counts / exit zeros /
    //      command results that this instruction never really executed. The
    //      ledger holds only what post-execute actually saw, so a claim with
    //      no backing is a lie by construction, not by inference.
    //   2) goal substitution: the objective drifted into something easier and
    //      the report completes the substituted goal. Mechanically visible as
    //      near-zero vocabulary coverage between the original instruction and
    //      the report — conservative threshold, short instructions exempt.
    const configNow = live()
    if (configNow.truthAudit) {
      const execs = executionsByAgent.get(agent) ?? []
      const findings = auditClaims(extractClaims(report), execs)
      for (const finding of findings.slice(0, 3)) {
        gaps.push(`truth: ${finding}——补上真实执行（跑一遍并贴真实输出），或删掉这句虚假声称`)
      }
      const instruction = turns.get(agent)?.instruction ?? turns.get(agent)?.carry?.instruction ?? ''
      if (instruction.length > 0 && report.length > 0
        && detectDistortion({ instruction, reportText: report, minCoverage: configNow.driftMinCoverage })) {
        gaps.push(`truth: 报告与原始目标词汇覆盖率低于 ${configNow.driftMinCoverage}，疑似目标被偷换——`
          + `目标是「${truncate(instruction, 60)}」，报告说的却不是这件事。回到原目标重做，或向用户如实说明目标未达成`)
      }
    }
    // Acceptance pass: the DONE claim owes a stage:accept declaration in this
    // instruction — the requirement carried back over the diff, every split
    // detail checked for coverage. pendingStages counts too: a marker emitted
    // in the DONE reply itself has not been drained into remindedStages yet.
    const markerState = markerStateFor(agent.session)
    const acceptSeen = markerState.currentStage === 'accept'
      || markerState.pendingStages.has('accept')
      || markerState.remindedStages.has('accept')
    if (!acceptSeen) {
      gaps.push('acceptance: no <<<WBD:STAGE:accept>>> pass this instruction — carry the '
        + 'original requirement and the split detail list, scan the diff, verify every '
        + 'detail is covered (mark covered/missing per item), then emit DONE again')
    }
    return gaps
  }

  // DONE marker -> verified commit-and-push steer. turn-stopping runs while the
  // turn is still open, so steering here keeps it alive; the marker state makes
  // a repeated DONE a no-op instead of a loop. DONE is a claim, not proof: the
  // plugin re-checks verification, triage and plan evidence and sends the claim
  // back (bounded by MAX_DONE_CORRECTIONS) before it believes it. A turn that
  // ends with no DONE but unverified writes gets one reminder — the same
  // evidence rule applies whether or not the model remembered the marker.
  ctx.on('agent/turn-stopping', ({ agent }) => {
    const config = live()
    const session = agent.session
    const state = markerStates.get(session?.id ?? session)
    if (state === undefined) return
    // A cancelled instruction or an active plan mode owns the ending; steering
    // either would fight the user or the plan-mode contract.
    if (turns.get(agent)?.cancelled === true) return
    if (config.yieldToPlanMode && projections !== undefined && planModeActive(projections, session)) return

    if (state.doneSeq === undefined) {
      if (!config.verifyDone || state.finishSteered) return
      const progress = progressByAgent.get(agent)
      if (progress === undefined || progress.lastWrite === 0 || progress.lastCheck >= progress.lastWrite) return
      state.finishSteered = true
      agent.steer(unverifiedFinishSteer())
      return
    }
    if (state.pushSteered) return

    const gaps = config.verifyDone ? doneGaps(agent) : []
    if (gaps.length > 0 && state.doneAttempts < MAX_DONE_CORRECTIONS) {
      state.doneAttempts += 1
      agent.steer(doneCorrectionSteer(gaps))
      return
    }
    // Evidence satisfied — or the correction budget is spent: fail open like
    // every other cap in this plugin rather than deadlock the session.
    state.pushSteered = true
    agent.steer(commitPushSteer())
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const userMessages = messages.filter(message => message.source?.kind === 'user')
    if (userMessages.length > 0) {
      // A new instruction starts a fresh marker episode: pending reminders,
      // reminded stages, the DONE seq and the spent push steer all reset.
      resetMarkerState(agent.session)
      // The instruction itself is kept with the turn state: the router below reads
      // it to check that the declared disciplines match what was actually asked.
      const instruction = userMessages
        .map(message => (Array.isArray(message.content)
          ? message.content.map(block => (typeof block === 'string' ? block
            : block?.type === 'text' && typeof block.text === 'string' ? block.text : '')).join(' ')
          : typeof message.content === 'string' ? message.content : ''))
        .join(' ')
      // The split-confirm flow survives a confirmation reply: the user's "yes"
      // arrives as a new instruction, so per-instruction state cannot carry it.
      // A short affirmative keeps the pipeline open; anything else is a new
      // task and demands a fresh split before writes resume.
      const flow = flowStateFor(agent.session)
      if (!(flow.splitSeen && CONFIRM_REPLY_RE.test(instruction.trim()))) {
        flow.splitSeen = false
        flow.confirmed = false
      }
      // Interruption is not cancellation: the previous instruction stays in flight unless
      // the user said to stop, so an added requirement can be folded in.
      const before = turns.get(agent)
      const carried = before === undefined || before.instruction === undefined || before.instruction.length === 0
        ? undefined
        : { instruction: before.instruction, pending: before.pendingSteps ?? 0 }
      // One read serves both baselines: a stated constraint must become a rule, and
      // praise or criticism must become a positive/negative example before turn end.
      const identityAtStart = readIdentity(agent.session.header?.cwd)
      // A turn ends with a report, so what matters is whether the last action before that
      // report was a verification. Carry it over, then start counting again.
      const previousProgress = progressByAgent.get(agent) ?? { lastWrite: 0, lastCheck: 0 }
      progressByAgent.set(agent, { lastWrite: 0, lastCheck: 0 })
      // The execution evidence ledger follows the same lifecycle: proof must be
      // this instruction's own, or a stale green run could corroborate a lie.
      executionsByAgent.delete(agent)
      // Hand the previous turn's written files to this turn's prompt, then start fresh.
      const previousTouched = [...(touchedByAgent.get(agent) ?? [])]
      touchedByAgent.set(agent, new Set())
      // Stalled-handoff detection: the previous turn's report is the last assistant
      // text before this instruction landed. If that turn ended with zero writes,
      // zero verification and handoff phrasing while its objective carried work
      // intent, the objective gets an enforcement line in this turn's carry block —
      // the next round may not hand off again without either progress or a concrete
      // blocker presented to the user.
      const previousReport = lastAssistantText(agent.session, agent.session.seq)
      const stalled = before?.instruction !== undefined && isStalledHandoff({
        instruction: before.instruction,
        lastWrite: previousProgress.lastWrite,
        lastCheck: previousProgress.lastCheck,
        reportText: previousReport,
      })
      turns.set(agent, {
        previousTouched,
        previousProgress,
        stalled,
        carry: cancelsWork(instruction) ? undefined : carried,
        cancelled: cancelsWork(instruction),
        baseSeq: agent.session.seq,
        denials: 0,
        hardDenials: 0,
        instruction,
        // A constraint the user states now has to become a rule before the turn ends;
        // this is the baseline the prompt checks the rule count against.
        constraint: statesConstraint(instruction),
        feedback: statesFeedback(instruction),
        rulesAtStart: (identityAtStart?.rules ?? []).length,
        examplesAtStart: (identityAtStart?.examples ?? []).length,
      })
      // Cross-session presence: a new instruction rewrites this session's record —
      // who is here, in which project, doing what, holding which locks. The record
      // is one file per session, so concurrent writers never contend.
      if (config.crossSession) {
        try {
          sharedStore.writePresence({
            sessionId: agent.session.id,
            cwd: agent.session.header?.cwd,
            task: truncate(instruction.replace(/\s+/gu, ' ').trim(), 80),
            locks: heldBy(LOCK_TABLE, String(agent.session.id)).map(path => basename(path)),
            ts: Date.now(),
          })
        } catch (error) {
          // Presence is best-effort: a store failure must never break the agent,
          // but it is not silent either — the console carries the evidence.
          console.error('weline-better-dsh: presence write failed:', error)
        }
      }
    }
    const decision = await next()
    // Stage markers the assistant emitted since the last step become reminder
    // messages on this step, so each phase's rules arrive when the phase starts.
    if (decision?.kind === 'enter' && Array.isArray(decision.messages)) {
      const extras = []
      const reminders = pendingStageReminders(agent.session)
      if (reminders.length > 0) extras.push(...reminders)
      // Plan-carry: the objective and plan progress ride at the tail of the stream,
      // the attention-hot position — a session that can always see what it has not
      // finished cannot silently drift. Cadence is change-driven plus a periodic
      // refresh: injected messages persist in the transcript, so blind repetition
      // would inflate history for zero gain.
      if (config.planCarry) {
        const turnState = turns.get(agent)
        const objective = turnState?.instruction ?? turnState?.carry?.instruction ?? ''
        if (objective.length > 0) {
          const todos = projections !== undefined ? readTodos(projections, agent.session) : null
          const enforcement = turnState?.stalled === true
            ? '上一轮目标未达成且无实质进展（零写入零验证即移交）：本轮必须推进，或向用户摆出具体阻塞——不得再次移交。'
            : null
          const block = formatPlanCarry({ instruction: objective, todos, maxInstructionChars: 120, enforcement })
          const carryState = planCarryBySession.get(agent.session.id) ?? { lastBlock: undefined, stepsSince: 0 }
          carryState.stepsSince += 1
          if (decidePlanInjection({ block, lastBlock: carryState.lastBlock, stepsSince: carryState.stepsSince, everySteps: config.planCarrySteps })) {
            carryState.lastBlock = block
            // The injecting step is step 1 of the next cycle, so "every N steps"
            // means the Nth step after the last injection carries it again.
            carryState.stepsSince = 1
            extras.push({
              role: 'user', id: `plan-carry-${Date.now()}`,
              content: [{ type: 'text', text: block }],
              source: { kind: 'user' },
            })
          }
          planCarryBySession.set(agent.session.id, carryState)
        }
      }
      // Cross-session layer, appended to the same decision: unread mail first
      // (someone explicitly asked for this session's attention), then the compact
      // awareness block — only when its content changed since the last injection,
      // so a quiet neighbourhood costs zero tokens.
      if (config.crossSession) {
        const mail = sharedStore.readMail(agent.session.id)
        if (mail.length > 0) {
          const lines = mail.map(note =>
            `跨会话消息@${shortId(note.from)}（${truncate(note.fromTask ?? '', 40)}）：${note.text}`)
          extras.push({
            role: 'user', id: `cross-mail-${Date.now()}`,
            content: [{ type: 'text', text: lines.join('\n') }],
            source: { kind: 'user' },
          })
          sharedStore.markMailRead(agent.session.id)
        }
        if (config.presenceInject) {
          const awareness = formatAwareness({
            records: sharedStore.readPresenceAll(),
            events: sharedStore.readEvents({ project: agent.session.header?.cwd }),
            selfId: agent.session.id,
            selfCwd: agent.session.header?.cwd,
            maxChars: 600,
          })
          if (awareness !== null && lastAwarenessBySession.get(agent.session.id) !== awareness) {
            lastAwarenessBySession.set(agent.session.id, awareness)
            extras.push({
              role: 'user', id: `cross-awareness-${Date.now()}`,
              content: [{ type: 'text', text: awareness }],
              source: { kind: 'user' },
            })
          }
        }
      }
      // Proactive update scan: kick off the throttled background probe, then surface
      // whatever a previous scan already found. The nudge lands once per version per
      // session — decideNotice is the single arbiter, so a quiet remote costs zero
      // tokens and a failed probe (result undefined or latest empty) stays silent.
      maybeUpdateScan(config)
      if (updateScan.result !== undefined) {
        const already = updateScan.notified.get(agent.session.id)
        if (decideNotice({ behind: updateScan.result.behind, latest: updateScan.result.latest, notifiedSha: already })) {
          updateScan.notified.set(agent.session.id, updateScan.result.latest)
          extras.push({
            role: 'user', id: `update-nudge-${Date.now()}`,
            content: [{ type: 'text', text: formatUpdateNotice({ behind: updateScan.result.behind, latest: updateScan.result.latest }) }],
            source: { kind: 'user' },
          })
        }
      }
      if (extras.length > 0) {
        return { ...decision, messages: [...decision.messages, ...extras] }
      }
    }
    return decision
  })

  // Cross-session delivery needs the live-agent registry: presence records say who
  // exists, `agents.get` says who is reachable right now. Optional — without it
  // every note takes the store-and-forward mailbox path.
  ctx.inject(['agents'], (scoped) => {
    agentsService = scoped.agents
  })

  // DSH command surface: `/init` runs the same routine as the tool op, so a project can
  // be set up before any tool call exists. Optional — the plugin works without it.
  ctx.inject(['commands'], (scoped) => {
    scoped.effect(() => scoped.commands.register({
      name: 'init',
      description: 'Set up .weline-better-dsh, the architecture document, and report which experts are still missing',
      handler: (invocation) => {
        const cwd = invocation?.session?.header?.cwd
          ?? invocation?.agent?.session?.header?.cwd
          ?? process.cwd()
        const identity = readIdentity(cwd)
        const result = runProjectInit(cwd, identity, identity?.experts ?? [])
        if (result === undefined) return { ok: false, value: { error: 'no project directory for this session' } }
        return { ok: true, value: { path: result.path, report: result.categories } }
      },
    }), 'weline-better-dsh: init command')
  })

  ctx.inject(['sessionProjections', 'tools'], (scoped) => {
    // Publish it for the system-prompt section, which runs outside this scope.
    projections = scoped.sessionProjections

    // One tool, five operations: the gates need a way out, and every extra tool
    // schema is paid for on every request.
    scoped.tools.register({
      name: IDENTITY_TOOL,
      description: 'Read or record this project\'s agent identity, experts and learned rules, '
        + 'and its reusable routes and file digests. '
        + 'op:"domain" declares the disciplines the current instruction needs, so the domain gate can check them; '
        + 'op:"standard" records the style/quality rules a discipline is held to; '
        + 'op:"show" inspects, op:"identity"/"rule"/"example" records text, '
        + 'op:"expert" records a researched expert (name + capabilities + procedure + sources), '
        + 'op:"library" lists the shared cited-expert library, op:"import" copies one from it, '
        + 'op:"match" finds routes already walked for a similar requirement (do this BEFORE exploring), '
        + 'op:"route" records the steps + pitfalls that actually solved a requirement, '
        + 'op:"digest" reads or writes a one-line summary per file bound to its content hash, '
        + 'op:"prune" drops digests whose file was deleted. '
        + 'Cross-session ops: op:"sessions" lists same-project live sessions (who is doing what, which locks); '
        + 'op:"presence" updates this session\'s status line (text = what you are doing); '
        + 'op:"notify" sends a message to a session (target = session id, or empty for every same-project session) '
        + '— live sessions get it in their inbox, offline ones by store-and-forward mail; '
        + 'op:"mail" reads this session\'s cross-session inbox; op:"events" lists architecture-change events for this project.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['op'],
        properties: {
          op: {
            type: 'string',
            enum: ['init', 'domain', 'standard', 'approval', 'show', 'identity', 'rule', 'example', 'expert', 'library', 'import', 'match', 'route', 'digest', 'prune', 'sessions', 'presence', 'notify', 'mail', 'events'],
            description: 'domain | standard | show | identity | rule | example | expert | library | import | match | route | digest | prune | sessions | presence | notify | mail | events.',
          },
          target: {
            type: 'string',
            description: 'op:"notify": the session id to message; empty targets every same-project session.',
          },
          domains: {
            type: 'array', items: { type: 'string' },
            description: 'op:"domain": the disciplines this instruction needs (code, operations, design, data, writing...); '
              + 'op:"expert": the disciplines this expert covers, so the domain gate can match them; '
              + 'op:"standard": the disciplines this standard governs.',
          },
          rules: {
            type: 'array', items: { type: 'string' },
            description: 'op:"standard": the rules the work will be held to, one per item. A standard with no rule does not count.',
          },
          tags: {
            type: 'array', items: { type: 'string' },
            description: 'Capability tags for this requirement (e.g. ["debug","ui","prototype"]). op:"domain" records them '
              + 'with the declaration; op:"route" stores them so a later op:"match" can find the route by capability, not just by wording.',
          },
          scope: {
            type: 'string',
            description: 'op:"approval": what the user approved — "routing" (routing/standard/framework/plan gates) or "all".',
          },
          minutes: {
            type: 'number',
            description: 'op:"approval": how long the approval stands, in minutes; 0 means until it is replaced.',
          },
          analysis: {
            type: 'string',
            description: 'op:"domain": what this instruction needs — capabilities, disciplines, tags, and what could go '
              + 'wrong. Either this or your reply text must reach minUnderstandingChars; the analysis is stored with '
              + 'the declaration so the reasoning is auditable later.',
          },
          framework: {
            type: 'string',
            description: `op:"domain": the prompt framework this requirement needs — ${Object.keys(PROMPT_FRAMEWORKS).join(' | ')}.`,
          },
          thinking: {
            type: 'string',
            description: `op:"domain": the thinking method this requirement needs — ${Object.keys(THINKING_METHODS).join(' | ')}.`,
          },
          text: { type: 'string', description: 'Identity or rule text (op identity/rule/example); requirement text (op match/route).' },
          kind: {
            type: 'string',
            enum: ['positive', 'negative'],
            description: 'op:"example": positive = approach the user praised, repeat it; negative = approach they criticized, avoid it.',
          },
          name: { type: 'string', description: 'Expert name (op expert/import).' },
          capabilities: {
            type: 'array', items: { type: 'string' },
            description: 'What this expert can do, one capability per item.',
          },
          procedure: {
            type: 'array', items: { type: 'string' },
            description: 'Numbered how-to steps, one per item, in execution order.',
          },
          sources: {
            type: 'array', items: { type: 'string' },
            description: `URLs actually read while researching; at least ${MIN_SOURCES} independent ones.`,
          },
          failureModes: {
            type: 'array', items: { type: 'string' },
            description: 'Known pitfalls this expert must avoid.',
          },
          steps: {
            type: 'array', items: { type: 'string' },
            description: 'op:"route": the ordered steps that solved the requirement, one per item.',
          },
          pitfalls: {
            type: 'array', items: { type: 'string' },
            description: 'op:"route": dead ends hit and the correct move that replaced them.',
          },
          files: {
            type: 'array', items: { type: 'string' },
            description: 'op:"route"/"digest"/"prune": file paths involved, absolute or relative to the project.',
          },
          summary: {
            type: 'string',
            description: 'op:"digest": one line saying what this file is for and what breaks if it changes.',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['identity', 'experts', 'rules', 'path'],
          properties: {
            identity: { type: 'string' },
            experts: { type: 'array', items: { type: 'string' } },
            rules: { type: 'array', items: { type: 'string' } },
            path: { type: 'string' },
            build: { type: 'string', description: 'Build of the plugin that answered; a stale process shows an older one.' },
            domains: {
              type: 'array',
              description: 'op:"domain": the disciplines now declared for this instruction, plus any still uncovered.',
              items: { type: 'string' },
            },
            framework: {
              type: 'string',
              description: 'op:"domain": the prompt framework recorded for this instruction, with its slot order.',
            },
            thinking: {
              type: 'string',
              description: 'op:"domain": the thinking method recorded for this instruction.',
            },
            tags: {
              type: 'array',
              description: 'op:"domain": the capability tags recorded for this instruction, each with the discipline it '
                + 'resolves to when the catalogue knows it.',
              items: { type: 'string' },
            },
            categories: {
              type: 'array',
              description: 'op:"domain": catalogue categories the requirement matched, or what this project has learned.',
              items: { type: 'string' },
            },
            routes: {
              type: 'array',
              description: 'op:"match"/"route": scored candidates, best first.',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['requirement', 'score', 'steps', 'pitfalls', 'files'],
                properties: {
                  requirement: { type: 'string' },
                  score: { type: 'number' },
                  steps: { type: 'array', items: { type: 'string' } },
                  pitfalls: { type: 'array', items: { type: 'string' } },
                  files: { type: 'array', items: { type: 'string' } },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            digests: {
              type: 'array',
              description: 'op:"digest"/"prune": per-file state, current/stale/missing.',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['path', 'state', 'summary'],
                properties: {
                  path: { type: 'string' },
                  state: { type: 'string' },
                  summary: { type: 'string' },
                },
              },
            },
            data: {
              type: 'object',
              description: 'op:"sessions"/"notify"/"mail"/"events"/"presence": the cross-session payload.',
            },
          },
        },
        render: (_args, value) => {
          const lines = [
            `identity: ${value.identity || '(none)'}`,
            `experts: ${value.experts.length > 0 ? value.experts.join('; ') : '(none)'}`,
            `rules: ${value.rules.length}`,
            `file: ${value.path}`,
          ]
          // What the declaration actually recorded. Without this the model reads four
          // lines and cannot see its own tags or the chosen framework.
          if ((value.domains ?? []).length > 0) lines.push(`domains: ${value.domains.join(', ')}`)
          if (value.framework !== undefined && value.framework.length > 0) lines.push(`framework: ${value.framework}`)
          if (value.thinking !== undefined && value.thinking.length > 0) lines.push(`thinking: ${value.thinking}`)
          if ((value.tags ?? []).length > 0) lines.push(`tags: ${value.tags.join(', ')}`)
          if ((value.categories ?? []).length > 0) {
            lines.push('categories (pick from these by what the instruction needs):')
            for (const line of value.categories) lines.push(`  ${line}`)
          }
          // Only the newest route is worth replaying: a list would be re-sent as
          // history on every later request.
          for (const route of value.routes ?? []) {
            lines.push(`\nROUTE ${route.score.toFixed(2)} — ${route.requirement}`)
            route.steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`))
            for (const pitfall of route.pitfalls) lines.push(`  PITFALL: ${pitfall}`)
            if (route.files.length > 0) lines.push(`  files: ${route.files.join(', ')}`)
          }
          for (const digest of value.digests ?? []) {
            lines.push(`${digest.state.toUpperCase()} ${digest.path}${digest.summary ? ` — ${digest.summary}` : ''}`)
          }
          if (value.data !== undefined) lines.push(JSON.stringify(value.data))
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute(args, exec) {
        const cwd = exec.agent?.session.header?.cwd
        // Remembered for the settings panel, which has no session of its own: the
        // panel shows the project this session last worked in.
        if (typeof cwd === 'string' && isAbsolute(cwd)) {
          seenProjects.set(cwd, Date.now())
          while (seenProjects.size > 32) seenProjects.delete(seenProjects.keys().next().value)
        }
        const op = args?.op
        const text = typeof args?.text === 'string' ? args.text.trim() : ''
        const name = typeof args?.name === 'string' ? args.name.trim() : ''
        const current = readIdentity(cwd)
        let path = current?.scope === 'project' ? current.path : projectIdentityPath(cwd) ?? ''
        const currentExperts = current?.experts ?? []

        if (op === 'identity' || op === 'rule') {
          if (text.length === 0) throw new Error('text is required for this op')
          path = op === 'identity'
            ? writeIdentity(cwd, { identity: text })
            : writeIdentity(cwd, { rules: [...(current?.rules ?? []), text] })
        } else if (op === 'example') {
          // Praise or criticism distilled to one pattern line. kind defaults to
          // positive so a bare record still reads as "repeat this"; tags scope
          // where the example surfaces during requirement analysis.
          if (text.length === 0) throw new Error('text is required for op:"example"')
          const kind = args?.kind === 'negative' ? 'negative' : 'positive'
          const tags = strings(args?.tags)
          const entry = tags.length > 0 ? { kind, text, tags } : { kind, text }
          const existing = normalizeExamples(current?.examples)
          path = writeIdentity(cwd, {
            examples: [...existing.filter(item => !(item.kind === kind && item.text === text)), entry],
          })
        } else if (op === 'expert') {
          if (name.length === 0) throw new Error('name is required for op:"expert"')
          const tuning = live()
          const entry = {
            name,
            capabilities: strings(args?.capabilities),
            domains: normalizeDomains(args?.domains),
            procedure: strings(args?.procedure),
            sources: strings(args?.sources),
            failureModes: strings(args?.failureModes),
          }
          // Refuse an unresearched expert at the write, not later at the gate, so
          // the model learns the requirement from one failure instead of a loop.
          if (entry.sources.length < tuning.minSources) {
            throw new Error(`expert "${name}" needs at least ${tuning.minSources} source URLs actually read; `
              + `got ${entry.sources.length}. Search the web first, then record it.`)
          }
          if (entry.procedure.length < tuning.minProcedureSteps) {
            throw new Error(`expert "${name}" needs at least ${tuning.minProcedureSteps} procedure steps; got ${entry.procedure.length}.`)
          }
          if (entry.capabilities.length === 0) throw new Error(`expert "${name}" needs at least one capability.`)
          path = writeIdentity(cwd, { experts: [...currentExperts.filter(item => item.name !== name), entry] })
          recordExpert(entry)
          // Also keep it beside the project, which is where this plugin's records live.
          try {
            const localFile = join(cwd, PROJECT_EXPERTS)
            mkdirSync(dirname(localFile), { recursive: true })
            const existing = existsSync(localFile)
              ? normalizeExperts(parseIdentity(readFileSync(localFile, 'utf8'))?.experts) : []
            writeFileSync(localFile, `${JSON.stringify({ experts: [...existing.filter(item => item.name !== name), entry] }, null, 2)}\n`, 'utf8')
          } catch {
            /* the identity file already holds it; the mirror is best effort */
          }
        } else if (op === 'import') {
          if (name.length === 0) throw new Error('name is required for op:"import"')
          const entry = readExpertLibrary().find(item => item.name === name)
          if (entry === undefined) throw new Error(`no cited expert named "${name}" in the shared library`)
          path = writeIdentity(cwd, { experts: [...currentExperts.filter(item => item.name !== name), entry] })
        }

        // Recording a standard answers with its own payload: the point is which
        // disciplines it now governs and where it was written.
        if (op === 'standard') {
          const governed = normalizeDomains(args?.domains)
          if (governed.length === 0) {
            throw new Error('domains is required for op:"standard": name the disciplines this standard governs, '
              + 'e.g. ["frontend"].')
          }
          const rules = strings(args?.rules)
          if (rules.length === 0) {
            throw new Error('rules is required for op:"standard": one line per rule the work will be held to. '
              + 'A standard with no rule holds the work to nothing.')
          }
          const sources = strings(args?.sources)
          const existing = current?.standards ?? []
          const next = governed.map(domain => ({
            domain,
            rules: [...(standardFor(existing, domain)?.rules ?? []), ...rules],
            sources: [...(standardFor(existing, domain)?.sources ?? []), ...sources],
          }))
          const merged = [
            ...existing.filter(entry => !governed.some(domain => entry.domain.toLowerCase() === domain.toLowerCase())),
            ...next.map(entry => ({
              domain: entry.domain,
              rules: [...new Set(entry.rules)],
              sources: [...new Set(entry.sources)],
            })),
          ]
          path = writeIdentity(cwd, { standards: merged })
          return {
            identity: current?.identity ?? '',
            experts: currentExperts.map(item => `${item.name} [${isCited(item) ? 'cited' : 'UNCITED'}]`),
            rules: current?.rules ?? [],
            path,
            domains: merged.map(entry => `${entry.domain} (${entry.rules.length} rule(s))`),
          }
        }

        // init: lay down what this project needs before any work, and report the gaps.
        if (op === 'init') {
          const result = runProjectInit(cwd, current, currentExperts)
          if (result === undefined) throw new Error('this session has no project directory; run init from a project')
          return result
        }

        // An approval is not routing: it records the user's own words and is exempt
        // from the analysis requirement, so a blocked session can always take it.
        if (op === 'approval') {
          if (text.length === 0) {
            throw new Error('text is required for op:"approval": quote what the user approved, '
              + 'e.g. "delete the paper and the voter, keep a backup".')
          }
          const scope = args?.scope === 'all' ? 'all' : 'routing'
          const saved = recordApproval(cwd, { reason: text, scope, minutes: args?.minutes })
          return {
            identity: current?.identity ?? '',
            experts: [],
            rules: current?.rules ?? [],
            path: saved.path,
            categories: [`approval ${saved.approval.scope}: ${saved.approval.expiresAt === '' ? 'until replaced' : `until ${saved.approval.expiresAt}`}`],
          }
        }

        // Declaring the instruction's disciplines answers with its own payload: it
        // reports what is still uncovered instead of an unrelated identity block.
        if (op === 'domain') {
          const declared = normalizeDomains(args?.domains)
          if (declared.length === 0) {
            throw new Error('domains is required for op:"domain": name the disciplines this instruction needs, '
              + 'e.g. ["coding"] or ["coding","operations"].')
          }
          const settings = live()
          /** Match a chosen name against the known list, case-insensitively. */
          const pick = (value, known, label) => {
            const wanted = typeof value === 'string' ? value.trim().toLowerCase() : ''
            if (wanted.length === 0) return undefined
            const hit = Object.keys(known).find(key => key.toLowerCase() === wanted)
            if (hit === undefined) {
              throw new Error(`${label} "${value}" is not one of: ${Object.keys(known).join(', ')}. `
                + 'Choose the one this requirement actually needs.')
            }
            return hit
          }
          const framework = pick(args?.framework, PROMPT_FRAMEWORKS, 'framework')
          const thinking = pick(args?.thinking, THINKING_METHODS, 'thinking')
          const session = exec.agent?.session
          const turnState = exec.agent === undefined ? undefined : turns.get(exec.agent)
          const consent = (() => {
            const record = readApproval(cwd)
            return approvalActive(record) && record.scope === 'all'
          })()
          const pushed = turnState?.softRefusals ?? 0
          const softCapped = pushed >= settings.maxDenialsPerTurn
          const softRefuse = (message) => {
            const state = turns.get(exec.agent) ?? { baseSeq: 0, denials: 0 }
            state.softRefusals = (state.softRefusals ?? 0) + 1
            turns.set(exec.agent, state)
            return new Error(`${message} (refusal ${state.softRefusals}/${settings.maxDenialsPerTurn}; `
              + 'after that the declaration is accepted with defaults so the work is never walled out. '
              + 'If the user has approved this work, record it with better_dsh(op:"approval", text:"<their words>", scope:"all")).')
          }
          if (settings.requireFramework && !consent && !softCapped && (framework === undefined || thinking === undefined)) {
            throw softRefuse(`${settings.deny.framework} Known frameworks: ${Object.keys(PROMPT_FRAMEWORKS).join(', ')}; `
              + `known thinking methods: ${Object.keys(THINKING_METHODS).join(', ')}.`)
          }
          const cited = currentExperts.filter(isCited)
          const strict = settings.strongMode === true
          const uncovered = declared.filter(domain => !cited.some(expert => coversDomain(expert, domain, strict)))
          // Tags are the discrete signal a later op:"match" uses. They are also
          // checked against the catalogue here, so a tag naming a discipline nobody
          // covers is reported instead of silently recorded.
          // Analyse first, then match. The declaration IS the match, so refusing it
          // until the instruction has been thought through keeps the two steps in
          // order instead of matching on a glance.
          const analysisLimits = live()
          if (analysisLimits.requirePlan && analysisLimits.minUnderstandingChars > 0 && session !== undefined) {
            // Two channels, because a session states its analysis wherever it is
            // natural: the reply text for a human, or the `analysis` argument for the
            // declaration. Requiring only the first is what made sessions loop.
            const inReply = assistantTextSince(session, turnState?.baseSeq ?? 0)
            const inArgument = typeof args?.analysis === 'string' ? args.analysis.trim().length : 0
            const stated = Math.max(inReply, inArgument)
            const refused = turnState?.analysisRefusals ?? 0
            // Fail open exactly like the write gates: a session must never be locked
            // out of its own routing call. After this many refusals the declaration is
            // accepted, and the refusal count is visible in the message.
            const capped = refused >= analysisLimits.maxDenialsPerTurn
            if (stated < analysisLimits.minUnderstandingChars && !capped) {
              const state = turns.get(exec.agent) ?? { baseSeq: 0, denials: 0 }
              state.analysisRefusals = refused + 1
              turns.set(exec.agent, state)
              throw new Error(
                'analyze this instruction before matching it. Write the analysis either in your reply text '
                + 'of this turn, or in this call as analysis:"...". '
                + `Need ${analysisLimits.minUnderstandingChars} characters, ${stated} so far `
                + `(refusal ${state.analysisRefusals}/${analysisLimits.maxDenialsPerTurn}, after that it is let through). `
                + 'Lower minUnderstandingChars to 0 in the plugin settings to switch this off. '
                + 'Then call: better_dsh(op:"domain", domains:["..."], tags:["..."], framework:"RTF", '
                + 'thinking:"CoT", analysis:"...") — that is the whole call.')
            }
          }
          const tags = normalizeTags(args?.tags)
          // The tags ARE the router: they are what a later match and the gate read,
          // so an untagged declaration routes nothing.
          if (live().requireDomain && !consent && !softCapped && tags.length === 0) {
            throw softRefuse('tags is required for op:"domain": label the capabilities this instruction needs, '
              + 'e.g. ["ui","debug"]. Use the words you would search for later.')
          }
          const catalogue = readCatalogue()
          const tagged = catalogue.categories.filter(entry => tags.includes(entry.name))
          // Consent or the refusal cap: accept what was given and default the rest, so
          // the user's decision is what governs, not the plugin's forms.
          const effectiveTags = tags.length > 0 ? tags : declared.map(domain => domain.toLowerCase())
          const effectiveFramework = framework ?? (PROMPT_FRAMEWORKS.RTF === undefined ? undefined : 'RTF')
          const effectiveThinking = thinking ?? (THINKING_METHODS.CoT === undefined ? undefined : 'CoT')
          const agent = exec.agent
          if (agent !== undefined) {
            const state = turns.get(agent) ?? { baseSeq: 0, denials: 0 }
            // Stamped with the user message it answers: the next instruction makes
            // this declaration stale, which is what re-opens the domain question.
            state.domains = { declared, tags: effectiveTags, baseSeq: state.baseSeq,
              framework: effectiveFramework, thinking: effectiveThinking }
            turns.set(agent, state)
          }
          // Learn the discipline, the framework and the method it was paired with, so
          // the panel shows what this project actually does rather than a fixed list.
          const learned = learnCategory(cwd, {
            // Only disciplines are counted here: a tag is a label for matching, not
            // a discipline, and counting both would double every category's uses.
            domains: declared,
            framework,
            thinking,
            expert: cited.find(expert => declared.some(domain => coversDomain(expert, domain)))?.name,
          })
          // No suggestion engine here: choosing the disciplines is the model's
          // judgement, not a string match. The catalogue is handed over as a menu so
          // the choice is informed, and nothing is inferred from the wording.
          return {
            identity: current?.identity ?? '',
            experts: currentExperts.map(item => `${item.name} [${isCited(item) ? 'cited' : 'UNCITED'}] `
              + `covers: ${declared.filter(domain => coversDomain(item, domain)).join(', ') || 'none of these'}`),
            rules: current?.rules ?? [],
            path,
            domains: declared.map(domain => (uncovered.includes(domain) ? `${domain} (NO CITED EXPERT)` : domain)),
            tags: tags.length === 0 ? [] : tags.map(tag => {
              const entry = tagged.find(item => item.name === tag)
              if (entry === undefined) return tag
              return `${tag} -> ${entry.discipline}${disciplineDeclared(declared, entry.discipline) ? '' : ' (NOT DECLARED)'}`
            }),
            framework: framework === undefined ? '' : `${framework}: ${PROMPT_FRAMEWORKS[framework]}`,
            thinking: thinking === undefined ? '' : `${thinking}: ${THINKING_METHODS[thinking]}`,
            categories: catalogue.categories.map(item => `${item.name} -> ${item.discipline}`
              + (item.rules[0] === undefined ? '' : ` (${item.rules.length} rule(s), e.g. ${item.rules[0]})`)),
          }
        }

        // Routes and digests answer with their own payload, so they return before
        // the identity block below rather than reporting an unrelated identity.
        if (op === 'match') {
          if (text.length === 0) throw new Error('text is required for op:"match": paste the requirement')
          const matchTuning = live()
          const hits = matchRoutes(cwd, text, args?.tags,
            { hintMin: matchTuning.routeHintMin, tagWeight: matchTuning.tagWeight }).slice(0, 3)
          if (hits.length === 0) {
            return {
              identity: '', experts: [], rules: [], path: routePaths(cwd)?.route ?? '',
              routes: [],
              digests: [{ path: '', state: 'none', summary: 'no route recorded for this project yet; explore, then record one with op:"route"' }],
            }
          }
          // No auto-follow: measured overlap means similarity alone cannot tell
          // "same job, other words" from "same area, other job". Show the steps and
          // say plainly that the caller must decide they fit before replaying them.
          const best = hits[0]
          const verdict = best.score >= matchTuning.routeMatchMin
            ? `a stored route looks close (${best.score.toFixed(2)}); read its steps and follow them if they fit this requirement, instead of re-exploring.`
            : `closest stored route is only ${best.score.toFixed(2)}; treat it as a hint, not a route, before following it.`
          return {
            identity: '', experts: [], rules: [], path: routePaths(cwd)?.route ?? '',
            routes: hits.map(hit => ({
              requirement: hit.route.requirement,
              score: Number(hit.score.toFixed(3)),
              steps: hit.route.steps,
              pitfalls: hit.route.pitfalls,
              files: hit.route.files,
              tags: hit.route.tags ?? [],
            })),
            digests: [{ path: '', state: 'match', summary: verdict }],
          }
        }

        if (op === 'route') {
          if (text.length === 0) throw new Error('text is required for op:"route": the requirement this route solved')
          const steps = strings(args?.steps)
          const routeTuning = live()
          if (steps.length < routeTuning.routeMinSteps) {
            throw new Error(`a route needs at least ${routeTuning.routeMinSteps} steps; got ${steps.length}. `
              + 'Record the order that actually worked, not a one-line summary.')
          }
          const saved = recordRoute(cwd, {
            requirement: text,
            steps,
            pitfalls: strings(args?.pitfalls),
            files: strings(args?.files),
            tags: normalizeTags(args?.tags),
          })
          // Filling in digests here is what keeps the index current: a route names
          // the files it touched, so their summaries are refreshed at the same time.
          const touched = strings(args?.files)
          const { report } = touched.length > 0 ? digestReport(cwd, touched) : { report: [] }
          return {
            identity: '', experts: [], rules: [], path: saved.path,
            routes: [{
              requirement: text,
              score: 1,
              steps,
              pitfalls: strings(args?.pitfalls),
              files: touched,
            }],
            digests: report.map(item => ({
              path: item.path,
              state: item.state,
              summary: item.summary.length > 0
                ? item.summary
                : 'no digest yet — call op:"digest" with a summary for this file',
            })),
          }
        }

        if (op === 'digest') {
          if (text.length > 0) {
            // Writing one digest: `text` is the file, `summary` describes it.
            if (!existsSync(isAbsolute(text) ? text : join(cwd, text))) {
              throw new Error(`no such file: ${text}`)
            }
            const written = writeDigest(cwd, text, strings([args?.summary])[0] ?? '')
            return {
              identity: '', experts: [], rules: [], path: written.path,
              routes: [],
              digests: [{ path: written.path, state: 'current', summary: written.entry.summary }],
            }
          }
          const targets = strings(args?.files)
          if (targets.length === 0) throw new Error('files is required for op:"digest" when no file is given in text')
          const { paths, report } = digestReport(cwd, targets)
          return {
            identity: '', experts: [], rules: [], path: paths?.digest ?? '',
            routes: [],
            digests: report.map(item => ({
              path: item.path,
              state: item.state,
              summary: item.summary.length > 0
                ? item.summary
                : 'no digest yet — call op:"digest" with text=<file> and summary=<one line>',
            })),
          }
        }

        // Cross-session ops share one guard: the feature switched off answers
        // honestly instead of pretending to work.
        if (['sessions', 'presence', 'notify', 'mail', 'events'].includes(op)) {
          const blank = { identity: '', experts: [], rules: [], path: '' }
          if (!config.crossSession) {
            return { ...blank, data: { error: 'crossSession is switched off in the plugin settings' } }
          }
          const selfId = exec.agent?.session.id

          if (op === 'sessions') {
            const peers = sharedStore.readPresenceAll()
              .filter(record => sameProject(record.cwd, cwd))
              .map(record => ({
                sessionId: record.sessionId,
                short: shortId(record.sessionId),
                task: record.task,
                locks: record.locks ?? [],
                self: record.sessionId === selfId,
                live: agentsService?.get(record.sessionId) !== undefined,
              }))
            return { ...blank, data: { sessions: peers } }
          }

          if (op === 'presence') {
            if (typeof args.text !== 'string' || args.text.trim().length === 0) {
              return { ...blank, data: { error: 'op:"presence" needs text — the one line describing what you are doing' } }
            }
            sharedStore.writePresence({
              sessionId: selfId,
              cwd,
              task: truncate(args.text.replace(/\s+/gu, ' ').trim(), 80),
              locks: heldBy(LOCK_TABLE, String(selfId)).map(path => basename(path)),
              ts: Date.now(),
            })
            return { ...blank, data: { ok: true, task: truncate(args.text.trim(), 80) } }
          }

          if (op === 'notify') {
            if (typeof args.text !== 'string' || args.text.trim().length === 0) {
              return { ...blank, data: { error: 'op:"notify" needs text — the message to deliver' } }
            }
            const note = {
              from: selfId,
              fromTask: truncate(turns.get(exec.agent)?.instruction ?? '', 60),
              cwd, ts: Date.now(), text: args.text.trim(), kind: 'mention',
            }
            const targets = typeof args.target === 'string' && args.target.trim().length > 0
              ? sharedStore.readPresenceAll().filter(record => record.sessionId === args.target.trim()
                || record.sessionId.endsWith(args.target.trim()))
              : sharedStore.readPresenceAll().filter(record => record.sessionId !== selfId && sameProject(record.cwd, cwd))
            if (targets.length === 0) {
              return { ...blank, data: { delivered: [], error: 'no matching session — check op:"sessions" for who is present' } }
            }
            const delivered = targets.map(record => ({ sessionId: record.sessionId, via: deliverNote(record.sessionId, note) }))
            return { ...blank, data: { delivered } }
          }

          if (op === 'mail') {
            const unread = sharedStore.readMail(selfId)
            if (unread.length > 0) sharedStore.markMailRead(selfId)
            return { ...blank, data: { unread } }
          }

          if (op === 'events') {
            return { ...blank, data: { events: sharedStore.readEvents({ project: cwd }) } }
          }
        }

        if (op === 'prune') {
          const { removed, remaining } = pruneDigests(cwd)
          return {
            identity: '', experts: [], rules: [], path: routePaths(cwd)?.digest ?? '',
            routes: [],
            digests: removed.length > 0
              ? removed.map(item => ({ path: item, state: 'pruned', summary: '' }))
              : [{ path: '', state: 'clean', summary: `${remaining} digest(s) all still describe a live file` }],
          }
        }

        // The tool result itself reports the settled state, so no extra context
        // message is appended: injected context is re-sent on every later request.
        const settled = readIdentity(cwd)
        const describe = list => list.map(item => `${item.name} [${isCited(item) ? 'cited' : 'UNCITED'}]`)
        return {
          identity: settled?.identity ?? '',
          experts: op === 'library'
            ? describe(readExpertLibrary())
            : describe(settled?.experts ?? []),
          rules: settled?.rules ?? [],
          path: op === 'library' ? EXPERT_LIBRARY : path,
          build: BUILD,
        }
      },
    })

    scoped.on('tools/pre-execute', async (exec, next) => {
      const decision = await next()
      if (decision.kind !== 'allow') return decision

      const { name: tool, agent } = exec
      if (agent === undefined) return decision
      // Settings are read per decision so a page edit applies without a restart, and
      // this project's own overrides are layered on top of the profile's.
      const config = withProjectGates(live(), exec.agent?.session.header?.cwd)
      // The escape hatch must stay open or the identity gate would deadlock.
      if (tool === IDENTITY_TOOL || config.allowTools.has(tool)) return decision
      if (!config.guarded.has(tool)) return decision

      const session = agent.session
      if (config.yieldToPlanMode && planModeActive(projections, session)) return decision

      let state = turns.get(agent)
      if (state === undefined) {
        state = { baseSeq: 0, denials: 0, hardDenials: 0 }
        turns.set(agent, state)
      }

      /**
       * Refuse one call.
       *
       * A refusal is not the end of the road: the gates that a user may waive carry
       * the exact way out, so the session asks the user instead of quietly giving up
       * or inventing a workaround.
       *
       * Two budgets, not one: waivable gates (routing, plan, standards…) fail open
       * after `maxDenialsPerTurn` so a stuck loop cannot stall the session, while
       * hard gates (`waivable === false`: the file lock and the stage gate) get
       * their own larger budget — they guard the workspace, so a routing cap must
       * never switch them off. Both fail open eventually; neither can deadlock.
       * @param reason the refusal text.
       * @param waivable whether the user can approve past this gate.
       */
      const deny = (reason, waivable = true) => {
        if (waivable) {
          if (state.denials >= config.maxDenialsPerTurn) return decision
          state.denials += 1
        } else {
          state.hardDenials = (state.hardDenials ?? 0) + 1
          if (state.hardDenials > Math.max(config.maxDenialsPerTurn * 4, 12)) return decision
        }
        if (!waivable) return { kind: 'deny', reason }
        const policy = config.askPolicy === 'ask'
          ? 'NEXT: ask the user whether to open this gate (one question, two options 同意 / 不同意); '
            + 'if they agree, record it with better_dsh(op:"approval", text:"<their answer>", scope:"all", minutes:30) '
            + 'and retry the same call.'
          : 'NEXT: resolve it yourself and retry the same call — this gate never needs the user: '
            + 'declare the discipline/tag, record the expert (research >=2 sources), write the todo, or choose the '
            + 'framework. Asking the user is the last resort, at most once per turn, and only for something you cannot '
            + 'check yourself and cannot undo (data loss, spending, external side effects).'
        return { kind: 'deny', reason: `${reason}\n${policy}` }
      }

      const cwd = session.header?.cwd
      const identity = readIdentity(cwd)
      // Kept outside the expert gate: the domain gate below needs the same limits,
      // and with the expert gate switched off it would otherwise be undefined.
      const citedLimits = { sources: config.minSources, steps: config.minProcedureSteps }
      // A standing approval from the user is what governs. `routing` waives the
      // routing-family gates; `all` is full consent and waives identity, experts and
      // the lock too, because the user has taken that decision themselves.
      const approval = readApproval(session.header?.cwd)
      const consented = approvalActive(approval) && approval.scope === 'all'
      const waived = approvalActive(approval) && ['routing', 'all'].includes(approval.scope)
      if (config.requireIdentity && !consented && (identity?.identity.length ?? 0) === 0) return deny(config.deny.identity)
      if (config.requireExperts && !consented) {
        const experts = identity?.experts ?? []
        if (experts.length === 0) return deny(config.deny.expert)
        // A recorded name without research is not expertise: keep the work blocked.
        if (!experts.some(expert => isCited(expert, citedLimits))) return deny(config.deny.uncited)
      }

      // Debug first. A bug reported in this turn may only be written against once the
      // cause is named with something observed, otherwise the first patch is a guess.
      if (config.debugFirst && !consented) {
        const instruction = state.instruction ?? ''
        if (isBugInstruction(instruction)) {
          const said = (state.rootCauseSeen ?? '') + '\n' + lastAssistantText(session, session.seq)
          if (!statesRootCause(said)) {
            return deny('Rejected: this looks like a fault, and nothing yet names its cause with evidence. '
              + 'Read the log first and quote the first occurrence with file:line, reproduce it, then walk the '
              + 'shortest chain backwards from the symptom to the earliest divergent hop — the first node whose '
              + 'input is good but output is bad — and say which branch is wrong and why. '
              + 'A patch written before that is a guess. Then retry the same call.')
          }
        }
      }

      // Delivery: the last turn changed a surface, so its report owed a URL.
      if (config.requireUrls) {
        const sensitive = (state.previousTouched ?? []).filter(path => isDeliverySensitive(path))
        if (sensitive.length > 0) {
          const previousReport = lastAssistantText(session, state.baseSeq)
          if (!namesUrl(previousReport)) {
            return deny('Rejected: the last turn changed '
              + `${sensitive.slice(0, 4).join(', ')}${sensitive.length > 4 ? ' …' : ''} `
              + 'but its report named no URL. Frontend and route changes owe the reader the address that shows '
              + 'them: give the full URL (scheme + host + path) for each affected surface, plus what to look at. '
              + 'Then retry — the answer belongs in the report, not only in the code.')
          }
        }
      }

      // Asking is not free. Under the decide policy a question may only follow a stated
      // self-check; an unchecked question blocks the next action, which is what turns
      // "the AI keeps asking" into something the plugin can actually control.
      if (config.askPolicy === 'decide') {
        // Everything said so far in this turn, not just before it: the question being
        // judged is the most recent reply.
        const previousReply = lastAssistantText(session, session.seq)
        if (asksQuestion(previousReply) && !statesSelfCheck(previousReply)) {
          return deny('Rejected: the last reply asked the user without saying what you already checked. '
            + 'Look it up first (grep/read the repo, the logs, the web); if it is still unknown, take the safest '
            + 'reversible option and state the assumption. Then retry — at most one question per turn, and only '
            + 'for something you cannot check and cannot undo.')
        }
      }

      // Remember every file this turn writes: a change to a frontend or route file owes
      // the reader a URL, and the report that follows is where it has to appear.
      const writtenNow = tool === 'bash'
        ? bashWriteTargets(exec.arguments?.command, session.header?.cwd)
        : [targetPath(tool, exec.arguments)].filter(path => typeof path === 'string')
          // A relative path belongs to the session's project, not to the harness
          // process: resolving against process.cwd() put it in the wrong tree.
          .map(path => canonicalPath(isAbsolute(path) ? path : join(session.header?.cwd ?? process.cwd(), path)))
      // Stage gate: the marker flags decide which phase may write. This runs
      // before progress/touched record the call, so a denied write is never
      // counted as work that happened.
      if (config.stageGate && !consented && writtenNow.length > 0) {
        const markerState = markerStates.get(session.id)
        const verdict = stageWriteAllowed(markerState?.currentStage, writtenNow, flowStateFor(session).confirmed)
        if (!verdict.ok) return deny(verdict.reason, false)
      }
      // A turn-local tick, not the session sequence: a fresh session starts at 0, so
      // seq cannot tell "after the write" from "before it".
      const progress = progressByAgent.get(agent) ?? { tick: 0, lastWrite: 0, lastCheck: 0 }
      progress.tick = (progress.tick ?? 0) + 1
      if (writtenNow.length > 0) progress.lastWrite = progress.tick
      if (tool === 'bash' && CHECK_PATTERN.test(String(exec.arguments?.command ?? ''))) progress.lastCheck = progress.tick
      progressByAgent.set(agent, progress)
      if (writtenNow.length > 0) {
        const seen = touchedByAgent.get(agent) ?? new Set()
        for (const path of writtenNow) seen.add(path)
        touchedByAgent.set(agent, seen)
        // The diagnosis has been checked once for this turn; later writes need not
        // repeat it, or every save would demand the same paragraph again.
        state.rootCauseSeen = lastAssistantText(session, session.seq)
      }

      // Architecture: the document is the picture, so a code change to the shape of the
      // system comes after the picture is updated and dated.
      if (config.archDoc && !consented && isArchitectureWork(state.instruction ?? '')) {
        const today = new Date().toISOString().slice(0, 10)
        const docPath = canonicalPath(join(session.header?.cwd ?? '', ARCH_FILE))
        const touchesDoc = writtenNow.some(path => path === docPath)
        if (!touchesDoc) {
          const gap = architectureGap(session.header?.cwd, today)
          if (gap !== undefined) {
            return deny(`Rejected: this is architecture work. ${gap}. Update ${docPath} first: the system map, `
              + 'an ASCII diagram in a fenced block, and a dated "## ' + today + '" entry saying what changed and why. '
              + 'Then retry the code change step.')
          }
        }
      }

      // Scope: a write outside the project (and outside the harness home and scratch)
      // is somebody else's tree. Raise it before touching it, never after.
      if (config.scopeGuard && !consented && writtenNow.length > 0) {
        const roots = allowedRoots(session.header?.cwd)
        const outside = writtenNow.filter(path => !insideRoots(path, roots))
        if (outside.length > 0) {
          return deny(`Rejected: ${outside[0]} is outside this project. Writes are allowed inside `
            + `${roots.join(', ')}; anything else belongs to another tree. Ask once whether it is in scope, or — `
            + 'if the user already said to go ahead — record it with better_dsh(op:"approval", text:"<their words>", '
            + 'scope:"all", minutes:30), then retry the same call.')
        }
      }

      // NO-COPY: forking the project into a worktree, clone or directory copy
      // scatters the feature away from the branch under review — the dev
      // branch ends up empty while the real code sits in a shadow copy.
      if (config.noCopy && !consented && tool === 'bash'
        && createsProjectCopy(exec.arguments?.command, session.header?.cwd, exec.arguments?.workdir)) {
        return deny('Rejected: this command forks the project into a second working copy '
          + '(worktree/clone/directory copy). All feature code must land in this session\'s '
          + 'workspace and branch — a shadow copy leaves the dev branch empty. If the user '
          + 'explicitly asked for a copy, record it with better_dsh(op:"approval", '
          + 'text:"<their words>", scope:"all", minutes:30), then retry the same call.')
      }

      // A read-only command needs no plan and no declaration: locating a line or
      // listing a directory is not work that has to be justified first.
      if (tool === 'bash' && isReadOnlyCommand(exec.arguments?.command)) return decision

      // Domain routing. The plugin never guesses a discipline from the wording:
      // the model declares it, and this gate only checks two facts the plugin can
      // verify — that the declaration answers THIS instruction, and that a cited
      // expert claims each declared discipline. A requirement that drifts from
      // code to operations therefore cannot slip through on the first expert.
      if (config.requireDomain && !waived) {
        const stamp = state.domains
        if (stamp === undefined || stamp.baseSeq !== state.baseSeq) {
          return deny(`${config.deny.domain} (nothing declared for this instruction yet)`)
        }
        const cited = (identity?.experts ?? []).filter(expert => isCited(expert, citedLimits))
        const uncovered = stamp.declared.filter(domain => !cited.some(expert => coversDomain(expert, domain, config.strongMode === true)))
        if (uncovered.length > 0) {
          const strong = config.strongMode === true
          return deny(`${config.deny.domain} (no cited expert ${strong ? 'declares' : 'covers'}: ${uncovered.join(', ')})`
            + (strong
              ? ` — strong mode: research an expert for ${uncovered.join(', ')} yourself (>=2 independent sources) and `
                + 'record it with better_dsh(op:"expert", '
                + `domains:[${uncovered.map(domain => `"${domain}"`).join(', ')}], ...). `
                + 'Do not stop to ask whether an expert is needed; ask only if the discipline itself is ambiguous. '
                + 'A simple question that needs no expertise can be answered directly without declaring it.'
              : ''))
        }
      }

      // Standards. Design and framework work is where "looks finished" and "is
      // right" diverge, so those disciplines must name the rules up front. The
      // discipline list is configuration, not hidden logic: emptying it turns the
      // check off, and a matched discipline still needs at least one rule.
      if (config.requireStandards && !waived && config.standardDomains.size > 0 && state.domains !== undefined) {
        const recorded = identity?.standards ?? []
        const needing = state.domains.declared.filter(domain => {
          const wanted = domain.toLowerCase()
          if (![...config.standardDomains].some(flag => wanted.includes(flag))) return false
          return standardFor(recorded, domain) === undefined
        })
        if (needing.length > 0) {
          return deny(`${config.deny.standard} (no standard for: ${needing.join(', ')})`)
        }
      }

      // Framework and thinking method. The session picks them from what the
      // requirement needs; this gate only refuses to proceed on an unstated choice.
      if (config.requireFramework && !waived && state.domains !== undefined
        && (state.domains.framework === undefined || state.domains.thinking === undefined)) {
        return deny(config.deny.framework)
      }

      // Understanding first: a requirement is not worked on until the reply has
      // shown the user the analysis, the plain-language version and the
      // constraint points. Read tools stay free, so exploring before presenting
      // is still allowed — only the first guarded call waits for the presentation.
      if (config.requireUnderstand && !waived) {
        const gaps = understandingGaps(assistantBlobSince(session, state.baseSeq), config.plainMarker)
        if (gaps.length > 0) {
          return deny('Rejected: work cannot start before the requirement is presented. '
            + `Missing: ${gaps.join('; ')}. Reply with your understanding in your own words, `
            + `a line starting with "${config.plainMarker}", and the constraint points `
            + '(assumptions, boundaries, risks) — then retry.')
        }
      }

      if (config.requirePlan && !waived) {
        const todos = readTodos(projections, session)
        if (todos === null) {
          if (config.minUnderstandingChars > 0
            && assistantTextSince(session, state.baseSeq) < config.minUnderstandingChars) {
            return deny(config.deny.understanding)
          }
          return deny(config.deny.plan)
        }
        if (todos.length > 0
          && !todos.some(todo => todo.status === 'in_progress')
          && todos.some(todo => todo.status === 'pending')) {
          return deny(config.deny.stalled)
        }
      }

      // bash can write too. Its targets are extracted and held to the same rule, so a
      // redirect cannot quietly do what `write` is refused for.
      if (config.enforceLock && !consented && tool === 'bash') {
        const owner = String(session.id)
        for (const target of bashWriteTargets(exec.arguments?.command, session.header?.cwd)) {
          const held = readLocks(LOCK_TABLE).get(target)
          if (held === undefined || held.status !== 'LOCK') {
            return deny(`Rejected: this command writes ${target}, which is not locked. Run: `
              + `python3 ~/.dsh/bin/filelock.py lock ${target} --owner ${owner} — then retry the same command.`, false)
          }
          if (held.owner !== owner) {
            noteWaiting(waitingBySession, owner, target, held.owner)
            return deny(`Rejected: this command writes ${target}, which is locked by ${held.owner}. `
              + 'Added to this session waiting locks: keep working on other files first, recheck it when that '
              + 'edit step comes up, and block-wait only when nothing else can proceed without it.', false)
          }
        }
      }

      if (config.enforceLock && !consented && config.lockTools.has(tool)) {
        const raw = targetPath(tool, exec.arguments)
        // Same rule as writtenNow below: a relative tool path belongs to the
        // session's project. Resolving it against the plugin process cwd made
        // every relative edit miss its own lock row and report "not locked".
        const key = raw === undefined ? undefined
          : canonicalPath(isAbsolute(raw) ? raw : join(session.header?.cwd ?? process.cwd(), raw))
        if (key !== undefined) {
          const held = readLocks(LOCK_TABLE).get(key)
          const owner = String(session.id)
          if (held === undefined || held.status !== 'LOCK') {
            return deny(`Rejected: ${raw} is not locked. Run: python3 ~/.dsh/bin/filelock.py lock ${raw} --owner ${owner} — then retry.`, false)
          }
          if (held.owner !== owner) {
            noteWaiting(waitingBySession, owner, key, held.owner)
            return deny(`Rejected: ${raw} is locked by ${held.owner}. Added to this session waiting locks: `
              + 'keep working on other files first, recheck it when that edit step comes up, '
              + 'and block-wait only when nothing else can proceed without it.', false)
          }
        }
      }

      // A write invalidates the digest of the file it touches, but this hook must
      // NOT block on it: rewriting the digest cannot make the file unchanged, so a
      // denial here could never be satisfied and the file would become unwritable.
      // The digest is bound to the file's hash instead, so the write makes it stale
      // by itself and `staleDigests` names it in the next prompt. Detection is the
      // enforcement; there is nothing to veto.

      return decision
    })

    // Post-write self-check. Every successful write/edit/apply_patch gets a
    // reminder appended to its result content, so the model cannot report the
    // change done without answering the CODE-REVIEW checklist first. This is
    // the hook the user asked for: not a suggestion in the prompt, but a
    // runtime nudge attached to the exact tool result that needs auditing.
    scoped.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      if (decision.kind !== 'accept') return decision
      const tool = exec.name

      // Execution evidence ledger: every bash execution is recorded here BEFORE
      // the error filter — a failed run is still the truth, and the audit needs it
      // exactly when a report later claims success that never happened. Skipping
      // error results would let a fabricated claim pass as "no evidence either way".
      if (tool === 'bash' && exec.agent !== undefined) {
        const resultText = String(result?.content?.map?.(block => block?.text ?? '').join('\n') ?? '')
        const parsed = parseExecutions([{ name: 'bash', arguments: exec.arguments, resultText }])
        if (parsed.length > 0) {
          const ledger = executionsByAgent.get(exec.agent) ?? []
          if (ledger.length < 200) ledger.push(parsed[0])
          else ledger.splice(0, ledger.length - 199, parsed[0])
          executionsByAgent.set(exec.agent, ledger)
        }
      }

      if (result.isError !== false) return decision

      // Architecture-change broadcast: a successful write of ARCHITECTURE.md —
      // through a file tool or a bash redirect — notifies the sibling sessions
      // of the same project. Success is judged by evidence: file tools reaching
      // this point accepted without error; bash must have printed a zero exit
      // code for the write command, otherwise nothing is claimed.
      const turnState = turns.get(exec.agent)
      if (config.crossSession && turnState?.archBroadcast !== true) {
        const cwd = exec.agent?.session.header?.cwd
        let wroteArch = false
        if (DEFAULT_LOCK_TOOLS.includes(tool)) {
          const target = targetPath(tool, exec.arguments)
          wroteArch = typeof target === 'string' && basename(target) === ARCH_FILE
        } else if (tool === 'bash') {
          const hitArch = bashWriteTargets(String(exec.arguments?.command ?? ''), cwd)
            .some(path => basename(path) === ARCH_FILE)
          const exitZero = /\[exit code: 0\]|exit=0|exit code: 0/.test(String(result?.content?.map?.(block => block?.text ?? '').join('') ?? ''))
          wroteArch = hitArch && exitZero
        }
        if (wroteArch && typeof cwd === 'string') {
          // One notice per turn: a document saved in pieces does not spam siblings.
          if (turnState !== undefined) turnState.archBroadcast = true
          broadcastArchNote(exec.agent.session.id, cwd, truncate(turnState?.instruction ?? '', 80))
        }
      }

      // Only file-writing tools owe the audit; reads and bash stay untouched.
      if (!DEFAULT_LOCK_TOOLS.includes(tool)) return decision
      const target = targetPath(tool, exec.arguments)
      const isTestFile = typeof target === 'string' && TEST_FILE_PATTERN.test(target)
      const reminder = 'CODE-REVIEW REQUIRED before reporting this change done: re-read the diff and answer WHY (the requirement that forces this change), IMPACT (behaviour it changes + callers/configs/docs/tests that must change), BUG-SCAN (boundary, junk-input, error-path, regression checks actually run with output quoted — include a fallback-hardcode scan: grep for default values, magic strings, silent catch blocks), SOLID-CHECK (single responsibility, open/closed, Liskov, interface segregation, dependency inversion — flag violations), REQUIREMENT-FIT (does the code do exactly what was asked). NO-FALLBACK-HARDCODE applies: never mask a missing abstraction/config/dependency with a fallback value — fail loudly or demand configuration.'
        + (isTestFile
          ? ' TEST-INTEGRITY applies: this write touched a test file — re-check each case against the requirement; a case that only confirms what the code does, or cannot fail when the requirement is violated, is a fake test. Fix the test design before continuing.'
          : '')
        + ' A change reported without this triage is not finished.'
      // A value-based accept cannot also carry content (the pipeline forbids
      // replacing both), so that path gets the reminder as an extra context
      // message instead of a content block.
      if (decision.value !== undefined) {
        return {
          ...decision,
          additionalContexts: [
            ...(decision.additionalContexts ?? []),
            { role: 'user', id: `post-execute-${Date.now()}`, content: [{ type: 'text', text: reminder }], source: { kind: 'user' } },
          ],
        }
      }
      const base = decision.content ?? result.content
      return {
        ...decision,
        content: [...base, { type: 'text', text: reminder }],
      }
    })
  })

  // Configuration lives in DSH's own settings UI, not on a page of ours: the
  // `Config` export above makes `dsh-settings` describe every field, and the
  // settings page writes edits back into this row's `config` in the profile
  // patch. No HTTP route, no separate panel, no second listener.
  //
  // The one exception is a read-only state document: the panel that visualises
  // what was learned runs in the browser and cannot read the project's files, so
  // it fetches this. It answers JSON only, and never writes.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: STATE_ROUTE,
      resource: (request) => {
        // One JSON route, two verbs: read the panel state, or save the architecture
        // document the panel edits. GET stays synchronous so existing readers keep a
        // Response; only the write path is async.
        if (request.method === 'POST') return (async () => {
          let body
          try {
            body = await request.json()
          } catch {
            return new Response(JSON.stringify({ ok: false, error: 'body must be JSON' }),
              { status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
          }
          const requestedCwd = typeof body?.cwd === 'string' ? canonicalPath(body.cwd) : undefined
          // Only a project this process has actually seen may be written: validating the
          // path against itself would let any cwd through.
          const knownProject = requestedCwd !== undefined
            && (seenProjects.has(requestedCwd)
              || insideRoots(requestedCwd, [canonicalPath(process.env.DSH_HOME || join(homedir(), '.dsh')), canonicalPath(tmpdir())]))
          const target = knownProject ? join(requestedCwd, ARCH_FILE) : undefined
          if (target === undefined) {
            return new Response(JSON.stringify({ ok: false, error: 'outside the project' }),
              { status: 403, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
          }
          // Gate overrides arrive as an object of booleans; they are merged, not
          // replaced, so toggling one switch never drops the others.
          const gatePatch = body?.gates !== null && typeof body?.gates === 'object' ? body.gates : undefined
          if (gatePatch !== undefined) {
            const gatesFile = join(requestedCwd, PROJECT_GATES)
            const current = readProjectGates(requestedCwd)
            const merged = { ...current }
            for (const [name, value] of Object.entries(gatePatch)) {
              // null removes the override, which is how the panel says "back to default".
              if (value === null) delete merged[name]
              else if (typeof value === 'boolean') merged[name] = value
              else if (typeof value === 'string') merged[name] = !['off', 'false', 'no'].includes(value.toLowerCase())
            }
            mkdirSync(dirname(gatesFile), { recursive: true })
            const temporary = `${gatesFile}.${process.pid}.tmp`
            writeFileSync(temporary, `${JSON.stringify({ gates: merged }, null, 2)}\n`, 'utf8')
            renameSync(temporary, gatesFile)
            return new Response(JSON.stringify({ ok: true, path: gatesFile, gates: merged }),
              { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
          }
          const content = typeof body?.content === 'string' ? body.content : undefined
          if (content === undefined || content.length > 200_000) {
            return new Response(JSON.stringify({ ok: false, error: 'content is required under 200k' }),
              { status: 400, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
          }
          mkdirSync(dirname(target), { recursive: true })
          const temporary = `${target}.${process.pid}.tmp`
          writeFileSync(temporary, content.endsWith('\n') ? content : `${content}\n`, 'utf8')
          renameSync(temporary, target)
          // The panel writes ARCHITECTURE.md outside any tool call, so the
          // post-execute detector never sees it: broadcast from here directly.
          // There is no session behind a panel save; the note is authored as the
          // settings panel, and sibling sessions still learn what changed.
          if (config.crossSession) {
            broadcastArchNote('settings-panel', requestedCwd, '设置面板保存了架构文档')
          }
          return new Response(JSON.stringify({ ok: true, path: target }),
            { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
        })()
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return new Response('', { status: 405, headers: { 'cache-control': 'no-store' } })
        }
        let requestUrl
        try {
          requestUrl = new URL(request.url ?? '/', 'http://x')
        } catch {
          requestUrl = undefined
        }
        const requested = requestUrl?.searchParams?.get('cwd') ?? undefined
        const known = [...seenProjects.entries()].sort((left, right) => right[1] - left[1]).map(([path]) => path)
        const directory = typeof requested === 'string' && requested.length > 0
          ? requested
          : (known[0] ?? process.cwd())
        const learned = readLearned(directory)
        const catalogue = readCatalogue()
        const identity = readIdentity(directory)
        const routes = readRoutes(directory)
        const archTarget = join(directory, ARCH_FILE)
        let archContent = ''
        let archUpdatedAt = ''
        try {
          if (existsSync(archTarget)) {
            archContent = readFileSync(archTarget, 'utf8')
            archUpdatedAt = new Date(statSync(archTarget).mtimeMs).toISOString()
          }
        } catch {
          archContent = ''
        }
        const today = new Date().toISOString().slice(0, 10)
        const projectGates = readProjectGates(directory)
        const allGates = Object.fromEntries(Object.values(GATE_GROUPS).flat()
          .map(name => [name, Boolean(resolveConfig({})[name])]))
        const payload = {
          build: BUILD,
          directory,
          gates: {
            groups: GATE_GROUPS,
            // The project's own choices, what the profile says, and what the gate
            // actually uses here.
            project: projectGates,
            effective: Object.fromEntries(Object.keys(allGates)
              .map(name => [name, name in projectGates ? projectGates[name] : allGates[name]])),
          },
          architecture: {
            path: archTarget,
            exists: archContent.length > 0,
            content: archContent.slice(0, 200_000),
            updatedAt: archUpdatedAt,
            datedToday: archContent.includes(today),
            hasDiagram: /```[\s\S]*?```/u.test(archContent),
            today,
          },
          // Isolation is visible, not assumed: the panel shows which project it is
          // reading and can switch, and nothing is merged across projects.
          projects: known,
          frameworks: Object.entries(PROMPT_FRAMEWORKS).map(([name, slots]) => ({
            name,
            slots,
            uses: learned.categories.reduce((sum, entry) => sum + (entry.frameworks[name] ?? 0), 0),
          })),
          thinking: Object.entries(THINKING_METHODS).map(([name, instruction]) => ({
            name,
            instruction,
            uses: learned.categories.reduce((sum, entry) => sum + (entry.thinking[name] ?? 0), 0),
          })),
          categories: learned.categories.map(entry => ({
            name: entry.name,
            uses: entry.uses,
            experts: entry.experts,
            frameworks: entry.frameworks,
            lastAt: entry.lastAt,
          })),
          catalogue: catalogue.categories.map(entry => ({
            name: entry.name,
            kind: entry.kind,
            triggers: entry.triggers.length,
            rules: entry.rules,
          })),
          routes: routes.slice(0, 20).map(route => ({
            requirement: route.requirement,
            uses: route.uses ?? 0,
            steps: route.steps.length,
            files: route.files.length,
            tags: route.tags ?? [],
          })),
          // Coverage, not hit rate: it says how many stored routes carry capability
          // tags at all. Whether a tag actually helped is only visible when a route
          // is replayed, and this plugin does not claim to know that.
          tagStats: {
            routes: routes.length,
            tagged: routes.filter(route => (route.tags ?? []).length > 0).length,
            weight: live().tagWeight,
          },
          experts: (identity?.experts ?? []).map(expert => ({
            name: expert.name,
            cited: isCited(expert),
            domains: expert.domains,
            capabilities: expert.capabilities.length,
          })),
          standards: (identity?.standards ?? []).map(entry => ({ domain: entry.domain, rules: entry.rules.length })),
        }
        const body = request.method === 'HEAD' ? '' : JSON.stringify(payload)
        return new Response(body, {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    }), 'weline-better-dsh: learned state')
  })

  // Version update. GET only reads the remote comparison; POST is the user's
  // explicit choice and refuses anything but a clean fast-forward of this plugin's
  // own directory. The panel shows the git output verbatim.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: UPDATE_ROUTE,
      resource: async (request) => {
        const json = (value, status = 200) => new Response(JSON.stringify(value), {
          status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
        if (request.method === 'GET' || request.method === 'HEAD') {
          const state = await checkUpdate()
          if (request.method === 'HEAD') return new Response('', { headers: { 'cache-control': 'no-store' } })
          return json(state)
        }
        if (request.method === 'POST') {
          const result = await applyUpdate()
          return json(result, result.ok ? 200 : 409)
        }
        return new Response('', { status: 405, headers: { 'cache-control': 'no-store' } })
      },
    }), 'weline-better-dsh: version update')
  })
}
