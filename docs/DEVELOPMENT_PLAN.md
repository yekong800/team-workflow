# Team Workflow · 开发计划

版本 0.2 · 2026-11-14 · 配套 `PRD.md`

---

## 1. 技术方案

### 1.1 插件形态

一个标准 Paseo 本地插件，id `team-workflow`，同时有客户端和服务端入口。

```
team-workflow/
  paseo-plugin.json          # { id, name, description, requirements: { paseo: ">=0.15.0" } }
  OVERVIEW.md
  package.json / tsconfig.json
  index.client.tsx           # 注册 Screen、侧栏项、面板、头部按钮、Command Center、斜杠命令、时间线渲染器
  index.server.ts            # 注册 RPC、订阅、设置、hooks、Agent 工具；启动时恢复运行
  shared/
    model.ts                 # Zod：ProjectConfig / Run / Stage / Bug / Event
    rpc.ts                   # defineRpc 契约
    subscriptions.ts         # defineSubscription 契约（事件流、运行状态流）
    settings.ts              # defineSettings
    pipeline-template.ts     # 默认流水线、默认角色 SOUL、提示词模板
  server/
    store.ts                 # .team-workflow/ 读写（原子写、jsonl 追加、启动恢复）
    engine.ts                # 状态机：阶段派发、并行层推进、门禁、bug 循环
    prompts.ts               # 阶段提示词渲染
    agents.ts                # 通过 SDK 创建/查找/发送角色 Agent
    tools.ts                 # defineAgentTool：workflow_* 六个工具
    hooks.ts                 # agent.open.before 注入工具；agent.turn.after 兜底检测
    rpc/*.ts                 # 各 RPC handler
  client/
    screen/                  # 主 Screen：导航 + 7 个视图
      TeamView.tsx  PipelineView.tsx  FeaturesView.tsx  BugsView.tsx  RunsView.tsx  SettingsView.tsx  ProjectSetup.tsx
      Inspector.tsx          # 右侧检查器（身份/技能/预算/记忆）
    panel/WorkflowPanel.tsx  # 工作区面板
    timeline/*.tsx           # 阶段派发卡、bug 清单卡、阶段完成卡
    components/              # 卡片、徽标、进度条、DAG 节点等，颜色全部来自 theme.colors
    hooks/                   # useProject / useRuns / useEvents（TanStack Query + useSubscription）
    web.ts                   # 仅 web 平台能力（无则空）
```

### 1.2 运行时关系

```
Paseo App (RN)                 Daemon                        插件子进程 (index.server.ts)
┌──────────────┐  RPC/subscr  ┌──────────┐  IPC            ┌──────────────────────────┐
│ Screen/Panel │◄────────────►│  plugin  │◄───────────────►│ engine + store           │
│ 时间线卡片    │              │  bridge  │                 │ hooks: agent.open.before │
└──────────────┘              │          │  SDK (paseo)    │        agent.turn.after  │
                              │ agents ──┼────────────────►│ tools: workflow_*        │
                              └──────────┘                 └──────────┬───────────────┘
                                                                      │ fs
                                                           <project>/.team-workflow/
```

- **真源**是 `<project>/.team-workflow/` 下的 JSON 文件，引擎在内存里持有一份并在每次变更后原子写回。
- **客户端不直接算状态**，只通过 RPC 读快照、通过订阅收增量。
- **Agent 与引擎的通信**走插件注入的工具（Agent → 引擎）和 SDK `agent.send()`（引擎 → Agent）。

### 1.3 关键 API 对照

