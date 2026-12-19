/**
 * Weline Better DSH — browser half, Apple-style settings page.
 *
 * Design rules this page follows (recorded as the `frontend` standard for this
 * project, sourced from NN/g and WCAG 2.2 2.4.13):
 *   - every control defines default / hover / focus / disabled / invalid / saving;
 *   - validation happens on blur, next to the field, with a colour AND a glyph;
 *   - focus is a 2px ring with a 3:1 change of contrast;
 *   - an async save is fenced by the document revision and rolls back on refusal.
 *
 * Two surfaces are registered from one component: the standalone settings section
 * and the plugin's own row page. Both carry the reload button, because a plugin
 * bundle is addressed by the revision the app composed at startup.
 */
window.__ModuleLoader__.load({
  id: 'weline-better-dsh',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    /** Settings namespace: the plugin row id, which is the package name. */
    const NS = 'weline-better-dsh'

    const DICT = {
      en: {
        nav: 'Weline Better DSH',
        title: 'Weline Better DSH',
        description: 'Identity, expert, domain, standard and plan gates for this project, with the routes it has learned.',
        gates: 'Gates',
        'group.process': 'Process',
        'group.quality': 'Quality',
        'group.safety': 'Safety',
        'group.manner': 'Working manner',
        gatingHint: 'Each switch applies immediately. A gate that is off stops refusing writes.',
        gateScope: 'Scope',
        scopeProject: 'This project',
        scopeProfile: 'Profile default',
        scopeProjectHint: 'Switches show what is in effect for the selected project and write to its .weline-better-dsh/gates.yml. Reset returns a gate to the profile default.',
        scopeProfileHint: 'Switches write the profile default, shared by every project that has no override.',
        scopeOverrides: 'Overridden here',
        limits: 'Limits',
        copy: 'Wording',
        copyHint: 'The sentence each gate says when it refuses. Change the wording, not the meaning.',
        learned: 'Learned',
        architecture: 'Architecture',
        archHint: 'The system map for this project. Saved straight to ARCHITECTURE.md.',
        archSave: 'Save',
        archSaved: 'Saved',
        archMissing: 'No ARCHITECTURE.md yet — write the map and a dated entry.',
        archNoDiagram: 'No diagram yet: add an ASCII map in a fenced block.',
        archStale: 'No entry dated today.',
        learnedHint: 'Read-only. Categories are the disciplines this project declared; the catalogue ships with the plugin.',
        statistics: 'Statistics',
        project: 'Project',
        frameworks: 'Prompt frameworks',
        thinkingMethods: 'Thinking methods',
        categories: 'Learned categories',
        catalogue: 'Rule catalogue',
        routes: 'Recorded routes',
        uses: 'uses',
        refresh: 'Refresh',
        reloadUi: 'Reload the interface',
        reloadHint: 'A plugin bundle is served from the revision the app started with; this refetches the page so the newest build is what you see.',
        loading: 'Loading…',
        unavailable: 'The Host does not expose this plugin\'s settings right now.',
        saveFailed: 'The Host refused that change; the previous value was restored.',
        readOnly: 'This deployment stores settings read-only.',
        invalid: 'Whole numbers ≥ 0 only.',
        saving: 'Saving…',
        reset: 'Reset',
        overridden: 'changed',
        learnedEmpty: 'Nothing learned here yet. Declaring a discipline with better_dsh(op:"domain") fills this in.',
        empty: 'No records yet.',
        'gate.requireIdentity': 'Require a project identity',
        'gate.requireExperts': 'Require declared experts',
        'gate.strongMode': 'Strong mode: a new discipline needs its own expert',
        'gate.inferIntent': 'Infer the intent from the whole conversation first',
        'gate.tdd': 'Decompose into TDD steps (failing check first)',
        'gate.challenge': 'Challenge risky or conflicting requests before acting',
        'gate.askPolicy': 'Decide it myself instead of stopping to ask',
        'gate.requireUrls': 'A frontend or route change must report the URLs it affects',
        'gate.debugFirst': 'A bug must be diagnosed to a root cause before any write',
        'gate.scopeGuard': 'A write outside the project must be raised first',
        'gate.carryOver': 'An interruption amends the work in flight (only an explicit stop cancels it)',
        'gate.archDoc': 'Architecture work must update ARCHITECTURE.md (diagram + dated entry)',
        'gate.finishFix': 'A change must fix what it broke and re-verify before reporting',
        'gate.requireDomain': 'Require the instruction\'s domains, declared and covered',
        'gate.requireStandards': 'Require a recorded standard for design or backend work',
        'gate.requireFramework': 'Require a prompt framework and a thinking method',
        'gate.requirePlan': 'Require understanding and a plan',
        'gate.promptEngineering': 'Refine user requests into structured, verifiable prompts before acting',
        'gate.enforceLock': 'Enforce the shared file lock',
        'gate.requireDigest': 'Report stale digests and the route shortcut',
        'gate.yieldToPlanMode': 'Stand down while plan mode is active',
        'gate.crossSession': 'Cross-session presence, architecture notices and mail',
        'gate.presenceInject': 'Inject who-is-doing-what awareness when a sibling session is active',
        'gate.planCarry': 'Carry the objective and plan progress at the tail so the session cannot drift',
        'gate.truthAudit': 'Audit DONE reports: evidence claims must match real executions, objective coverage must hold',

        'num.minUnderstandingChars': 'Minimum understanding length',
        'num.maxDenialsPerTurn': 'Maximum denials per turn',
        'num.minSources': 'Sources an expert must cite',
        'num.minProcedureSteps': 'Procedure steps an expert must list',
        'num.routeMatchMin': 'Route score treated as a close match',
        'num.routeHintMin': 'Lowest route score still shown',
        'num.routeMinSteps': 'Steps a route must have',
        'num.tagWeight': 'Share of a route score taken by tags',
        'num.staleReportLimit': 'Stale digests named per prompt',
        'num.planCarrySteps': 'Re-inject the objective every N steps (attention refresh)',
        'num.driftMinCoverage': 'Objective coverage below which DONE counts as goal substitution (0-1)',
        'gate.updateScan': 'Proactively check for plugin updates in the background and nudge when one exists',
        'num.updateScanHours': 'Hours between background update checks',
        taggedRoutes: 'Tagged routes',
        tagWeightNow: 'Tag weight',
        reportMetrics: 'Report knobs',
        update: 'Version update',
        updateHint: 'Compares this plugin with its GitHub remote. Checking only reads; updating fast-forwards the plugin directory and needs a DSH restart to take effect.',
        updateCurrent: 'Current',
        updateLatest: 'Latest on GitHub',
        updateBehind: 'Behind',
        updateAhead: 'Ahead',
        updateCheck: 'Check',
        updateChecking: 'Checking…',
        updateNow: 'Update now',
        updateUpdating: 'Updating…',
        upToDate: 'Already up to date.',
        updateAvailable: 'Update available.',
        updateDone: 'Updated — restart or reload DSH to run the new code.',
        updateFailed: 'Update refused.',
        updateDirty: 'Working tree has uncommitted changes; update is blocked until they are committed.',
        updateNotRepo: 'This installation is not a git repository, so it cannot self-update.',
        updateError: 'Could not reach the update endpoint.',
        updateTimeout: 'The update did not answer within 120s — the network to GitHub is slow; check your connection and retry.',
      },
      zh: {
        nav: 'Weline Better DSH',
        title: 'Weline Better DSH',
        description: '本项目的身份、专家、领域、标准与计划门禁，以及它学到的路线。',
        gates: '门禁',
        'group.process': '流程类',
        'group.quality': '质量类',
        'group.safety': '安全类',
        'group.manner': '协作方式',
        gatingHint: '每个开关立即生效；关掉后该门禁不再拒绝写入。',
        gateScope: '作用范围',
        scopeProject: '本项目',
        scopeProfile: '全局默认',
        scopeProjectHint: '开关显示当前选中项目实际生效的值，改动写入该项目的 .weline-better-dsh/gates.yml；点「恢复」即回落到全局默认。',
        scopeProfileHint: '开关写入全局默认，对所有没有单独覆盖的项目生效。',
        scopeOverrides: '本项目已覆盖',
        limits: '阈值',
        copy: '文案',
        copyHint: '每个门禁拒绝时说的那句话。只改措辞，不改含义。',
        learned: '学到',
        architecture: '架构',
        archHint: '本项目的系统图。保存会直接写入 ARCHITECTURE.md。',
        archSave: '保存',
        archSaved: '已保存',
        archMissing: '还没有 ARCHITECTURE.md —— 写下系统图与当天条目。',
        archNoDiagram: '还没有架构图：用围栏代码块放一张 ASCII 图。',
        archStale: '缺少当天日期的条目。',
        learnedHint: '只读。类别是本项目声明过的领域；规则目录随插件附带。',
        statistics: '统计',
        project: '项目',
        frameworks: '提示词框架',
        thinkingMethods: '思维方法',
        categories: '已学类别',
        catalogue: '规则目录',
        routes: '已记录路线',
        uses: '次',
        refresh: '刷新',
        reloadUi: '重新加载界面',
        reloadHint: '插件包按启动时的修订号下发；点这里重新取一次页面，确保看到最新构建。',
        loading: '加载中…',
        unavailable: '宿主当前没有开放本插件的设置。',
        saveFailed: '宿主拒绝了这次修改，已恢复原值。',
        readOnly: '本部署的设置是只读的。',
        invalid: '只接受不小于 0 的整数。',
        saving: '保存中…',
        reset: '恢复默认',
        overridden: '已改',
        learnedEmpty: '这里还没学到东西。用 better_dsh(op:"domain") 声明一次领域即可。',
        empty: '暂无记录。',
        'gate.requireIdentity': '要求项目身份',
        'gate.requireExperts': '要求先声明专家',
        'gate.strongMode': '强力模式：新领域必须有对应专家',
        'gate.inferIntent': '先揣摩整段对话的意图再动手',
        'gate.tdd': '按 TDD 拆步骤（先给出会失败的检查）',
        'gate.challenge': '有风险或与规则冲突时先反驳再动手',
        'gate.askPolicy': '自己决定，不要停下来问用户',
        'gate.requireUrls': '前端/路由改动必须给出受影响的 URL',
        'gate.debugFirst': 'bug 必须先找到根因才能改代码',
        'gate.scopeGuard': '改到项目目录之外必须先询问',
        'gate.carryOver': '打断只是补充，不叫停就继续未完成的工作',
        'gate.archDoc': '架构改动必须先更新 ARCHITECTURE.md（架构图 + 日期）',
        'gate.finishFix': '改坏了要顺手修好并重跑验证，才能汇报',
        'gate.promptEngineering': '动手前先把用户需求细化成可验证的结构化提示',
        'gate.requireDomain': '要求判定并覆盖本次需求的领域',
        'gate.requireStandards': '要求设计/后端工作先有明确标准',
        'gate.requireFramework': '要求先选提示词框架与思维方法',
        'gate.requirePlan': '要求先给理解与计划',
        'gate.promptEngineering': 'Refine user requests into structured, verifiable prompts before acting',
        'gate.enforceLock': '强制全局文件锁',
        'gate.requireDigest': '提示过期摘要与路线捷径',
        'gate.yieldToPlanMode': '计划模式下自动让位',
        'gate.crossSession': '跨会话在场感知、架构通知与信件',
        'gate.presenceInject': '同项目会话活动时注入“谁在做什么”实况',
        'gate.planCarry': '在消息流尾部携带目标与计划进度，防止会话漂移',
        'gate.truthAudit': '验尸 DONE 报告：证据声明必须对得上真实执行、目标覆盖率必须达标',

        'num.minUnderstandingChars': '理解段落最少字数',
        'num.maxDenialsPerTurn': '单轮最多拒绝次数',
        'num.minSources': '专家必须引用的来源数',
        'num.minProcedureSteps': '专家必须列出的步骤数',
        'num.routeMatchMin': '判定为接近匹配的路线分数',
        'num.routeHintMin': '仍会展示的最低路线分数',
        'num.routeMinSteps': '一条路线至少需要的步骤数',
        'num.tagWeight': '标签在路线评分中的占比',
        'num.staleReportLimit': '每次提示最多列出的过期摘要数',
        'num.planCarrySteps': '每隔多少步重注一次目标块（注意力保鲜）',
        'num.driftMinCoverage': '目标覆盖率低于此值即判偷换目标（0-1）',
        'gate.updateScan': '后台主动检测插件更新，有新版时在会话里提示',
        'num.updateScanHours': '后台更新检查间隔（小时）',
        taggedRoutes: '带标签路线',
        tagWeightNow: '标签权重',
        reportMetrics: '报告参数',
        update: '版本更新',
        updateHint: '对比本插件与 GitHub 远程。检查只读取；更新会快进合并插件目录，需重启 DSH 才生效。',
        updateCurrent: '当前版本',
        updateLatest: 'GitHub 最新',
        updateBehind: '落后',
        updateAhead: '领先',
        updateCheck: '检查更新',
        updateChecking: '检查中…',
        updateNow: '立即更新',
        updateUpdating: '更新中…',
        upToDate: '已是最新。',
        updateAvailable: '有可用更新。',
        updateDone: '已更新——重启或重载 DSH 后生效。',
        updateFailed: '更新被拒绝。',
        updateDirty: '工作区有未提交改动，更新已阻止，请先提交。',
        updateNotRepo: '该安装不是 git 仓库，无法自动更新。',
        updateError: '无法连接更新接口。',
        updateTimeout: '更新在 120 秒内没有回应——到 GitHub 的网络太慢，请检查网络后重试。',
      },
    }

    /** Boolean gates, in page order. Stored as `on` / `off` so the native form can edit them. */
    const GATES = [
      'requireIdentity',
      'requireExperts',
      'strongMode',
      'inferIntent',
      'tdd',
      'challenge',
      'askPolicy',
      'requireUrls',
      'debugFirst',
      'scopeGuard',
      'carryOver',
      'archDoc',
      'finishFix',
      'requireDomain',
      'requireStandards',
      'requireFramework',
      'requirePlan',
      'enforceLock',
      'requireDigest',
      'yieldToPlanMode',
      'crossSession',
      'presenceInject',
      'planCarry',
      'truthAudit',
      'updateScan',
    ]
    /**
     * Tunable metrics, staged as text and committed as numbers. `ratio` fields are
     * 0-1 shares; the rest are whole counts.
     */
    const GATE_METRICS = [
      ['minUnderstandingChars', 'int'],
      ['maxDenialsPerTurn', 'int'],
      ['minSources', 'int'],
      ['minProcedureSteps', 'int'],
      ['routeMinSteps', 'int'],
      ['routeMatchMin', 'ratio'],
      ['routeHintMin', 'ratio'],
      ['tagWeight', 'ratio'],
      ['planCarrySteps', 'int'],
      ['driftMinCoverage', 'ratio'],
      ['updateScanHours', 'int'],
    ]
    /** Knobs that only affect what the prompt reports, so they live with the report. */
    const REPORT_METRICS = [['staleReportLimit', 'int']]

    const NUMBERS = [...GATE_METRICS, ...REPORT_METRICS]
    /**
     * Read one gate switch.
     *
     * A gate the stored config does not mention is ON: that is its schema default, and
     * showing the raw stored value made every newly added gate look disabled.
     */
    const isOn = (value) => {
      if (value === undefined || value === null || value === '') return true
      if (value === true) return true
      return String(value).trim().toLowerCase() === 'on'
    }

    /** Read the current user layer, which is what "changed" means. */
    const isOverridden = (user, name) =>
      user !== undefined && user !== null && typeof user === 'object' && Object.hasOwn(user, name)

    const THEME_ID = 'weline-better-dsh-theme'
    /** Install the page's stylesheet once. System colours, so light and dark both work. */
    const installTheme = () => {
      if (typeof document === 'undefined' || document.getElementById(THEME_ID) !== null) return
      const style = document.createElement('style')
      style.id = THEME_ID
      style.textContent = `
:root{--wb-tint:#0071e3;--wb-tint-soft:rgba(0,113,227,.12);--wb-label:#1d1d1f;--wb-2nd:#6e6e73;--wb-card:#fff;--wb-fill:rgba(120,120,128,.16);--wb-sep:rgba(60,60,67,.16);--wb-danger:#d70015;--wb-green:#1a7f37;--wb-shadow:0 1px 2px rgba(0,0,0,.06)}
@media (prefers-color-scheme:dark){:root{--wb-tint:#0a84ff;--wb-tint-soft:rgba(10,132,255,.22);--wb-label:#f5f5f7;--wb-2nd:#98989d;--wb-card:#2c2c2e;--wb-fill:rgba(120,120,128,.32);--wb-sep:rgba(84,84,88,.5);--wb-danger:#ff453a;--wb-green:#32d74b;--wb-shadow:none}}
.wb-root{font:400 15px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue","PingFang SC",sans-serif;color:var(--wb-label);-webkit-font-smoothing:antialiased;padding:4px 2px 28px}
.wb-head{display:flex;align-items:flex-start;gap:12px;margin:0 0 14px}
.wb-title{margin:0;font-size:22px;line-height:1.25;font-weight:600;letter-spacing:-.01em}
.wb-build{font-size:11px;font-weight:500;color:var(--wb-2nd);margin-left:6px}
.wb-sub{margin:4px 0 0;font-size:13px;color:var(--wb-2nd);max-width:62ch}
.wb-spacer{margin-left:auto}
.wb-btn{font:inherit;font-size:14px;color:var(--wb-tint);background:none;border:0;border-radius:8px;padding:6px 10px;cursor:pointer}
.wb-btn:hover{background:var(--wb-tint-soft)}
.wb-btn:focus-visible{outline:2px solid var(--wb-tint);outline-offset:2px}
.wb-btn[disabled]{color:var(--wb-2nd);cursor:default;background:none}
.wb-tabs{display:inline-flex;padding:2px;gap:2px;background:var(--wb-fill);border-radius:9px;margin:0 0 16px}
.wb-tab{font:inherit;font-size:13px;font-weight:500;color:var(--wb-label);background:none;border:0;border-radius:7px;padding:5px 14px;cursor:pointer;transition:background .18s ease}
.wb-tab[aria-selected="true"]{background:var(--wb-card);box-shadow:var(--wb-shadow)}
.wb-tab:focus-visible{outline:2px solid var(--wb-tint);outline-offset:2px}
.wb-card{background:var(--wb-card);border-radius:12px;box-shadow:var(--wb-shadow);overflow:hidden;margin:0 0 18px}
.wb-cardhead{padding:11px 14px 6px;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--wb-2nd)}
.wb-cardnote{padding:0 14px 10px;font-size:12px;color:var(--wb-2nd)}
.wb-row{display:flex;align-items:center;gap:12px;min-height:44px;padding:0 14px;border-top:.5px solid var(--wb-sep)}
.wb-row:first-of-type{border-top:0}
.wb-rowlabel{flex:1 1 auto;font-size:15px}
.wb-rowsmall{font-size:12px;color:var(--wb-2nd)}
.wb-switch{position:relative;flex:0 0 auto;width:51px;height:31px;border-radius:16px;border:0;padding:0;background:var(--wb-fill);cursor:pointer;transition:background .22s ease}
.wb-switch[aria-checked="true"]{background:var(--wb-green)}
.wb-switch:focus-visible{outline:2px solid var(--wb-tint);outline-offset:2px}
.wb-switch[disabled]{opacity:.5;cursor:default}
.wb-knob{position:absolute;top:2px;left:2px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 2px 4px rgba(0,0,0,.18);transition:transform .22s cubic-bezier(.3,.9,.4,1)}
.wb-switch[aria-checked="true"] .wb-knob{transform:translateX(20px)}
.wb-input{font:inherit;font-size:15px;color:var(--wb-label);background:none;border:0;border-radius:8px;padding:6px 8px;text-align:right;width:96px}
.wb-input:focus-visible{outline:2px solid var(--wb-tint);outline-offset:1px}
.wb-input[aria-invalid="true"]{color:var(--wb-danger)}
.wb-area{font:inherit;font-size:14px;line-height:1.5;color:var(--wb-label);background:var(--wb-card);border:.5px solid var(--wb-sep);border-radius:10px;padding:10px 12px;width:100%;box-sizing:border-box;resize:vertical}
.wb-area:focus-visible{outline:2px solid var(--wb-tint);outline-offset:1px}
.wb-note{font-size:12px;color:var(--wb-2nd);padding:0 14px 10px}
.wb-note-danger{color:var(--wb-danger)}
.wb-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:10px;padding:4px 14px 14px}
.wb-stat{display:flex;flex-direction:column;gap:6px;padding:12px;border-radius:11px;background:var(--wb-fill)}
.wb-badge{width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:var(--wb-tint-soft);color:var(--wb-tint);font-size:11px;font-weight:700;letter-spacing:.02em}
.wb-num{font-size:21px;font-weight:600;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
.wb-cap{font-size:11px;color:var(--wb-2nd)}
.wb-table{width:100%;border-collapse:collapse;font-size:14px}
.wb-table th{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--wb-2nd);text-align:left;padding:9px 14px;border-top:.5px solid var(--wb-sep)}
.wb-table td{padding:9px 14px;border-top:.5px solid var(--wb-sep);vertical-align:middle}
.wb-table td.wb-r,.wb-table th.wb-r{text-align:right;font-variant-numeric:tabular-nums}
.wb-bar{height:6px;border-radius:3px;background:var(--wb-fill);overflow:hidden;min-width:64px}
.wb-barfill{height:100%;border-radius:3px;background:var(--wb-tint)}
@media (prefers-reduced-motion:reduce){.wb-switch,.wb-knob,.wb-tab{transition:none}}
`
      document.head.appendChild(style)
    }

    /** iOS-style switch: a button with role switch, so it is operable and announced. */
    const Toggle = (props) => h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': props.checked ? 'true' : 'false',
      'aria-label': props.label,
      className: 'wb-switch',
      disabled: props.disabled,
      onClick: props.onChange,
    }, h('span', { className: 'wb-knob' }))

    const Row = (props) => h('div', { className: 'wb-row' }, props.children)

    /**
     * The page.
     * @param formOf lazy namespace-form accessor, so a Host that has not described
     *   the namespace yet cannot take the page down.
     * @param t translator bound to this namespace.
     * @param ctx browser plugin context.
     */
    const makePage = (formOf, t, ctx) => {
      const Component = () => {
        installTheme()
        const form = formOf()
        const [snapshot, setSnapshot] = React.useState(() => (form === null || form === undefined
          ? { status: 'unavailable' }
          : form.getSnapshot()))
        const [draft, setDraft] = React.useState({})
        /** Shown state of a switch the user just flipped, before the Host answers. */
        const [flips, setFlips] = React.useState({})
        const [busy, setBusy] = React.useState(false)
        const [failed, setFailed] = React.useState(false)
        const [tab, setTab] = React.useState('gates')
        const [, setLocaleTick] = React.useState(0)
        const [learned, setLearned] = React.useState(undefined)
        const [update, setUpdate] = React.useState(undefined)
        const [updateBusy, setUpdateBusy] = React.useState(false)
        const [updateMsg, setUpdateMsg] = React.useState(null)

        React.useEffect(() => {
          if (form === null || form === undefined) return () => {}
          const off = form.subscribe(() => { setSnapshot(form.getSnapshot()) })
          setSnapshot(form.getSnapshot())
          return off
        }, [])

        React.useEffect(() => ctx.on('locale/change', () => { setLocaleTick((tick) => tick + 1) }), [])

        /** Draft of the architecture document, and the panel's own save state. */
        const [archText, setArchText] = React.useState('')
        const [archBusy, setArchBusy] = React.useState(false)
        const [archStatus, setArchStatus] = React.useState('')

        /** Save the draft through the same route the panel reads from. */
        const saveArchitecture = () => {
          if (typeof fetch !== 'function') return
          setArchBusy(true)
          setArchStatus('')
          fetch('weline-better-dsh/state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cwd: learned === undefined || learned === null ? undefined : learned.directory, content: archText }),
          })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then(() => { setArchStatus(t('archSaved')); loadLearned(learned === undefined || learned === null ? undefined : learned.directory) })
            .catch(() => { setArchStatus(t('saveFailed')) })
            .finally(() => { setArchBusy(false) })
        }

        const loadLearned = (cwd) => {
          if (typeof fetch !== 'function') { setLearned(null); return }
          const query = typeof cwd === 'string' && cwd.length > 0 ? `?cwd=${encodeURIComponent(cwd)}` : ''
          fetch(`weline-better-dsh/state${query}`, { cache: 'no-store' })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then((value) => {
              setLearned(value)
              setArchText((current) => (current.length === 0 && value?.architecture !== undefined
                ? value.architecture.content : current))
            })
            .catch(() => { setLearned(null) })
        }
        React.useEffect(() => { loadLearned() }, [])

        /** Version update: GET only reads the remote comparison, POST is the user's explicit pull. */
        const loadUpdate = () => {
          if (typeof fetch !== 'function') { setUpdate(null); return }
          setUpdate(undefined)
          fetch('weline-better-dsh/update', { cache: 'no-store' })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then((value) => { setUpdate(value) })
            .catch(() => { setUpdate(null) })
        }
        const applyPluginUpdate = () => {
          if (updateBusy === true || update === undefined || update === null) return
          setUpdateBusy(true)
          setUpdateMsg(null)
          // The server now keeps one network exchange in the whole POST, but a slow
          // remote can still stretch it — give the request a hard ceiling with a
          // message that says what happened instead of the bare "cannot connect".
          const control = new AbortController()
          const ceiling = setTimeout(() => { control.abort() }, 120_000)
          fetch('weline-better-dsh/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: control.signal })
            .then((response) => response.json())
            .then((value) => {
              setUpdate(value.state === undefined || value.state === null ? update : value.state)
              setUpdateMsg(value.ok === true
                ? { ok: true, text: t('updateDone') }
                : { ok: false, text: `${t('updateFailed')} ${String(value.error ?? '')}`.trim() })
            })
            .catch((reason) => {
              setUpdateMsg({
                ok: false,
                text: reason !== null && typeof reason === 'object' && reason.name === 'AbortError'
                  ? t('updateTimeout') : t('updateError'),
              })
            })
            .finally(() => { clearTimeout(ceiling); setUpdateBusy(false) })
        }
        React.useEffect(() => { loadUpdate() }, [])

        const value = snapshot.value ?? {}
        const disabled = snapshot.writable === false || form === null || form === undefined

        /** Commit one field: booleans go as on/off, numbers as integers, the rest as text. */
        const commit = (name, next) => {
          if (disabled || busy) return Promise.resolve(false)
          setBusy(true)
          setFailed(false)
          return Promise.resolve(form.mutate([{ op: 'set', path: [name], value: next }], snapshot.revision))
            .then(() => { setDraft((rest) => { const copy = { ...rest }; delete copy[name]; return copy }) })
            .catch(() => { setFailed(true) })
            .finally(() => { setBusy(false) })
        }

        /** Revert one field to the bundle default. */
        const clear = (name) => {
          if (disabled || busy) return
          setBusy(true)
          setFailed(false)
          Promise.resolve(form.mutate([{ op: 'unset', path: [name] }], snapshot.revision))
            .catch(() => { setFailed(true) })
            .finally(() => { setBusy(false) })
        }

        if (snapshot.status === 'loading') return h('p', { className: 'wb-root' }, t('loading'))
        if (snapshot.status === 'unavailable') return h('p', { className: 'wb-root' }, t('unavailable'))

        /**
         * Which layer the gate switches edit. Per project is the default: the same
         * profile serves many repositories, and one of them usually needs a gate
         * off while the others keep it.
         */
        const [gateScope, setGateScope] = React.useState('project')
        const [gateBusy, setGateBusy] = React.useState(false)
        const [gateFailed, setGateFailed] = React.useState(false)

        const gatesView = learned !== undefined && learned !== null ? learned.gates : undefined
        const projectOverrides = gatesView !== undefined && gatesView !== null ? (gatesView.project ?? {}) : {}
        const projectChosen = (name) => Object.prototype.hasOwnProperty.call(projectOverrides, name)

        /** What the switch shows: the project's own choice, or the profile default. */
        const gateShown = (name) => (gateScope === 'project'
          ? (projectChosen(name) ? projectOverrides[name] === true : isOn(value[name]))
          : isOn(value[name]))

        const gateOverridden = (name) => (gateScope === 'project'
          ? projectChosen(name)
          : isOverridden(snapshot.user, name))

        /** Write this project's overrides; null removes one and falls back to the profile. */
        const writeProjectGates = (patch) => {
          if (typeof fetch !== 'function' || learned === undefined || learned === null) {
            setGateFailed(true)
            return Promise.resolve(false)
          }
          setGateBusy(true)
          setGateFailed(false)
          return fetch('weline-better-dsh/state', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cwd: learned.directory, gates: patch }),
          })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then(() => { loadLearned(learned.directory) })
            .catch(() => { setGateFailed(true) })
            .finally(() => { setGateBusy(false) })
        }

        const flipGate = (name) => {
          if (disabled || busy || gateBusy) return
          const next = !gateShown(name)
          setFlips((rest) => ({ ...rest, [name]: next }))
          const done = gateScope === 'project' ? writeProjectGates({ [name]: next }) : commit(name, next ? 'on' : 'off')
          done.finally(() => { setFlips((rest) => { const copy = { ...rest }; delete copy[name]; return copy }) })
        }

        const resetGate = (name) => {
          if (gateScope === 'project') writeProjectGates({ [name]: null })
          else clear(name)
        }

        /** One switch row; grouped below so the list reads as four sections. */
        const gateRow = (name) => h(Row, { key: name },
          h('span', { className: 'wb-rowlabel' }, t(`gate.${name}`)),
          gateOverridden(name)
            ? h('button', {
              key: 'reset',
              type: 'button',
              className: 'wb-btn',
              disabled: gateBusy || busy,
              onClick: () => { resetGate(name) },
            }, t('reset'))
            : null,
          Toggle({
            checked: flips[name] === undefined ? gateShown(name) : flips[name],
            disabled: disabled || busy || gateBusy,
            label: t(`gate.${name}`),
            onChange: () => { flipGate(name) },
          }))

        /**
         * Four sections instead of one long list. Membership mirrors the host's
         * GATE_GROUPS; unknown names are simply skipped by the filter.
         */
        const GATE_SECTIONS = [
          ['process', ['requireIdentity', 'requireExperts', 'strongMode', 'requireDomain', 'requireStandards', 'requireFramework', 'requirePlan']],
          ['quality', ['debugFirst', 'tdd', 'finishFix', 'requireUrls', 'requireDigest']],
          ['safety', ['enforceLock', 'scopeGuard']],
          ['manner', ['inferIntent', 'askPolicy', 'challenge', 'carryOver', 'archDoc', 'promptEngineering', 'yieldToPlanMode']],
        ]
        const gateRows = GATE_SECTIONS.map(([group, names]) => h('div', { key: group, className: 'wb-card' }, [
          h('div', { key: 'head', className: 'wb-cardhead' }, t(`group.${group}`)),
          ...names.filter((name) => GATES.includes(name)).map(gateRow),
        ]))

        const metricRow = (name, kind) => {
          const shown = draft[name] ?? (value[name] === undefined ? '' : String(value[name]))
          const parsed = Number(shown)
          const valid = shown.trim() !== '' && Number.isFinite(parsed) && parsed >= 0
            && (kind === 'ratio' ? parsed <= 1 : Number.isSafeInteger(parsed))
          return h(Row, { key: name },
            h('span', { className: 'wb-rowlabel' }, t(`num.${name}`)),
            h('input', {
              id: `wbd-${name}`,
              className: 'wb-input',
              type: 'number',
              min: 0,
              step: 1,
              value: shown,
              disabled: disabled || busy,
              'aria-invalid': valid ? 'false' : 'true',
              'aria-describedby': valid ? undefined : `wbd-${name}-err`,
              onChange: (event) => { setDraft((rest) => ({ ...rest, [name]: event.target.value })) },
              onBlur: () => { if (valid && draft[name] !== undefined) commit(name, parsed) },
            }),
            valid ? null : h('span', { id: `wbd-${name}-err`, className: 'wb-rowsmall', style: { color: 'var(--wb-danger)' } }, t('invalid')))
        }
        const gateMetricRows = GATE_METRICS.map(([name, kind]) => metricRow(name, kind))

        /** One project is read at a time; the reader can see and switch which. */
        const projectPicker = learned !== undefined && learned !== null && (learned.projects ?? []).length > 1
          ? h('select', {
            key: 'picker',
            className: 'wb-input',
            value: learned.directory,
            style: { textAlign: 'left', width: 'auto', maxWidth: '46ch' },
            onChange: (event) => { loadLearned(event.target.value) },
          }, learned.projects.map(path => h('option', { key: path, value: path }, path)))
          : null

        const tabButton = (key, label) => h('button', {
          key,
          type: 'button',
          role: 'tab',
          className: 'wb-tab',
          'aria-selected': tab === key ? 'true' : 'false',
          onClick: () => { setTab(key) },
        }, label)

        /** One statistics tile: glyph badge, big number, caption. */
        const stat = (key, glyph, number, caption) => h('div', { key, className: 'wb-stat' }, [
          h('span', { key: 'b', className: 'wb-badge' }, glyph),
          h('span', { key: 'n', className: 'wb-num' }, String(number)),
          h('span', { key: 'c', className: 'wb-cap' }, caption),
        ])

        const emptyRow = (key, text) => h('div', { key, className: 'wb-note' }, text)

        const learnedBody = learned === undefined
          ? h('p', { className: 'wb-cardnote' }, t('loading'))
          : learned === null
            ? h('p', { className: 'wb-cardnote' }, t('unavailable'))
            : h('div', { key: 'data' }, [
              h('div', { key: 'stats', className: 'wb-stats' }, [
                ...learned.frameworks.map((entry) => stat(`fw-${entry.name}`, entry.name.slice(0, 4), entry.uses, entry.name)),
                ...learned.thinking.map((entry) => stat(`th-${entry.name}`, entry.name, entry.uses, entry.name)),
                stat('cat-total', 'CAT', learned.categories.length, t('categories')),
                stat('route-total', 'RTE', learned.routes.length, t('routes')),
                stat('tagged', 'TAG', learned.tagStats === undefined ? 0 : learned.tagStats.tagged, t('taggedRoutes')),
                stat('weight', 'WGT', learned.tagStats === undefined ? '—' : learned.tagStats.weight, t('tagWeightNow')),
              ]),
              h('div', { key: 'proj', className: 'wb-cardhead' }, `${t('project')} · ${learned.directory}`),
              learned.routes.length === 0 && learned.catalogue.length === 0
                ? emptyRow('none', t('empty'))
                : h('table', { key: 'table', className: 'wb-table' }, [
                  h('thead', { key: 'h' }, h('tr', { key: 'r' }, [
                    h('th', { key: 'a' }, t('routes')),
                    h('th', { key: 'b', className: 'wb-r' }, 'steps'),
                    h('th', { key: 'c', className: 'wb-r' }, t('uses')),
                  ])),
                  h('tbody', { key: 'b' }, learned.routes.length === 0
                    ? [h('tr', { key: 'empty' }, h('td', { colSpan: 3, className: 'wb-notes' }, t('empty')))]
                    : learned.routes.map((entry, index) => h('tr', { key: `r-${index}` }, [
                      h('td', { key: 'a' }, entry.requirement),
                      h('td', { key: 'b', className: 'wb-r' }, String(entry.steps)),
                      h('td', { key: 'c', className: 'wb-r' }, String(entry.uses)),
                    ]))),
                ]),
              h('div', { key: 'catalogue-head', className: 'wb-cardhead' }, t('catalogue')),
              h('table', { key: 'catalogue', className: 'wb-table' }, [
                h('thead', { key: 'h' }, h('tr', { key: 'r' }, [
                  h('th', { key: 'a' }, t('catalogue')),
                  h('th', { key: 'b' }, 'discipline'),
                  h('th', { key: 'c', className: 'wb-r' }, 'rules'),
                ])),
                h('tbody', { key: 'b' }, learned.catalogue.map((entry) => h('tr', { key: entry.name }, [
                  h('td', { key: 'a' }, entry.name),
                  h('td', { key: 'b' }, entry.kind),
                  h('td', { key: 'c', className: 'wb-r' }, String(entry.rules.length)),
                ]))),
              ]),
            ])

        return h('section', { className: 'wb-root' }, [
          h('div', { key: 'head', className: 'wb-head' }, [
            h('div', { key: 'txt' }, [
              h('h3', { key: 't', className: 'wb-title' }, [t('title'), h('span', { key: 'b', className: 'wb-build' }, 'v4')]),
              h('p', { key: 'd', className: 'wb-sub' }, t('description')),
            ]),
            h('div', { key: 'act', className: 'wb-spacer' }, h('button', {
              type: 'button',
              className: 'wb-btn',
              title: t('reloadHint'),
              onClick: () => { try { window.location.reload() } catch { /* navigation refused */ } },
            }, t('reloadUi'))),
          ]),
          h('div', { key: 'tabs', className: 'wb-tabs', role: 'tablist' }, [
            tabButton('gates', t('gates')),
            tabButton('learned', t('learned')),
            tabButton('arch', t('architecture')),
            tabButton('update', t('update')),
          ]),
          failed ? h('p', { key: 'fail', className: 'wb-note wb-note-danger', role: 'alert' }, t('saveFailed')) : null,
          disabled ? h('p', { key: 'ro', className: 'wb-note', role: 'status' }, t('readOnly')) : null,
          tab === 'gates'
            ? h('div', { key: 'gates' }, [
              h('div', { key: 'scope', className: 'wb-card' }, [
                h('div', { key: 'h', className: 'wb-cardhead' }, t('gateScope')),
                h('div', { key: 't', className: 'wb-tabs', role: 'tablist', style: { margin: '0 0 10px' } }, [
                  h('button', {
                    key: 'project', type: 'button', role: 'tab', className: 'wb-tab',
                    'aria-selected': gateScope === 'project' ? 'true' : 'false',
                    onClick: () => { setGateScope('project') },
                  }, t('scopeProject')),
                  h('button', {
                    key: 'profile', type: 'button', role: 'tab', className: 'wb-tab',
                    'aria-selected': gateScope === 'profile' ? 'true' : 'false',
                    onClick: () => { setGateScope('profile') },
                  }, t('scopeProfile')),
                ]),
                h('div', { key: 'n', className: 'wb-cardnote' },
                  gateScope === 'project' ? t('scopeProjectHint') : t('scopeProfileHint')),
                h('div', { key: 'p', className: 'wb-cardnote', style: { marginTop: '6px' } }, [
                  projectPicker,
                  learned !== undefined && learned !== null && typeof learned.directory === 'string'
                    ? h('span', { key: 'd', style: { marginLeft: '8px', fontFamily: 'ui-monospace, Menlo, monospace' } }, learned.directory)
                    : null,
                ]),
                gateScope === 'project' && Object.keys(projectOverrides).length > 0
                  ? h('div', { key: 'o', className: 'wb-cardnote' },
                    `${t('scopeOverrides')}: ${Object.keys(projectOverrides).join(', ')}`)
                  : null,
                gateFailed ? h('p', { key: 'f', className: 'wb-note wb-note-danger', role: 'alert' }, t('saveFailed')) : null,
              ]),
              ...gateRows,
              h('div', { key: 'c2', className: 'wb-card' }, [
                h('div', { key: 'h', className: 'wb-cardhead' }, t('limits')),
                ...gateMetricRows,
              ]),
            ])
            : null,
          tab === 'arch'
            ? h('div', { key: 'arch', className: 'wb-card' }, [
              h('div', { key: 'h', className: 'wb-cardhead' }, [
                t('architecture'),
                h('button', {
                  key: 'save', type: 'button', className: 'wb-btn', style: { marginLeft: '10px', fontSize: '12px' },
                  disabled: archBusy === true,
                  onClick: () => { saveArchitecture() },
                }, archBusy === true ? t('saving') : t('archSave')),
                archStatus === '' ? null : h('span', { key: 's', style: { marginLeft: '8px', fontSize: '12px', opacity: 0.7 } }, archStatus),
              ]),
              h('div', { key: 'n', className: 'wb-cardnote' }, t('archHint')),
              projectPicker,
              h('div', { key: 'body', style: { padding: '0 14px 14px' } }, h('textarea', {
                className: 'wb-area',
                rows: 18,
                value: archText,
                spellCheck: false,
                onChange: (event) => { setArchText(event.target.value) },
                style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '13px' },
              })),
              learned !== undefined && learned !== null && learned.architecture !== undefined
                ? h('div', { key: 'state', className: 'wb-cardnote' }, [
                  learned.architecture.exists ? null : t('archMissing'),
                  learned.architecture.exists && !learned.architecture.hasDiagram ? ` ${t('archNoDiagram')}` : '',
                  learned.architecture.exists && !learned.architecture.datedToday ? ` ${t('archStale')}` : '',
                  ` · ${learned.architecture.path}`,
                ])
                : null,
            ])
            : null,
          tab === 'update'
            ? h('div', { key: 'update', className: 'wb-card' }, [
              h('div', { key: 'h', className: 'wb-cardhead' }, [
                t('update'),
                h('button', {
                  key: 'check', type: 'button', className: 'wb-btn', style: { marginLeft: '10px', fontSize: '12px' },
                  disabled: update === undefined,
                  onClick: () => { loadUpdate() },
                }, update === undefined ? t('updateChecking') : t('updateCheck')),
                h('button', {
                  key: 'apply', type: 'button', className: 'wb-btn', style: { marginLeft: '6px', fontSize: '12px' },
                  disabled: updateBusy === true || update === undefined || update === null
                    || update.isRepo !== true || update.dirty === true || update.behind <= 0,
                  onClick: () => { applyPluginUpdate() },
                }, updateBusy === true ? t('updateUpdating') : t('updateNow')),
              ]),
              h('div', { key: 'n', className: 'wb-cardnote' }, t('updateHint')),
              update === undefined
                ? h('div', { key: 'loading', className: 'wb-note', role: 'status' }, t('updateChecking'))
                : update === null
                  ? h('div', { key: 'err', className: 'wb-note wb-note-danger', role: 'alert' }, t('updateError'))
                  : h('div', { key: 'body' }, [
                    h(Row, { key: 'r1' }, [
                      h('span', { key: 'l', className: 'wb-rowlabel' }, t('updateCurrent')),
                      h('span', { key: 'v', className: 'wb-rowsmall', style: { fontFamily: 'ui-monospace, Menlo, monospace' } },
                        `${update.build ?? ''}${update.current ? ` · ${String(update.current).slice(0, 7)}` : ''}${update.branch ? ` · ${update.branch}` : ''}`),
                    ]),
                    h(Row, { key: 'r2' }, [
                      h('span', { key: 'l', className: 'wb-rowlabel' }, t('updateLatest')),
                      h('span', { key: 'v', className: 'wb-rowsmall', style: { fontFamily: 'ui-monospace, Menlo, monospace' } },
                        `${update.latest ? String(update.latest).slice(0, 7) : '—'}${update.latestTag ? ` · ${update.latestTag}` : ''}`),
                    ]),
                    h(Row, { key: 'r3' }, [
                      h('span', { key: 'l', className: 'wb-rowlabel' }, `${t('updateBehind')} / ${t('updateAhead')}`),
                      h('span', { key: 'v', className: 'wb-rowsmall' }, `${update.behind} / ${update.ahead}`),
                    ]),
                    update.isRepo !== true
                      ? h('div', { key: 'st', className: 'wb-note wb-note-danger', role: 'alert' }, t('updateNotRepo'))
                      : update.dirty === true
                        ? h('div', { key: 'st', className: 'wb-note wb-note-danger', role: 'alert' }, t('updateDirty'))
                        : update.behind > 0
                          ? h('div', { key: 'st', className: 'wb-note', role: 'status' }, t('updateAvailable'))
                          : h('div', { key: 'st', className: 'wb-note', role: 'status' }, t('upToDate')),
                    typeof update.error === 'string' && update.error.length > 0
                      ? h('div', { key: 'fe', className: 'wb-note wb-note-danger', role: 'alert' }, update.error)
                      : null,
                    updateMsg === null ? null : h('div', {
                      key: 'um',
                      className: updateMsg.ok === true ? 'wb-note' : 'wb-note wb-note-danger',
                      role: updateMsg.ok === true ? 'status' : 'alert',
                    }, updateMsg.text),
                    typeof update.remote === 'string' && update.remote.length > 0
                      ? h('div', { key: 'rm', className: 'wb-note' }, update.remote)
                      : null,
                  ]),
            ])
            : null,
          tab === 'learned'
            ? h('div', { key: 'learned', className: 'wb-card' }, [
              h('div', { key: 'h', className: 'wb-cardhead' }, [
                t('learned'),
                h('button', {
                  key: 'r', type: 'button', className: 'wb-btn', style: { marginLeft: '10px', fontSize: '12px' },
                  onClick: () => { loadLearned() },
                }, t('refresh')),
              ]),
              h('div', { key: 'n', className: 'wb-cardnote' }, t('learnedHint')),
              projectPicker,
              h('div', { key: 'reportknob', className: 'wb-card' }, [
                h('div', { key: 'h', className: 'wb-cardhead' }, t('reportMetrics')),
                ...REPORT_METRICS.map(([name, kind]) => h('div', { key: name, className: 'wb-row' }, [
                  h('span', { key: 'l', className: 'wb-rowlabel' }, t(`num.${name}`)),
                  h('input', {
                    key: 'i', className: 'wb-input', type: 'number', min: 0, step: 1,
                    value: draft[name] ?? (value[name] === undefined ? '' : String(value[name])),
                    disabled: disabled || busy,
                    onChange: (event) => { setDraft((rest) => ({ ...rest, [name]: event.target.value })) },
                    onBlur: () => {
                      const raw = draft[name]
                      if (raw === undefined) return
                      const parsed = Number(raw)
                      if (!Number.isSafeInteger(parsed) || parsed < 0) return
                      commit(name, parsed)
                    },
                  }),
                ])),
              ]),
              learned !== undefined && learned !== null && learned.categories.length > 0
                ? h('div', { key: 'cat', className: 'wb-stats', style: { paddingTop: 0 } },
                  learned.categories.map((entry) => stat(`c-${entry.name}`, entry.name.slice(0, 3).toUpperCase(),
                    entry.uses, entry.name)))
                : null,
              learnedBody,
            ])
            : null,
          busy ? h('p', { key: 'saving', className: 'wb-note', role: 'status' }, t('saving')) : null,
        ])
      }
      return Component
    }

    const SectionIcon = (props) => h('img', {
      src: `plugins/${NS}/assets/icon.png`,
      width: props.size,
      height: props.size,
      alt: '',
      style: { display: 'block', objectFit: 'contain' },
    })

    /** Register the page on both surfaces; either one is enough to reach it. */
    function apply(ctx) {
      let form
      const formOf = () => {
        if (form !== undefined) return form
        try {
          form = ctx.configForms.get(NS)
        } catch {
          form = null
        }
        return form
      }
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, DICT), 'weline-better-dsh: dictionaries')
      const Page = makePage(formOf, t, ctx)

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: NS,
        order: 60,
        label: () => t('nav'),
        locale: NS,
      }, Page))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: NS,
        order: 60,
      }, SectionIcon))

      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: `${NS}#${NS}`,
        locale: NS,
      }, Page))
    }

    exports.apply = apply
    exports.inject = ['slots', 'locale', 'configForms']
    return module.exports
  },
})
