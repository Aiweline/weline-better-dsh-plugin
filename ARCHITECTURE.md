# 架构 — weline-better-dsh 插件

## 系统定位

weline-better-dsh 是一个 DSH 宿主插件（cordis bundle），在宿主进程内以**单例**运行、横跨所有会话。它通过 cordis 事件瀑布与注入点约束/增强每个会话的行为：

```
                        DSH 宿主进程（单进程，多会话）
┌────────────────────────────────────────────────────────────────┐
│                     weline-better-dsh 插件（单例）               │
│                                                                │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────────────────┐ │
│  │ 提示注入层   │  │ 门控层        │  │ 跨会话状态层            │ │
│  │ CORE_RULES  │  │ pre-execute  │  │ filelock 锁表           │ │
│  │ STAGE 提醒  │  │ 各 gate      │  │ routes/digests（按项目）│ │
│  │ systemPrompt│  │ （deny/放行）│  │ presence/消息黑板（规划）│ │
│  └──────┬──────┘  └──────┬───────┘  └───────────┬────────────┘ │
│         │                │                      │              │
│  ┌──────┴────────────────┴──────────────────────┴────────────┐ │
│  │ cordis 接入点：agent/pre-step · tools/pre-execute(post)    │ │
│  │   agent/turn-stopping · session/event · webServer 路由     │ │
│  └───────────────────────────────────────────────────────────┘ │
│                                                                │
│  工具面：better_dsh（identity/expert/rule/route/digest 台账读写）│
└──────┬───────────────────┬───────────────────┬────────────────┘
       │ 注入/拦截          │ steer（跨会话投递） │ 读写
┌──────┴──────┐    ┌──────┴──────┐      ┌──────┴──────┐
│ 会话 A（项目P）│    │ 会话 B（项目P）│      │ 会话 C（项目Q）│
│ cwd=P        │    │ cwd=P        │      │ cwd=Q        │
└─────────────┘    └─────────────┘      └─────────────┘
       ▲ 相关性边界：只与同项目（cwd 相同/嵌套）会话共享信息，跨项目不通知
```

## 关键边界

- **提示注入 ≠ 强制**：CORE_RULES/STAGE 提醒是模型行为引导；真正硬约束在门控层（文件锁、阶段门禁、debugFirst 等）。
- **相关性边界**：跨会话共享以项目根（cwd）为边界——同项目才可见、才被通知。
- **store-and-forward**：跨会话消息在对方 step/turn 边界领取，不打断在飞工作；离线会话落黑板、上线补投。

## 变更记录

- 2026-12-18: 初版。登记两项进行中的架构变更：
  1. **调试方法论升级**（提示注入层）：`STAGE_REMINDERS.debug` 与 `debugFirst` 拒绝文案升级为链式根因定位七步（症状锚点→最短链→反向切片→二分→小窗口→假设台账→复现收口），替代原先一句式提醒。原因：用户要求插件按业界链式定位法执行根因分析；只改注入文本，门控检测逻辑不变。
  2. **跨会话感知与消息机制**（跨会话状态层，已实施）：`presence.mjs` 独立纯逻辑模块承载黑板/邮箱/相关性/格式化，`index.mjs` 只做事件接线。机制：
     - presence 注册表：`~/.dsh/better-dsh-shared/presence/<sessionId>.json` 每会话一文件无竞争，turn 开始时自动登记 任务摘要+持锁（filelock 锁表既有机制，不重写）。
     - 感知注入：pre-step 决策追加紧凑"在场实况"（≤600 字符），内容哈希不变不重复注入；无同项目会话时返回 null 零开销。
     - 架构改动通知：双通道检测——工具写 ARCHITECTURE.md（post-execute，bash 需退出码 0 证据）+ 设置面板 POST（webServer 路由直挂）；事件落 `events.jsonl`，在线会话 `agent.inject` 收件箱、离线进 `mail/<sessionId>.jsonl` 邮箱（store-and-forward），下次 pre-step 补投并标记已读。
     - 相互@：better_dsh 新增 op `sessions/presence/notify/mail/events`；notify 在线投递或入邮箱，返回送达回执。
     - 相关性边界：`sameProject` = cwd 相同或嵌套（含 `/a/bc` 前缀诱骗防护）；无关项目零通知——"信息要共享到用到的人"。
     - 开关：`crossSession`（总开关）与 `presenceInject`（感知注入）两个 volatile 配置项，面板可关。