| 需求 | Paseo API |
| --- | --- |
| 创建/复用模块工作区 | `paseo.workspaces.open(dir)` |
| 创建角色 Agent | `workspace.agents.create({ config: { provider, modeId, systemPrompt }, title, labels })` |
| 找回角色 Agent | `paseo.agents.list({ filter: { labels } })` + `project.json` 里存的 `agentId` |
| 派发阶段 | `paseo.agents.ref(id).send(prompt, { activeTurnBehavior: "steer" })` |
| Agent 回报 | `server.addHook("agent.open.before")` + `defineAgentTool` |
| 兜底检测 | `server.addHook("agent.turn.after")` + `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })` |
| 用量 | `agent.refresh()` 后读 `lastUsage` |
| 事件推送到界面 | `defineSubscription("workflow.events")` + `useSubscription` |
| 持久化设置 | `defineSettings` + `server.registerSettings` + `useSettings` |
| 时间线卡片 | `paseo.agents.ref(id).timeline.append({ type: "plugin", kind, version, data })` + `addTimelineRenderer` |
| 界面入口 | `addScreen` + `addSidebarHeaderItem` + `addWorkspacePanel` + `addHeaderButton` + `addWorkspaceRowBadgeItem` + `addCommandCenterItem` + `addSlashCommand` |
| 选模型 | `paseo.providers.*`（对应 MCP 的 `list_profiles` / `list_providers`） |

### 1.4 状态机（engine.ts）

```
Run.status: running ─► paused ─► running
             │
             ├─► completed
             ├─► needs_human  (循环超限 / workflow_block / 阶段 failed)
             └─► aborted

Stage.status: pending ─► running ─► done
                          │  └─► awaiting_approval ─► done | running(打回)
                          ├─► failed
                          └─► blocked
```

推进规则（纯函数，可单测）：

1. `nextStages(run, def)`：所有 `dependsOn` 都 `done` 且自身 `pending` 且 `enabled` 的阶段。
2. `onStageComplete(run, stageId, artifacts)`：置 done；若 `approval === "human"` 则先置 `awaiting_approval`。
3. `onBugsReported(run, bugs)`：合并 bug（按 id，新 bug 分配 id）；按门槛判定；通过 → completed；否则 `loop++`，为每个有 open/reopened bug 的平台生成 `fix:<platform>` 动态阶段，依赖全部满足后生成 `regress` 阶段。
4. `loop > maxLoops` → needs_human。

动态阶段用 id `fix:ios#3`（平台 + 轮次）避免与模板阶段冲突。

### 1.5 提示词设计原则

- 每条派发提示以 `[Team Workflow · 阶段：X · 轮次 n]` 开头，Agent 和人都能一眼识别。
- 只给路径，不贴全文；Agent 用 `workflow_get_context` 或直接读文件。
- 明确结束动作：必须调用 `workflow_complete_stage`，否则视为未完成。
- 修复提示里按 bug 逐条列出 id、严重级别、复现步骤，要求修一个标一个。
- 模板放在 `shared/pipeline-template.ts`，项目配置可覆盖。

### 1.6 测试策略

| 层 | 方法 |
| --- | --- |
| 引擎单测 | vitest，覆盖推进规则、bug 合并、门槛判定、循环上限、恢复逻辑。 |
| 存储 | 临时目录下的读写、原子性、损坏文件的降级。 |
| 工具 | 直接调用 `execute()`，断言状态机副作用；路径越界被拒绝。 |
| 集成 | 本机 daemon + 示例项目 `examples/demo-app/`（四个空工程目录 + 一个小需求），用 `claude/haiku` 之类便宜模型跑通一轮完整流水线，脚本化断言 `runs/*.json` 最终状态。 |
| 界面 | 手动：宽窗口 / 窄窗口 / 浅色主题 / 深色主题；`rg` DOM 审计进 CI。 |

---

## 2. 里程碑（2026-11-14 修订）

状态标记：✅ 完成 · 🟡 部分完成 · ⬜ 未开始 · ⛔ 被阻塞。剩余工作约 21 人日，单人全职约 4.5 周。

### M0 · 脚手架、领域模型、界面骨架 ✅（2026-11-13）

交付：插件可安装运行；引擎、存储、服务层有 31 个单测；七个视图可用；团队视图展示本机全部 Agent 并支持新建与角色绑定。此时流水线只会记录"派发"日志，不会给 Agent 发消息。

### M0.5 · 界面验收与安全护栏（0.5–1 天）

目标：在桌面端确认现有界面可用，并在接入真实派发之前补上防误操作。

1. 桌面端走查：项目初始化、团队列表、新建 Agent、绑定角色、新建需求、确认/打回、Bug 看板、设置。记录并修复报错。
2. 归档 Agent 加二次确认；正在运行的 Agent 归档时额外提示"会中断当前回合"。
3. 团队视图加"仅显示本项目 Agent"开关（按 `team-workflow/project` 标签过滤），默认关闭。
4. 新建需求前校验：所有启用阶段涉及的角色都已绑定存在的 Agent，否则列出缺失角色并禁用按钮（PRD 5.1 第 6 步）。
5. 用户调整完 `ui-prototype.html` 后，按新原型对齐视觉细节（依赖用户）。

验收：走查清单全部通过；误点归档有确认；未绑齐角色时无法启动需求。

### M1 · Agent 闭环：单阶段真实走通（约 5 天）

目标：新建需求后，需求 Agent 真的收到提示、写出 PRD、调用工具完成阶段，界面出现确认按钮。

1. `server/context.ts`：从调用工具的 Agent 反查项目、运行和当前阶段（标签 `team-workflow/project` + `project.json` 角色绑定 + 运行中阶段）。
2. `server/prompts.ts`：每类阶段的提示词模板（需求、设计、用例、接口约定、开发、集成测试、修复、回归），只给路径不贴全文，结尾强制调用完成工具；支持项目配置覆盖。
3. `server/dispatcher.ts`：真实派发器，取角色绑定的 Agent，`agents.ref(id).send()` 发送提示；Agent 不存在或已归档时阶段置 failed 并写事件。
4. `server/tools.ts`：`workflow_get_context`、`workflow_complete_stage`、`workflow_block` 三个工具，`defineAgentTool` 定义，路径一律校验在项目根内。
5. `server/hooks.ts`：`agent.open.before` 只给带 `team-workflow/project` 标签的 Agent 注入工具。
6. 新建 Agent 时同时写入角色 SOUL 作为系统提示（已完成），已有 Agent 绑定角色时提示"SOUL 需重建 Agent 才生效"。
7. 单测：context 反查、提示词渲染、工具对服务层的副作用、路径越界拒绝。
8. 实测：在 `examples/demo-app` 上跑通"需求澄清 → 人工确认 → 三个并行阶段被派发"。

注意：从本里程碑起插件带 `agent.open.before`，每次重载会让所有打开的 Agent 会话在下次空闲发消息前重开一次。重载要避开重要任务正在跑的时段。

验收：PRD 第 8 节验收 2 通过。

### M2 · 全流程与 bug 循环（约 6 天）

目标：从需求到 P0/P1 清零全程无人传话。

1. `workflow_report_bugs`、`workflow_update_bug` 工具接入服务层（引擎已实现合并、门槛、动态修复/回归阶段）。
2. `workflow_ask`：把问题转给目标角色的 Agent，答案通过 `send()` 回给提问者；`toRole: "user"` 时写事件并在界面提示。
3. `agent.turn.after` 兜底：回合结束后，若阶段仍在运行且期望产物已存在，置为"待确认"并提醒；读取时间线用 `refetch({ direction: "tail", limit: 20 })` 按 `turnId` 过滤（0.15.3 没有 `wholeTurns`）。
4. 阶段超时看门狗：超过设置里的分钟数写告警事件，不自动中止。
5. 启动恢复：插件启动时扫描所有项目的运行中阶段，确认绑定的 Agent 仍存在；不存在则阶段置 failed。
6. 用量累计：每次 `turn.after` 读取 `lastUsage` 累加到运行；超预算告警，按设置决定是否暂停。
7. `agent.archive.after`：在插件外归档的 Agent 自动从角色解绑并写事件。
8. 集成测试脚本：在 `examples/demo-app` 上用便宜模型跑一轮完整流水线，断言 `runs/*.json` 终态；人为制造反复失败验证第 5 轮后进入"需人工介入"。

验收：PRD 第 8 节验收 3、4、5 通过。

### M3 · Paseo 原生集成与界面补全（约 5 天）

1. 角色工作区面板（`addWorkspacePanel`）：当前阶段、任务说明、产物、本端待修 bug。
2. 工作区头部按钮和工作区行徽标（显示当前阶段名）。
3. 时间线卡片三种：阶段派发卡、bug 清单卡、阶段完成卡（`timeline.append` 同 id 更新）。
4. 斜杠命令 `/wf start <需求>`、`/wf status`、`/wf approve`；Command Center 补"新建需求""暂停/继续当前运行"。
5. 运行监控补真实预算条和每角色用量。
6. 窄窗口与浅色主题走查修复；按最终原型对齐。

验收：PRD 第 8 节验收 6 通过；F-UI-8 至 F-UI-11 可用。

### M4 · 稳定性与发布（约 4 天）

1. 错误路径：Agent 被删、工作区被归档、provider 不可用、`project.json` 损坏、磁盘写失败。
2. 事件文件过大时分页读取与截断。
3. 多运行排队（F-RUN-13，P2，时间允许再做）。
4. 文档：`OVERVIEW.md` 更新到真实能力、使用说明、示例项目说明。
5. 用 1–2 个真实需求内部试用，收集问题并修复。
6. 版本号 0.1.0；建议初始化 git 仓库并提交（当前目录不是 git 仓库）。

验收：PRD 第 8 节全部通过；可安装的 0.1.0。

---

## 3. 任务清单与状态

| # | 任务 | 里程碑 | 估时 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 脚手架、版本对齐、typecheck / test / audit 脚本 | M0 | — | ✅ |
| 2 | Zod 模型与默认模板（6 角色、8 阶段） | M0 | — | ✅ |
| 3 | store：原子写、jsonl、注册表 + 测试 | M0 | — | ✅ |
| 4 | engine 状态机 + 测试（含并行、门禁、bug 循环、重跑） | M0 | — | ✅ |
| 5 | settings 定义 + 设置视图 | M0 | — | ✅ |
| 6 | Screen 壳、导航、主题样式基座 | M0 | — | ✅ |
| 7 | service 层（串行队列、effects、bug-list 落盘）+ 20 个 RPC | M0 | — | ✅ |
| 8 | 项目初始化向导 + 目录扫描 | M0 | — | ✅ |
| 9 | 需求视图：新建、详情、确认/打回/重跑/手动完成、产物预览 | M0 | — | ✅ |
| 10 | 团队视图：本机全部 Agent、新建、绑定角色、归档 | M0 | — | ✅ |
| 11 | 流水线视图（分层展示 + 启停/门禁开关） | M0 | — | ✅ |
| 12 | Bug 看板、运行监控（事件轮询 + 历史） | M0 | — | ✅ |
| 13 | 事件推送改为订阅 | — | — | ⛔ SDK 0.15.3 无 `defineSubscription`，暂用 3 秒轮询 |
| 14 | 桌面端走查与修复 | M0.5 | 0.5d | ⬜ |
| 15 | 归档二次确认、仅显示本项目开关 | M0.5 | 0.25d | ⬜ |
| 16 | 新建需求前校验角色绑定 | M0.5 | 0.25d | ⬜ |
| 17 | 按新原型对齐视觉 | M0.5/M3 | 1d | ⛔ 等用户调整原型 |
| 18 | context 反查 | M1 | 0.5d | ⬜ |
| 19 | prompts 提示词模板 | M1 | 1d | ⬜ |
| 20 | 真实 dispatcher | M1 | 1d | ⬜ |
| 21 | 工具 get_context / complete_stage / block + 注入钩子 | M1 | 1.5d | ⬜ |
| 22 | M1 单测与 demo-app 实测 | M1 | 1d | ⬜ |
| 23 | 工具 report_bugs / update_bug 接入 | M2 | 1d | 🟡 引擎已完成，缺工具 |
| 24 | workflow_ask 转发 | M2 | 1d | ⬜ |
| 25 | turn.after 兜底 + 超时看门狗 | M2 | 1d | ⬜ |
| 26 | 启动恢复 | M2 | 0.5d | ⬜ |
| 27 | 用量累计与预算告警 | M2 | 1d | ⬜ |
| 28 | 外部归档自动解绑 | M2 | 0.25d | ⬜ |
| 29 | 集成测试脚本（demo-app） | M2 | 1.5d | 🟡 示例目录已建 |
| 30 | 工作区面板、头部按钮、行徽标 | M3 | 1.5d | ⬜ |
| 31 | 时间线卡片 ×3 | M3 | 1d | ⬜ |
| 32 | 斜杠命令与 Command Center 补全 | M3 | 0.5d | 🟡 已有"打开"项 |
| 33 | 预算条与每角色用量 | M3 | 0.5d | ⬜ |
| 34 | 窄窗口 / 浅色主题走查 | M3 | 1d | ⬜ |
| 35 | 错误路径与健壮性 | M4 | 2d | ⬜ |
| 36 | 事件分页与截断 | M4 | 0.5d | ⬜ |
| 37 | 文档与 OVERVIEW 更新 | M4 | 0.5d | 🟡 初版已写 |
| 38 | 内部试用与修复 | M4 | 2d | ⬜ |

## 4. 环境与前置条件

| 项 | 现状（2026-11-13 本机） | 动作 |
| --- | --- | --- |
| Paseo CLI | 0.15.3 | 无 |
| daemon | 0.15.0-buddy.4（Kinyo Buddy 桌面端托管） | 插件 `requirements.paseo` 设 `>=0.15.0`；不用 0.16 的 `background`/`backgroundWork` |
| `pluginsEnabled` | 已开启 | 无 |
| 已装插件 | neon、team-insights、team-work | 工具名加 `workflow_` 前缀避免冲突 |
| providers | claude、codex 可用 | 角色默认模型从 profile 取 |
| 参考实现 | `~/Projects/kinlucky-paseo-team-insights/paseo-plugin`（结构参考，SDK 版本 0.8 偏旧，不照抄依赖） | — |

开发循环：

```bash
cd /Users/guest2/workspace/yekong/team-workflow/plugin
npm run typecheck && npm test
paseo plugin install "$PWD"        # 首次
paseo plugin reload team-workflow  # 之后
paseo plugin ls && paseo plugin logs team-workflow
```

---

## 5. 风险登记

| 风险 | 概率 | 影响 | 缓解 |
| --- | --- | --- | --- |
| Agent 不调用完成工具 | 高 | 流水线卡住 | 提示词强约束；turn.after 兜底查产物；超时提醒；界面可手动"标记完成" |
| 并发 hook 回调乱序导致状态竞争 | 中 | 状态错误 | 引擎内部用单队列串行处理所有事件 |
| 0.15 daemon 缺某些 SDK 字段 | 中 | 功能降级 | 运行时探测 `features`，缺失时走文件真源 |
| 测试 Agent 无法执行真实测试 | 高 | 测试质量低 | v1 定位为"按用例尽力测"，输出里要求标注"未能执行"的用例 |
| 多端代码库大、上下文超限 | 中 | 开发 Agent 失败 | 长期 Agent + 每阶段只给路径；预算告警；允许用户手动 `/clear` 后由插件重发上下文 |
| 原型 UI 在 RN 中复刻成本 | 中 | M3 延期 | 先保证信息密度和层级，动画/缩放画布放 P2 |

---

## 6. 日常开发步骤

每次改动按以下顺序执行：

```bash
cd /Users/guest2/workspace/yekong/team-workflow/plugin
npm run typecheck          # 类型检查
npm test                   # vitest 单测
npm run audit              # 客户端不得使用 DOM API
paseo plugin reload team-workflow
paseo plugin ls            # 必须是 running 且无错误
paseo plugin logs team-workflow
```

然后在 Paseo 桌面端打开侧栏「Team Workflow」核对改动。

规则：

- 不要重启 daemon，会中断所有 Agent。只用 `paseo plugin reload`。
- M1 起插件带 `agent.open.before`，重载会让打开的会话在下次空闲时重开一次，避开重要任务。
- 测试用 `examples/demo-app`，不要在真实仓库上初始化项目。
- 团队视图的"归档"作用于真实 Agent。

## 7. 进度记录

### 2026-11-13 · M0 完成

已完成：

- 脚手架 `team-workflow/plugin/`，`requirements.paseo >=0.15.0`，`@getpaseo/plugin 0.15.3`，vitest。
- `shared/model.ts`（Zod 全量模型）、`shared/pipeline-template.ts`（6 个角色 SOUL、8 个阶段、动态 fix/regress 阶段 id）、`shared/settings.ts`、`shared/rpc.ts`（19 个 RPC 契约）。
- `server/engine.ts` 纯状态机 + 18 个单测；`server/store.ts` 原子写 / jsonl / 注册表 + 7 个单测；`server/service.ts`（项目级串行队列、effects 执行、bug-list.md/json 落盘）+ `server/scan.ts` + 6 个单测。合计 31 个测试通过。
- 客户端 Screen：项目（初始化向导）、团队（角色卡片 + 检查器）、流水线（分层 DAG + 启停/门禁开关）、需求（新建、详情、确认/打回/重跑/手动完成、产物预览）、Bug 看板、运行监控（执行流 + 事件轮询 + 历史）、设置。侧栏入口 + Command Center 项。
- 已安装到本机 daemon，`paseo plugin ls` 显示 `running`。

与计划的偏差（0.15.3 SDK 实际情况）：

- `defineSubscription` 在 0.15.3 不存在，事件流改为 RPC 轮询（3 秒）。等 SDK 升级后再切订阅。
- `timeline.refetch` 没有 `wholeTurns` 选项，M2 的 turn.after 兜底改用 `limit: 20` 过滤 turnId。
- `PluginTheme` 从 `@getpaseo/plugin` 根导出，不在 `/client`。
- 主题 token 只有 `surface0/1/2`、`border`、`foreground`、`foregroundMuted`、`accent`、`accentForeground`、`statusSuccess/Warning/Danger`，原型里的 `surface3/4` 用 `surface2` + 边框替代。

开放问题的处理（按 PRD 建议值）：角色模型自动取设置里的默认模型并可在检查器改；`project.json` 提交 git，`runs/`、`events/` 默认 gitignore（设置可关）；默认只开 PRD 门禁，其它阶段可在流水线视图切换。

未验证：界面渲染只做了 typecheck 与 DOM 审计，还没有在 Paseo 桌面端实际打开过（本会话无法截图桌面应用）。下次打开 Paseo 时点侧栏的「Team Workflow」图标核对。

下一步（M1）：`server/agents.ts` 创建/复用角色 Agent、`server/tools.ts` 六个 `workflow_*` 工具、`agent.open.before` 注入、真实 Dispatcher 发送阶段提示、团队视图的「创建团队」按钮。

### 2026-11-13 · 团队视图改为本机全部 Agent

用户决定：团队视图展示本机 daemon 上的全部 Agent 并支持新建，角色只是项目配置里的绑定关系。已同步：

- PRD 升到 0.2：概念模型加「Agent」条目，4.1 改为 F-TEAM-1…9，5.1 改为「初始化项目与组建团队」，验收 1 与非功能「性能」改写，开放问题改为已决定。
- 插件：`client/agents.ts`（SDK `agents.list({ subscribe })` 实时列表、provider 快照取模型、`agents.create`、`archive`），`project.bind_role` RPC（一个 Agent 在一个项目里只能绑一个角色），`TeamView` 重写：筛选 / 搜索 / 新建 Agent 表单（可带入角色 SOUL、目录、模型并自动绑定）/ 检查器（身份、角色绑定与 SOUL、预算、归档）。
- 原型 `ui-prototype.html` 用户表示还要自行调整，未改。

M1 的「创建团队」按钮因此取消：组建团队就是在团队视图里新建或绑定 Agent。M1 剩余：`workflow_*` 工具注入、真实 Dispatcher、按绑定关系派发。
