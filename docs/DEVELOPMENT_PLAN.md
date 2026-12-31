# Team Workflow · 开发计划

版本 0.3 · 2026-11-27 · 配套 `PRD.md` 0.7、`ui-agent-management.md` 0.3

---


> 变更流程（2026-12-04 起）：新增或修改功能先登记 `CHANGE_REQUESTS.md`，再改本 PRD，再做 UI/UX 并经用户确认，最后改代码。详见仓库根目录 `CLAUDE.md`。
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

## 2. 里程碑（2026-11-27 修订）

状态：✅ 完成 · 🟡 部分完成 · 🔵 进行中 · ⬜ 未开始 · ⛔ 被阻塞。剩余开发约 23.5 人日，单人全职约 5 周；另有两次需要你在桌面端执行的验收。

| 里程碑 | 内容 | 估时 | 状态 |
| --- | --- | --- | --- |
| M0 | 脚手架、领域模型、状态机、存储、七个视图 | — | ✅ 11-13 |
| M0.5 | 界面验收与安全护栏 | 0.5d | 🟡 护栏完成，桌面走查待你执行 |
| M1 | Agent 闭环：项目负责人派发、汇报、门禁、bug 循环、8 个工具 | — | 🟡 代码完成，真实 Agent 实测待你执行 |
| **M1.5** | **团队管理（PRD 0.8 第 4.1b 节）**：只操作团队成员、成员列表、新建与编辑、检查器、重建会话 | 3.75d | ✅ A0、D1、A1–A5 完成（A6 不做）；待用户在桌面端走查 |
| M2 | 流转健壮性：兜底检测、超时、启动恢复、用量与预算、集成测试 | 4d | ✅ 2026-12-03 代码完成（B5 脚本待你执行） |
| M3 | 工作流编排画布（PRD 4.2）：Agent 库、拖拽、汇报线、校验、模板、部署 | 5d | ✅ 2026-12-03 |
| M3.5 | 技能管理（PRD 4.2a） | 3d | ✅ 2026-12-03（目录范围按默认值，见 PRD 9-6） |
| M4 | Paseo 原生集成：工作区面板、头部按钮、行徽标、时间线卡片、斜杠命令 | 4d | ✅ 2026-12-03 |
| M5 | 稳定性与发布：错误路径、事件分页、文档、试用、0.1.0 | 4d | ✅ 代码与文档完成，0.1.0；真实需求试用待你执行 |

### 顺序的理由

1. **M1.5 先做。** 已安装的版本能绑定和归档共用 daemon 上任何人的 Agent，A0 要尽快补上；而且 M1 实测需要先在团队视图里绑好角色。
2. **M1 实测紧随其后。** M1.5 完成后，你在 `examples/demo-app` 上跑一次真实需求，验证派发、汇报和门禁；提示词按实测结果调整。
3. **M2 在画布之前。** 流转不稳的情况下做画布，问题会被界面掩盖。
4. **M3.5 等决策。** 技能目录范围定了才能开始，不阻塞其它里程碑。

### 两个待定项按默认值推进

| 待定项 | 默认值 | 影响的任务 |
| --- | --- | --- |
| 团队视图默认卡片还是列表 | 卡片，记住用户的切换 | A3（改默认值只需一行） |
| 当前项目里非本插件建的 Agent 改模型是否要确认 | 需要勾选确认后才能保存 | A5 |

### M1.5 · 团队管理（3.75 天，2026-11-27 按"团队只含自建成员"重排）

| 任务 | 内容 | 估时 | 状态 |
| --- | --- | --- | --- |
| A0 | 范围强制：绑定、绑定检查、工具注入只认本项目团队成员（F-TM-10） | 0.5d | ✅ 2026-11-28 已上线并实测 |
| D1 | 按 PRD 0.8 重画设计说明与原型：成员列表、角色缺口、新建成员、检查器、会话失效与重建 | 0.5d | ✅ 2026-11-27 |
| A1 | `shared/agent-classify.ts`：模型名解析（原生 / 公司路由）、状态映射、会话失效判定 | 0.5d | ✅ 2026-11-28，21 个单测；界面接入待下次重载 |
| A2 | 团队视图重写：成员按汇报关系排列、角色缺口、统计条、筛选与搜索 | 1d | ✅ 2026-11-28 已上线（03:32 空闲时重载），待桌面端目视确认 |
| A3 | 新建 / 复制成员弹窗：模板带入、引擎与分组模型选择、SOUL、校验 | 0.75d | ✅ 2026-11-28 已上线（11:02 重载，当时无其它 Agent 在工作），待桌面端目视确认 |
| A4 | 检查器（身份、SOUL、用量、技能）、归档、重建会话 | 0.75d | ✅ 2026-11-30 |
| A5 | 窄屏、偏好记忆 | 0.25d | ✅ 2026-12-01 |
| ~~A6~~ | ~~从已有会话导入为成员~~ | — | 不做（用户 2026-11-27 确认） |

不再需要的旧任务：按 Paseo 项目分组 108 个会话、其它项目只读展示、来源标记。原 A1 里的"Paseo 项目匹配"仅保留给范围强制使用。

### M2 · 流转健壮性（4 天）

| 任务 | 内容 | 估时 |
| --- | --- | --- |
| B1 | `agent.turn.after` 兜底：回合结束但没汇报时补发一次提醒，仍无汇报则标"待确认" | 1d |
| B2 | 任务超时看门狗：超过设置的分钟数写告警事件 | 0.5d |
| B3 | 启动恢复：插件启动时核对进行中任务的 Agent 是否还在 | 0.5d |
| B4 | 用量累计与预算告警、超预算暂停 | 1d |
| B5 | `examples/demo-app` 集成测试脚本（便宜模型跑完整流程，含第 5 轮转人工） | 1d |
| B6 | 中止 / 暂停运行时一并停止正在执行该运行任务的成员回合（2026-12-03 实测准备时发现） | 0.5d |

### M3 · 工作流编排画布（5 天）

| 任务 | 内容 | 估时 |
| --- | --- | --- |
| C1 | 编排数据结构：节点（角色、Agent、阶段、坐标）、汇报线；校验（无环、单根、层级 ≤ 5、绑定在可操作范围内） | 1d |
| C2 | 画布：左侧 Agent 库、拖入节点、拖动、缩放、自动布局（React Native 手势，无 SVG 库） | 2d |
| C3 | 连线：从下游拖到上游建立汇报线；右侧节点属性 | 1d |
| C4 | 模板保存与选择、部署到项目配置、运行时节点状态覆盖 | 1d |

### M3.5 · 技能管理（3 天，等决策）

扫描自建技能目录、合并各 Agent `commands()` 结果、列表与详情、新建和编辑 `SKILL.md`、按角色分配。

### M4 · Paseo 原生集成（4 天）

角色工作区面板、工作区头部按钮、侧栏行徽标、三种时间线卡片、`/wf` 斜杠命令、Command Center 补全、预算条。

### M5 · 稳定性与发布（4 天）

错误路径（Agent 被删、工作区归档、provider 不可用、配置损坏）、事件文件分页、文档与 OVERVIEW、用真实需求试用、发布 0.1.0、初始化 git 仓库。

---

## 3. 任务清单与状态（截至 2026-11-27）

| 范围 | 已完成 | 进行中 / 待做 |
| --- | --- | --- |
| 领域与引擎 | 模型、模板、托管模式状态机、项目负责人任务账本、bug 合并与门槛、循环上限 | — |
| 服务端 | 存储、服务层、27 个 RPC、8 个 Agent 工具、会话注入钩子、外部归档自动解绑、绑定校验 | A0 范围强制；B1–B5 |
| 界面 | 项目初始化、团队（旧版）、流水线（只读分层）、需求与任务、Bug 看板、运行监控、设置 | A2–A6 新版团队；C1–C4 画布；M4 原生集成 |
| 测试 | 57 个单测 | A0、A1 单测；B5 集成测试 |
| 文档 | PRD 0.7、设计说明 0.3、可点击原型、开发计划 0.3 | — |
| 待你执行 | — | 桌面走查（M0.5）；真实 Agent 实测（M1，耗 token） |
| 待你决定 | 编排连线语义、Agent 管理分组、只读范围 | 技能目录范围（PRD 9-6）；卡片/列表默认值；改模型确认 |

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

### 2026-11-14 · M0.5 第 2–4 步完成

- 归档二次确认：确认框说明后果；Agent 正在运行时按钮变为"中断并归档"并标红警告；非本插件创建的 Agent 额外提示"可能属于你的其它任务"。检查器按 Agent 重新挂载，切换 Agent 时草稿与确认状态不串。
- 团队视图"仅本项目"开关：只显示带本项目标签或已绑定本项目角色的 Agent（本机实测有 67 个 Agent）。
- 新建需求前校验：新增 `shared/bindings.ts` 与 `project.check_bindings` RPC，服务端用 SDK 确认绑定的 Agent 存在且未归档；`run.create` 在服务端同样校验，服务层再做一次静态校验，绕过界面也无法启动未绑齐的运行。需求视图列出缺失角色并提供"去团队视图绑定"。
- 实测确认：`agents.ref(不存在的 id).refresh()` 返回 `null`；列表条目结构为 `{ agent, project }`。
- 测试 40 个通过（新增绑定校验 8 个、服务层 1 个）。

### M0.5 第 1 步：桌面端走查清单（待用户执行）

在 Paseo 侧栏点「Team Workflow」，依次检查，任何报错记下界面位置和文字：

1. 项目：输入 `/Users/guest2/workspace/yekong/team-workflow/examples/demo-app`，扫描，四个模块映射正确，创建项目配置。
2. 团队：列出本机 Agent；「仅本项目」开启后为空并有提示；筛选与搜索可用。
3. 团队：顶部提示 6 个角色未绑定；点「为『需求』新建 Agent」，表单带入 SOUL、目录与模型，创建成功并出现在列表，卡片显示角色名。
4. 团队：选一个 Agent，在"角色"页绑定和解绑；点"归档 Agent"出现确认框，点"取消"不归档（不要对真实任务的 Agent 点确认）。
5. 需求：未绑齐时"新建需求"不可点，并列出缺失角色；"去团队视图绑定"能跳转。
6. 流水线：8 个阶段分层显示；停用"Android 开发"后需求视图的缺失列表里不再有 Android。
7. 设置：修改一个值后切走再回来，值仍在。
8. 窄窗口：把窗口拉窄，导航变为顶部横排，各视图不溢出。

### 2026-11-14 · 范围扩展为三块能力（PRD 0.3）

用户补充：1) 技能管理（自建 + Paseo 自带）；2) Agent 管理（自建 + Paseo 自带 / 各 provider 下的 Agent）；3) 工作流编排按原型的画布做（Agent 库、拖拽、连线、模板、校验、部署）。真实项目 Jinyun-app 有 7 个工程（后端接口、阿里云 FC 实时、admin 后台前端、需求+原型+UI/UX、HarmonyOS、iOS、Android），模型来自公司 provider。

对计划的影响：

- 角色与平台改为自由配置（`Platform` 不再是枚举），模板只是默认值。影响 `shared/model.ts`、`pipeline-template.ts`、引擎按平台路由 bug 的逻辑（改为按角色的 platform 字符串匹配，逻辑不变）。
- M3 的"流水线只读 DAG"升级为可编辑画布：Agent 库、拖拽、连线、环检测、深度校验、模板保存、部署。RN 画布用 `PanResponder` / `Pressable` 做拖拽，边用绝对定位的 `View` 画折线（无 SVG 库）。估时从 2 天增至 5 天。
- 新增 M3.5 技能管理：扫描 `~/.claude/skills` 与项目 `.claude/skills`，合并各 Agent `commands()` 结果；列表、详情、新建 / 编辑 `SKILL.md`。约 3 天。
- Agent 管理已在团队视图覆盖大部分（列表、新建、绑定、归档）；补"编辑模型 / 模式 / 标题"（`update_agent`）和"按 provider 分组"。约 1 天。
- 总剩余约 30 人日。

待用户确认 PRD 第 9 节第 5–7 条后再细化 M3 画布的数据结构。

### 2026-11-14 · 编排模型改为"汇报给"（PRD 0.4）

用户确认：画布连线是"汇报给"。下游做完向上游汇报，上游（项目 Agent）看汇报决定下一步并向下派任务。影响：

- **引擎分层**：现有 `engine.ts` 的阶段依赖图保留为"托管编排"模式（单层团队）和项目 Agent 的剧本建议来源；新增任务账本（task ledger）：每个 `workflow_assign` 生成一条 task（from、to、title、instructions、inputs、stageId?、status、report?）。人工门禁、bug 合并与门槛、循环计数、预算、超时都挂在账本上，与谁决策无关。
- **工具集变化**：`workflow_complete_stage` → `workflow_report`；新增 `workflow_assign`、`workflow_list_tasks`（只给有下游的节点）；`workflow_ask` 改为只向上游提问。
- **派发器**：不再按依赖自动派发；两条路径：(a) 运行开始把需求发给根节点；(b) 收到汇报后，等门禁通过，把"汇报 + 已汇报/未汇报列表 + 剧本建议"发给上游；(c) 收到 assign 后把任务提示发给下游。
- **模板数据结构**：节点 `{ id, roleKey, agentId, reportsTo: nodeId | null, stages: string[], x, y }`；校验：无环、恰好一个根或全部为根、层级 ≤ 5。
- **M1 调整**：单阶段走通改为"项目 Agent 派需求任务 → 需求 Agent 汇报 → 人工确认 → 项目 Agent 收到汇报并派三个并行任务"。M1 估时 5 → 6 天。
- **M2 调整**：bug 循环不再由引擎动态生成 fix/regress 阶段，而是把分组结果交给项目 Agent 派发；引擎只做合并、门槛、计数。已有的 `reportBugs` 逻辑拆成"合并 + 判定"与"生成建议"两部分，单测相应改写。

待用户确认 PRD 第 9 节第 6、7 条（技能目录范围、是否允许编辑 Paseo 自带 Agent 的模型）。

### 2026-11-23 · M1 代码完成（待桌面端实测）

按 PRD 0.4 的"汇报给"模型实现：

- `shared/model.ts`：`RoleDef.reportsTo`、`Platform` 改自由字符串、`Task` 账本、`Run.mode`（lead / managed）、树工具函数（`rootRoles`、`downstreamRoles`、`leadRole`、`roleDepth`）。
- `shared/pipeline-template.ts`：新增 `lead`「项目负责人」角色（含 SOUL 剧本），默认所有角色 `reportsTo: lead`；`buildProjectConfig({ lead: false })` 生成托管模式的扁平团队。
- `server/ledger.ts`：lead 模式纯状态机——派发校验（只能派给直接下游、对方无未汇报任务、角色已绑定）、汇报（done / partial）、人工门禁、打回重派、根节点向用户汇报（有未汇报任务或阻塞 bug 时拒绝）、bug 合并与门槛、循环计数与上限、提问路由、阻塞。15 个单测。
- `server/prompts.ts`：所有发给 Agent 的提示词，只给路径不贴全文。
- `server/dispatcher.ts`：`PaseoDispatcher` 用 SDK `send(text, { activeTurnBehavior: "steer" })`；`loggingDispatcher` 供测试。
- `server/tools.ts`：8 个 `workflow_*` 工具，按 agentId 反查角色；有下游的角色多拿 `workflow_assign`、`workflow_list_tasks`。
- `index.server.ts`：`agent.open.before` 只给绑定了角色的 Agent 注入工具；`agent.archive.after` 自动解绑。
- RPC 新增 `task.approve`、`task.reject`、`run.message`；`project.init` 支持 `lead` 开关。
- 界面：运行详情在 lead 模式显示任务列表（确认 / 打回）、给负责人发消息框；阶段区变为只读同步；初始化向导可选编排方式。
- 测试 57 个通过；插件 reload 后 `running`，27 个方法注册。

注意：从本次起插件带 `agent.open.before` 钩子，每次 reload 会让已打开的 Agent 会话在下次空闲发消息前重开一次。

### M1 实测清单（待用户在桌面端执行，会消耗 token；2026-12-03 按当前界面更新）

用户 2026-12-03 选定：跑到第 5 步为止；新成员用 DeepSeek v4.1 Flash（公司路由）；用户在桌面端自己操作；已有的「Android 开发」成员（Claude Opus 5.5，没跑过回合）保留不动。

示例项目 `examples/demo-app`（`prj_mwyxyfga1c5f4b`）已初始化，带「项目负责人」角色，新需求自动走"项目负责人派发"，不用再初始化。

1. 团队视图：页面顶部的角色缺口提示里，依次点「新建『项目负责人』成员」「需求」「UI/UX」「测试」「后台开发」「iOS 开发」。弹窗里引擎选 claude，模型在「公司·路由」下选「DeepSeek v4.1 Flash · deepseek」（不行再换 `· goldai`），其余用模板默认值。6 个都建好后缺口提示消失，每张卡片显示角色名。
2. 需求视图：新建需求「手机号验证码登录」。预期：事件流出现「需求已交给项目负责人」；项目负责人的会话收到 `[Team Workflow] 新需求` 提示，调用 `workflow_get_context` 和 `workflow_assign` 把需求澄清派给需求角色；任务列表出现 T-001。
3. 需求角色的会话收到任务提示，写 PRD，调用 `workflow_report`。预期：T-001 变「待确认」，运行详情出现确认 / 打回。
4. 点「确认」。预期：项目负责人收到汇报提示，派出设计、用例、接口约定三个任务（T-002 到 T-004）。
5. 到这里停下：需求视图里点这次运行的「中止」。注意中止只改运行状态，已经收到任务的 UI/UX、测试、后台开发会话会把当前回合做完；要立刻省 token，就在这几个会话里点停止。（运行中止时一并停止成员回合，列入 M2。）

记录方式：任一环节 Agent 没按约定调用工具、调用顺序不对、或者提示看不懂，就在它的会话里直接提醒，并记下发生了什么，我据此改提示词。成员检查器的「用量」页可看每个成员最近一轮的 token 数。

如果第 2 步项目负责人说没有 `workflow_assign` 工具，把 `paseo plugin logs team-workflow` 里 `inject ... tools` 那一行发我。

### 2026-11-23 · Agent 管理：PRD 与 UI/UX 规划（未改代码）

起因：本机实测 87 个 Agent（claude 70 / codex 17；原生模型 56 / 公司路由 28 / 其它 3；Paseo 直接创建 74 / Team Work 插件 13 / 本插件 0；已关闭 74）。现有团队视图平铺显示，且把 closed 误称为"离线"。

产出：

- PRD 0.5：4.1 拆为"4.1 项目初始化"和"4.1b Agent 管理"。新增五个分类维度的判定规则（创建来源、项目角色、引擎、模型、状态）与 F-AGT-1…16。F-AGT-16 按 SDK 0.15.3 只支持 host 级设置改写。旧版备份 `/tmp/PRD.backup-0.4.md`。
- `docs/ui-agent-management.md`：设计目标、信息架构、宽屏 / 窄屏布局、组件规范、状态设计、四个关键流程、文案、无障碍规范、落地映射、三个待确认问题。
- `docs/ui-agents-prototype.html`：可点击原型，30 个示例 Agent 按实测分布构造；四组分组、已关闭折叠、筛选面板与可移除条件、搜索、卡片 / 列表、检查器四页签、新建（模板带入）、改模型确认、归档确认、角色绑定。已用无头 Chrome 在 1440px 与 390px 下截图核对，修掉了 hidden 被覆盖、窄屏溢出、空表头、头像小写、模型标签重复五个问题。

实现计划（待用户确认设计后开始，约 3 天）：

| # | 任务 | 估时 |
| --- | --- | --- |
| A0 | **可操作范围（F-AGT-17）服务端强制**：`project.bind_role` 用 SDK 读 Agent 的项目归属与标签，越界拒绝；`project.check_bindings` 对已有越界绑定报新原因"超出可操作范围"，阻止启动运行；单测覆盖 | 0.5d |
| A1 | `shared/agent-classify.ts`：Paseo 项目匹配（`projectKey` → `projects.list()` 的 `projectRootPath`）、来源判定、模型解析、状态映射 + 单测 | 0.5d |
| A2 | `client/agents.ts` 补字段（status 原值、labels、archivedAt、parentAgentId），修正"离线"文案 | 0.25d |
| A3 | `TeamView` 重写为 `SectionList`：按 Paseo 项目分组（本项目角色 / 当前项目其它会话 / 其它项目默认折叠）、切换分组方式、已关闭折叠、统计条 | 1d |
| A4 | 筛选 `Modal`、已选条件标签、搜索防抖、空结果 | 0.5d |
| A5 | 检查器四页签、新建表单模板与分组模型选择、复制为新 Agent、改模型确认 | 0.75d |
| A6 | 窄屏走查、偏好记忆（host 级设置） | 0.25d |

### 2026-11-26 · Agent 管理默认分组改为按 Paseo 项目

用户确认放弃"本项目 / 本插件其它项目 / Paseo 直接创建 / 其它插件"四组。原因：按本机数据，74 / 87 个都落在"Paseo 直接创建"一组，等于没分；用户在 Paseo 里按项目找会话。

- 本机复查：108 个 Agent，全部带 Paseo 项目归属（`projectKey`、`projectName`、`workspaceName`、`checkout`），分布在 25 个项目，Jinyun-app 41 个。
- 新分组：① 本项目角色（置顶，全部显示）② 当前 Paseo 项目的其它会话（绑定候选）③ 其它项目各一组，按最近活动排序，默认折叠，组头"N 个 · M 个活跃"；有搜索或筛选时含匹配的组自动展开。创建来源降为卡片标记（Paseo 直接创建不显示）和筛选条件。
- 更新：PRD 0.6（4.1b 数据源、分类维度加"Paseo 项目"、F-AGT-1/2/6、验收 1、第 9 节新增第 8 条"共用 daemon 上别人的 Agent 是否只读"）；设计说明 0.2；原型（34 个示例、跨项目绑定与归档提示、搜索时空角色组隐藏）。截图核对 1440px 默认 / 搜索 / 跨项目绑定与 390px。
- 备份：`/tmp/PRD.backup-0.5.md`、`/tmp/ui-agents-prototype.backup.html`。

### 2026-11-26 · 可操作范围定为"当前项目 + 本插件创建"（PRD 0.7）

用户确认：只有当前 Paseo 项目里的和本插件建的 Agent 可以绑定、改模型、归档；其它项目的 Agent 只读，绑定也禁止。

- PRD 0.7：新增 F-AGT-17（规则、界面表现、服务端强制点），F-AGT-9/10/11 加范围限制；第 9 节第 8 条标为已确认。复制只读 Agent 时只继承引擎和模型，目录改为当前项目根目录，不复制系统提示（我的判断，已写入 F-AGT-9）。
- 设计说明 0.3：新增"只读提示"组件规范、流程 6.4"查看别人的会话"、只读文案。
- 原型：`editable()` 规则；检查器只读提示、角色按钮置灰、隐藏模型切换、归档置灰；其它项目组头标"只读"；非项目分组下卡片带锁形标记；事件处理里再校验一次。已截图核对。
- 实现任务新增 A0（服务端强制），总估时约 3.5 天。

**当前已安装的插件版本还没有这条限制**：团队视图仍允许绑定和归档任意 Agent（归档有确认框）。A0 落地前，在团队视图里不要对其它项目的 Agent 做绑定或归档。另外，插件带有 `agent.open.before` 钩子，每次 `paseo plugin reload` 都会让这台共用 daemon 上所有已打开的会话在下次空闲时重开一次，重载要挑没人在用的时候。

### 2026-11-27 · 开发计划 0.3；A0 代码完成（未重载）

- 计划：第 2、3 节重写为当前有效版本（M1.5 Agent 管理排在最前，新增 M3 画布、M3.5 技能、M4 原生集成、M5 发布；剩余约 23.5 人日）；两个待定项按默认值推进（默认卡片视图；当前项目里非本插件建的 Agent 改模型需勾选确认）。旧版备份 `/tmp/DEVELOPMENT_PLAN.backup-20261127.md`。
- A0 实现：
  - `shared/agent-scope.ts`：范围判定纯函数（本插件标签 → self；所在 Paseo 项目根等于工作流根 → current；工作目录在根内 → current；其余 readonly）。服务端与界面共用。
  - `server/paseo-lookup.ts`：`resolveAgentScope`、`scopeFromRefetch`、`projectRoots`；`paseoAgentLookup` 新增 `out_of_scope`。
  - `project.bind_role` 对只读 Agent 拒绝；`project.check_bindings` 与 `run.create` 报"超出可操作范围"并阻止启动；`agent.open.before` 不再给只读 Agent 注入工具。
  - 团队视图（旧版）：卡片标"只读 · 项目名"，检查器显示原因，绑定与归档按钮禁用，归档调用前再校验；"仅本项目"改为按范围过滤。
- 顺带修复 M1 的一个缺陷：真实派发器原先只在绑定 Agent 的会话打开时安装，插件重载后直接从界面启动的运行会落到只写日志的派发器，项目负责人收不到需求。现在任何 RPC 都会安装真实派发器（`attachDispatcher`，不覆盖测试注入的派发器）。
- 实测发现：Agent 目录项里的 `project.projectKey` 等于 `projects.list()` 的 `projectId`（`prj_…`），不是列表里同名的 `projectKey`（`host:…:路径`）。已按此修正并补单测；PRD 与设计说明的描述同步更正。本机复核：114 个 Agent 中，对 Jinyun-app 而言 46 个属于当前项目（42 个按项目根、4 个按工作目录），68 个只读，0 个本插件创建。
- 测试 70 个通过；typecheck、DOM 审计通过。
- **未重载插件**：这台 daemon 多人共用，重载会让所有已打开的会话（包括别人的）在下次空闲时重开一次。由用户选时间执行 `paseo plugin reload team-workflow`，之后 A0 才生效。

### 2026-11-27 · A0 重载并实测通过

- 重载前检查：除本会话外有 2 个 Agent 处于运行中，均停在权限请求上（1–2 天无活动）。用户确认后重载；按文档重载不打断进行中的回合。重载后插件 running，27 个方法注册。
- 用脚本经 `DaemonClient.invokePluginRpc` 对真实 daemon 测试，13/13 通过：
  1. 在 `examples/demo-app` 初始化工作流项目（项目负责人模式），项目 ID `prj_mwyxyfga1c5f4b`。
  2. 绑定只读 Agent（目标用本会话自身，避免碰别人的会话）被拒，提示含项目名。
  3. 在 demo-app/ios 新建临时测试 Agent（未发提示，无 token 消耗），绑定成功；绑定检查不再报该角色。
  4. 重开测试 Agent，插件日志出现 `inject 6 tools → agent … (demo-app / ios)`。
  5. 手工写入一条越界的旧绑定后，绑定检查报 `out_of_scope`，`run.create` 拒绝启动，未产生运行；解绑始终允许。
  6. 归档测试 Agent 后，`agent.archive.after` 自动解除了它的角色绑定。
- 未在真实环境测的一条：钩子对"已绑定的只读 Agent"跳过注入。要触发它必须重开一个不属于 demo-app 的会话，会打断或影响别人；该路径由单测覆盖。
- 测试留下的状态：`examples/demo-app/.team-workflow/`（project.json，所有角色未绑定），供 M1 实测继续使用。

### 2026-11-27 · 团队只含用户自定义创建的成员（PRD 0.8）

用户确认：临时会话产生的 Agent 不算进团队，团队是用户自定义创建的。

- 代码：新增 `isTeamMember`（会话标签 `team-workflow/project` 等于本项目 ID）。绑定、绑定检查、运行启动、工具注入都改为只认成员；当前项目目录里的临时会话也不再能绑定。团队视图（旧版）只列本项目成员，去掉"仅本项目"开关。72 个单测通过，typecheck 与审计通过。**未重载**，需用户确认时机后执行。
- PRD 0.8：概念表区分"团队成员"和"临时会话"；4.1b 重写为团队管理（F-TM-1…12），F-TM-10 取代 F-AGT-17；初始化流程与验收 1 同步；第 9 节新增第 9 条，第 4、7、8 条标为已取代。备份 `/tmp/PRD.backup-0.7.md`。
- 设计说明与原型：顶部标注部分作废，等第 9 条确定后重画（D1）。
- 计划：M1.5 改为团队管理，任务重排为 A0、D1、A1–A6，约 3.75 天。

### 2026-11-27 · 不支持导入已有会话；D1 完成

- 用户确认：已有会话不能导入为成员，每个角色新建成员（PRD 0.8 F-TM-12 标为不提供，第 9 节第 9 条关闭；A6 取消）。
- 设计说明重写为 0.4（团队管理）：成员列表按汇报关系分区、角色缺口提示、会话失效与重建、新建 / 编辑 / 复制 / 归档成员、文案与无障碍。旧版备份 `/tmp/ui-agent-management.backup-0.3.md`。
- 原型重写：只显示 Jinyun-app 的 9 个成员（UI/UX 缺口、后台前端会话失效），统计条、筛选、卡片 / 列表、检查器四页签（身份含模型切换、SOUL 保存后提示重建）、新建成员（模板、担任角色、引擎、分组模型、目录、SOUL）、重建会话与归档确认、空状态。旧版备份 `/tmp/ui-agents-prototype.backup-0.3.html`。
- 截图核对（1440px 与 390px）修掉两个问题：检查器头像首字母小写；选中卡片继承了下拉框样式类 `.sel`（`height: 32px`），导致卡片塌缩，已把选中类改名为 `is-sel`。
- 注意：截图时 8765 端口被另一个会话的静态服务占用（不是本项目的进程，未动它）；本次改用 8797，结束时按 PID 停掉自己的服务。

### 2026-11-28 · 成员规则上线；A1 完成

- 重载前检查：除本会话外只有 1 个 Agent 处于运行中，停在权限请求上约 14 小时、无活动。按用户"开始执行待办"重载，插件 running。
- 成员规则实测 5/5 通过（示例项目 `prj_mwyxyfga1c5f4b`）：项目目录里的临时会话绑定被拒（提示"只能绑定本项目的团队成员"）；带本项目标签的成员绑定成功；成员会话重开后日志出现 `inject 6 tools`；绑定检查不再报该角色；归档后自动解绑。两个测试 Agent 均未发提示、已归档。
- A1：`shared/agent-classify.ts`——`parseModel`（原生 / 公司 / 公司·团队池 / 公司·路由，覆盖本机 15 种模型名写法，含 `[1m]` 长上下文后缀与 DeepSeek 构建号）、`groupModelsByChannel`、`memberStatus`（无快照或已归档 → 会话失效；closed → 已关闭）、`countByStatus`、`relativeToProject`。21 个单测。
- 现有团队视图接入：模型显示为"公司 · GPT-6.1 Sol · codex"这类标签，"离线"统一改为"已关闭"。为减少对共用 daemon 的重载次数，这部分界面改动随 A2 一起重载上线。
- 测试合计 93 个通过；typecheck、DOM 审计通过。

### 2026-11-28 · A2 团队视图重写完成（等空闲时上线）

- 新增 `shared/team-members.ts`（纯函数，9 个单测）：`buildTeam` 从角色绑定与会话列表算出成员——绑定的会话不存在、已归档或不是本项目成员时记为"会话失效"并回退显示角色的引擎；带本项目标签但未绑定角色的会话单列"未担任角色"；临时会话与其它项目成员一律不出现。按汇报关系分区（根节点一区，每个有下游的角色一区；扁平团队一区）；角色缺口只算启用阶段需要的角色。`filterTeam` / `memberMatches` 支持状态、引擎、模型族、角色四类筛选与搜索，筛选面板的计数忽略当前维度。
- `client/views/TeamView.tsx` 重写：统计条（点数字筛选）、搜索、筛选弹层（Paseo `Modal`）、已选条件标签、卡片 / 列表、角色缺口提示、成员卡片（会话失效时显示"重建会话"）、重建会话确认弹层、精简检查器（身份、SOUL、归档）。新建成员表单沿用旧逻辑改为"成员"文案（A3 重做）。旧版备份 `/tmp/TeamView.backup-a2.tsx`。
- 测试 102 个通过；typecheck、DOM 审计通过；客户端入口用 esbuild 打包检查通过，无 Node 模块混入。
- 上线：重载前检查到 3 个其它 Agent 正在工作（1 分钟内有活动），未重载。后台等待任务每 2 分钟检查一次，最多 90 分钟，其它 Agent 连续空闲（10 分钟内无运行活动）时才重载。
- 03:08–03:30 每 2 分钟检查一次，其它 Agent 一直有 2–4 个在工作；03:32 首次为 0，随即重载，插件 running、日志正常。A1 的界面接入随本次一起上线。

### 2026-11-28 · A3 新建 / 复制成员弹窗

- 只读查看 provider 快照：内置引擎 claude（26 个可选模型）、codex（15 个），默认都是 `co:route:team-pool:codex-auto-review`；`team-work-dsh` 是 Team Work 插件贡献的 provider，模型 id 是 JSON 数组字符串。决定只提供内置引擎。
- 模型解析补充快照里的新写法：`codex-auto-review`、`gpt-6` / `gpt-6-astra` / `gpt-6.2-astra`、`goldai` 路由、`deepseek-v4-1-flash-261017`（版本号用连字符）、`claude-opus-4-8[1m]`、`claude-sonnet-5[1m]`、`gpt-5.6-terra`。
- 新增 `shared/member-form.ts`（9 个单测）：`engineOptions`（只取 builtin、claude 在前、按渠道分组）、`draftFromRole`（模板模型不在快照时回退引擎默认，例如模板默认 `claude/opus` 并不在列表里）、`draftFromMember`（复制不带角色，目录不在项目内时改为项目根）、`blankDraft`、`validateDraft`（名称、引擎、模型、目录须在项目内、角色存在）。
- 团队视图：内联表单换成 `Modal` 弹窗（模板、名称、担任角色、引擎、分组模型含默认标记、目录快捷选择、SOUL、问题提示）；检查器新增"复制成员"。
- 修复潜在缺陷：重建会话原先直接用角色里存的模型，模板默认 `claude/opus` 不在快照中，可能导致重建失败；改为与表单相同的回退。
- 发现并写入 PRD F-TM-4：插件 SDK 0.15.3 的 Agent 句柄没有改名、改模型方法，改模型改为"更新成员设定 + 重建会话"。
- 测试 119 个通过；typecheck、DOM 审计、客户端打包检查通过。

### 2026-11-30 · A4 成员检查器

- 检查器四个页签：
  - 身份：角色、汇报给、引擎、模型、目录、会话、最近活动；担任角色的成员可改引擎和模型（按渠道分组），保存到角色设定。会话仍在用旧模型时提示"重建会话后生效"，并给出"现在重建"。
  - SOUL：编辑并保存到角色设定，保存后出现"现在重建"。
  - 用量：读取会话最近一轮的 token 与成本；按运行累计放到 M2。
  - 技能：列出本插件注入的工具（普通成员 6 个，有下游的成员另加 `workflow_assign`、`workflow_list_tasks`）；点"读取"才向会话查询实际加载的技能和斜杠命令（已关闭的会话会被唤醒一次，不发消息、不耗 token）。
- 底部操作：打开会话（宿主的 `navigation.openAgent`；宿主不支持时复制会话 ID）、复制成员、归档（运行中会提示中断）。
- 重建会话从"只修复失效会话"扩展到正常成员：按角色当前设定新建会话并绑定，再归档旧会话。顺序保证归档钩子看到旧会话已不在角色上，不会误解绑新会话；正在运行时提示会中断。
- 新增 `shared/tool-names.ts`，`server/tools.test.ts` 校验它与实际注入的工具名一致；`shared/member-form.ts` 新增 `modelChangePending`。
- 测试 122 个通过；typecheck、DOM 审计、客户端打包检查通过。
- 上线：重载前检查到其它 Agent 在工作（1–3 个），后台等待任务每 2 分钟检查一次；07:59 UTC（本地 11-30 23:59）首次为 0，随即重载，插件 running、日志 server ready。

### 2026-12-01 · A5 窄屏与偏好记忆

- 偏好记忆：卡片 / 列表切换保存在插件的 host 级设置里（独立的 `ui` 文档，`shared/settings.ts` 的 `uiSettings`），不和设置页的表单抢修订号。切换立即生效，后台保存；保存失败时本次访问仍按所选显示。SDK 0.15.3 只有 host 级设置、屏幕没有自己的保存状态，所以同一台主机上的使用者共用这个偏好。
- 窄屏（宿主 `layout.compact`）：
  - 点成员后检查器占满整个视图，左上角"返回团队"，不再接在列表下面。
  - 工具栏：搜索框缩短，筛选（无条件时）、卡片、列表、新建只显示图标，隐藏刷新（列表每 3 秒自动刷新）。`Button` 新增 `iconOnly`，文字仍作无障碍标签。
  - 列表行去掉最近活动列，信息在检查器里看。
  - 卡片单列、主导航变为顶部图标条，原本已实现。
- 宽屏检查器宽度按设计稿改为 392px。
- 新增 `shared/settings.test.ts`（偏好默认值与校验）。测试 124 个通过；typecheck、DOM 审计、客户端与服务端打包检查通过。
- 上线：重载前其它 Agent 都空闲，04:27 直接重载，插件 running、日志 server ready。
- M1.5 团队管理的开发任务全部完成，剩下用户在桌面端走查。

### 2026-12-03 · M1 实测准备

- 用户选定实测范围与模型（见"M1 实测清单"），由用户在桌面端执行。
- 准备时发现新建成员弹窗里同一模型的两条公司路由（`co:route:deepseek:deepseek-v4.1-flash-1017` 与 `co:route:goldai:deepseek-v4-1-flash-261017`）显示成两个一样的「DeepSeek v4.1 Flash」按钮，无法区分。`parseModel` 增加 `route`，`groupModelsByChannel` 在同一渠道内名称重复时加上路由名（「DeepSeek v4.1 Flash · deepseek」/「· goldai」）。成员卡片和检查器上的标签不变。测试 125 个通过。
- 示例项目现状：只有「Android 开发」一个成员（Claude Opus 5.5，2026-11-28 建，未跑过回合）；其余 6 个角色没有成员。
- 上线：重载前其它 Agent 有 1–2 个在工作，后台等待任务每 2 分钟检查一次，04:52 首次为 0，随即重载，插件 running、日志 server ready。可以开始实测。

### 2026-12-03 · M2 流转健壮性

用户要求"后续开发任务全流程开发完"，按 M2 → M3 → M3.5 → M4 → M5 顺序推进。

- B1 回合兜底（`server/watch.ts` `turnEnded`，钩子 `agent.turn.before/after`）：成员回合结束时仍欠汇报（任务、托管阶段）或欠回答，提醒一次；第二次仍没有，任务 / 阶段转"待确认"（附说明），问题提示用户代答。项目负责人没有进行中的任务、也没派下一步或汇报时提醒一次，第二次转"需人工介入"。回合中途才到的任务、本回合有进展或提问的、等下游汇报或等回答的，都不提醒；插件重载后不知道回合开始时间的回合也不提醒，交给超时看门狗。
- 提问闭环（M1 遗漏）：原来上游"直接回答"并没有转给提问者。现在问题有编号（Q-001），上游用新工具 `workflow_answer` 回答，插件转给提问者；问用户的问题和上游两次没答的问题在需求视图里可以直接回答。给负责人发消息时，如果它在等用户回答，消息就作为回答。
- B2 超时看门狗：每分钟检查一次，任务或托管阶段超过设置的分钟数（阶段可单独设 `timeoutMin`）没有汇报或进展，写一条告警；有新进展后重新计时。
- B3 启动检查：插件启动后第一次拿到 Paseo 连接时，检查每个进行中运行的在办角色是否还有有效的团队成员会话，有问题写告警并说明"重建会话后点重新发送"。新增 `task.redispatch` 与界面上的「重新发送」。
- B4 用量与预算：每个成员回合结束时把最近一轮用量（输入 + 输出 token、成本）累加到运行和角色；超过设置里的运行预算或角色自己的预算各告警一次，开启"超预算时暂停"时暂停运行并停止成员回合。监控视图显示用量条和各角色用量，成员检查器的「用量」页显示本次运行累计。修正 A4 的用量页：Paseo 的 `AgentUsage` 没有 `totalTokens`，原来总数一直显示"—"。
- B5 集成脚本 `plugin/scripts/demo-run.mjs`：缺成员就用便宜模型新建，启动需求，代用户确认门禁、回答问题，打印事件流，结束时汇总用量；`--max-loops 1` 可验证到达循环上限转人工；`--dry-run` 只检查不发送（已执行通过）。完整运行会消耗 token，留给用户执行。
- B6 暂停 / 中止会停止在办成员的当前回合（SDK 没有给插件的取消接口，用会话 `reload()` 中断），继续时给在办成员发"继续"提示。
- 托管模式补齐：`workflow_report` / `workflow_report_bugs` 原来只认 lead 模式，托管模式只能手动推进；现在托管模式下汇报会关闭该角色的运行中阶段，测试阶段提交 bug 后按门禁走。
- Paseo 连接改为"每次 RPC、钩子、工具调用都更新为最新的那个"，定时器和延后发送不再依赖第一次调用留下的连接。
- 测试 145 个通过（新增 `server/watch.test.ts` 15 个、服务层 5 个）；typecheck、DOM 审计、客户端与服务端打包检查通过。

### 2026-12-03 · M3 工作流编排画布

- `shared/orchestration.ts`（C1）：草稿 = 项目的角色（节点）+ `reportsTo`（汇报线）+ 阶段的 `role`（负责节点）+ 新增的 `project.layout`（节点坐标）。编辑操作：加节点（key 自动生成）、删节点（下游改挂到它的上游，它负责的阶段停用）、设上游（拒绝成环和超过 5 层）、分配 / 新增 / 删除阶段、移动。校验：环、多根（负责人模式必须恰好一个根，或全部直接汇报给用户的托管模式）、深度、上游或模块不存在、启用的阶段没有负责节点、依赖不存在；没有成员、没有负责阶段、重名只提醒。树形自动布局、连线几何、部署差异。
- `shared/templates.ts`（C4）：内置「研发团队」「内容团队」（导演 + 调研、数据、主笔、工具、审校，审校提的问题按环节派回修改），按项目已有模块映射；另存的模板放 `.team-workflow/templates/<id>.json`，不带成员绑定。
- 服务端：`orch.templates / save_template / delete_template / validate / deploy / save_layout`。部署前在服务端再校验一次（带成员存活检查）；有进行中的运行时拒绝；每个角色保留部署时刻绑定的成员（画布不改绑定，避免旧草稿覆盖团队视图里的改动）。
- 界面 `client/views/OrchestrateView.tsx`（C2、C3）：左侧 Agent 库（空白节点、角色模板、未担任角色的成员——后者部署后自动绑定）、画布（PanResponder 拖动节点和平移、缩放、细条旋转画线、圆点标上游、节点上显示成员状态和当前任务）、右侧节点属性（名称、汇报给、负责阶段与门禁、模块、平台、模型、预算、SOUL、成员、删除）、未选节点时的团队设置（循环上限、bug 门禁级别、阶段列表）、状态条、校验结果、部署确认（新增 / 删除 / 改汇报 / 阶段变化 / 解绑）、"只改了布局"时直接保存布局。
- 顺带修复：默认角色模板的 SOUL 还写着 M1 已改名的 `workflow_complete_stage`，成员照做会调用不存在的工具。模板已改；读取项目时自动迁移旧 SOUL（已建成员的系统提示要重建会话后才更新）。
- 测试 162 个通过（新增编排与模板 16 个、迁移 1 个）。05:35 无人工作时重载上线。

### 2026-12-03 · M3.5 技能库

- 目录范围（PRD 9-6）按默认值：`~/.claude/skills`（19 个）、`~/.codex/skills`（31 个）、`~/.agents/skills`（42 个）只读；项目和各模块的 `.claude/skills` 可写。所有写操作限制在项目目录内。
- `shared/skills.ts`：SKILL.md 前言解析（标量、引号、行内与块列表、一层嵌套如 `metadata.version`）、来源标签、会话技能合并、统计、新建模板、角色技能提示行。`server/skills.ts`：扫描、读写、新建、删除、停用（移到同级 `skills-disabled/`）、复制到角色模块目录、依赖可执行文件的 PATH 检查。
- `RoleDef.skills`：角色的建议技能，新成员创建时写进系统提示。
- RPC `skills.list / sessions / read / write / create / delete / set_enabled / install`；`skills.sessions` 只问本项目存活的团队成员会话，20 秒超时。
- 界面 `client/views/SkillsView.tsx`：统计卡、来源筛选、搜索、列表、详情（SKILL.md 查看或编辑、允许的工具、依赖缺失、已加载的会话、分配给角色、复制到角色目录、在成员会话里试跑——会发真实消息，需确认）、新建技能。
- 测试 168 个通过。05:39 重载上线。

### 2026-12-03 · M4 Paseo 原生集成

- 成员所在工作区的「工作流」面板（`addWorkspacePanel`）和成员会话的「工作流」面板（`addAgentPanel`）：角色、上游、运行状态与用量、当前任务（待确认可直接确认）、等下游汇报、待回答的问题（可代答）、本端待修 bug。
- 头部按钮：每 60 秒查一次哪些工作区里有团队成员，为每个这样的工作区加一个按钮，文字是当前状态（如「iOS 开发 · T-004」「项目负责人 · 等 2 个汇报」），点开面板。Paseo 0.15 没有工作区行徽标接口，用按钮文字代替。
- 时间线卡片：派任务时在执行者会话里追加任务卡，汇报送达时在上游会话里追加汇报卡（有未关闭 bug 时再加 bug 清单卡）。卡片只是界面，不进入成员的上下文；追加失败只记日志，不影响派发。
- `/wf` 斜杠命令（会话与工作区两种上下文）：`status`、`start <需求>`（换行写描述）、`approve [T-xxx]`、`pause`、`resume`、`open`，中文别名也可以；结果以提示卡写进当前会话时间线。
- Command Center：打开、新建需求、暂停 / 继续当前运行（只有一个候选时直接执行，否则打开监控视图）、会话上下文里"这个成员的任务"。
- RPC `ctx.agent / ctx.workspace / ctx.member_workspaces / run.active_all`；只查已绑定的团队成员会话。
- 测试 172 个通过。05:43 重载上线。

### 2026-12-03 · M5 稳定性与发布

- 事件分页：原来事件列表固定读每次运行的前 500 条，超过后监控视图看不到新事件；改为读最新 N 条，并可"显示更早的事件"（最多 1000 条）。追加事件不再每次重读整个文件（按运行缓存最后序号，插件重载后从文件末尾接续）。
- 错误路径：`project.json` 损坏时给出文件位置、出错字段和处理办法，项目视图显示原因而不是空白；派发失败的事件附上恢复办法（重建会话、重新发送、从此阶段重跑）；成员所在工作区被归档时给进行中的运行写告警。成员会话被删除或归档、provider 不可用已由 M2 的启动检查、绑定检查和失败事件覆盖。
- 文档：`plugin/OVERVIEW.md` 按 0.1.0 的能力重写；PRD 0.9（9-6 定为默认目录、第 10 条记录实现取舍、工具表加 `workflow_answer`）。
- 版本：`package.json` 0.1.0。`paseo-plugin.json` 不写 version 字段：本机其它插件的清单都没有这个键，避免清单校验不认识导致加载失败。
- git：仓库早已存在（`b1e7d88 Initial commit`，远端为 Codeup）。本轮改动未提交，等用户决定。
- 测试 173 个通过；typecheck、DOM 审计、客户端与服务端打包检查通过。
- 待用户执行：桌面端走查（团队、编排、技能库、面板、卡片、`/wf`）；M1 实测清单；`node plugin/scripts/demo-run.mjs` 完整跑一次（耗 token）。

### 2026-12-16 · CR-003 版本检查与在线更新

- 服务端 `server/version.ts` + `shared/version.ts`：当前版本读 `plugin/package.json`；检查 GitHub `yekong800/team-workflow` 的 `vX.Y.Z` tag（先 `git ls-remote --tags`，失败或没有 tag 再查 GitHub API）；启动 30 秒后、每 6 小时自动检查，手动 `refresh` 立即查；更新说明从发布 tag 的 `CHANGELOG.md` 截取当前版本之后的章节。安装来源取 `paseo plugin ls --json`（git 且 remote 指向发布仓库才可在线更新；本地目录、其它来源、找不到 paseo 时给出原因）。确认后把 `update.json` 写到 `~/.paseo/plugin-data/team-workflow/`，后台执行守护进程自带的 `paseo plugin update team-workflow --ref <tag> --json`；重启后按运行版本判定成功，退出码非 0 或 15 分钟超时判失败并附 `update.log` 最后几行。新增 RPC `version.state` / `version.update`。
- 界面 `client/version.tsx`：`VersionChip` 放在主界面顶栏右侧（平时 `v0.1.0`，有新版本高亮 `新版本 vX.Y.Z`，更新中 `更新中 → vX.Y.Z`）；`VersionView` 为「版本与更新」页（不在左侧导航，标题栏显示页面名，页内「返回」回上一个视图），有当前版本卡、检查更新、提示条、更新说明、二次确认（共用 daemon 影响说明）、更新中 3 秒轮询、24 小时内保留结果。
- 发布配套：根目录新增 `CHANGELOG.md`（v0.1.0 起）；`CLAUDE.md` 记下发版约定（打 tag `vX.Y.Z` 并推送 main 和 tag）。`docs/ui-version-update.md`、`docs/ui-prototype.html#version`、PRD 1.1 第 4.8 节同步。
- 测试 187 个通过（新增 `server/version.test.ts` 14 个）；typecheck、DOM 审计、客户端与服务端 esbuild 打包检查通过。
- 上线：待重载（本机目前是本地目录安装，界面能看到新版本但不会在线更新；仓库还没有 tag，要先打 tag 版本检查才有结果）。

### 2026-12-26 · CR-004 SOP 标准流程：开发顺序与 ①a SOP 文件格式

需求（PRD 1.2 第 1.2a、4.9、4.9a、4.9b、4.10、4.11 节）和设计（`ui-sop.md`、`ui-sop-prototype.html`）已于 2026-12-26 确认。按变更单确认的顺序开发：

| 步骤 | 内容 | 状态 |
| --- | --- | --- |
| ①a | SOP 数据模型、YAML / JSON 解析与保存、结构校验、可选端、内置「软件开发（多端）」、JSON Schema | ✅ 本次完成 |
| ①b | 运行引擎：SOP 快照、按依赖派发节点、人工节点、打回（含 AI 节点 `rework`）、排队、汇报校验（`nodeId`、产出存在且在工作区内、检查清单） | 状态机 ✅；存储、调度、会话工具、插件接入 ✅（2026-12-30）；真实会话实测待用户同意（消耗额度） |
| ② | 新建工程：向导、目录与规则文件（`CLAUDE.md` / `AGENTS.md` 插件维护段）、范围守卫 skill、Paseo 工作区（`workspaces.create`）、越界判定（`workflow_check_scope` + 判定智能体、事后补判、写入拦截、越界记录） | 服务端 ✅（2026-12-31，除事后补判 / 越界记录 F-WS-7）；向导界面随 ④ |
| ③ | 在 AI 会话里建 / 改 SOP 并按节点执行：`/wf plan`、`/wf join`、`/wf take`，`sop_list` / `sop_propose` / `sop_start` / `sop_take_over`，确认门槛，会话内卡片 | 待做 |
| ④ | 流程管理（本地）：列表、详情、节点图（只看）、目录结构、导入 / 导出、审阅、停用 / 删除；侧栏改版（去掉系统 / Bug / 运行监控，Bug 与运行监控并入「运行」） | 待做 |
| ⑤ | `market-server`（本仓库，Node + Hono，local / OSS 存储，管理员令牌发布 / 下架）+ 设置「市场服务器」与部署指引 | 待做 |
| ⑥ | 流程管理「云端」页签：同步、浏览、下载、更新差异、发布 | 待做 |

①a 完成内容：

- `shared/sop.ts`：`SopFileSchema`（zod，未知字段保留），`validateSop`（F-SOP-2：岗位 / 参数 / 依赖引用、无环、起始节点、打回目标须为上游或自身、`node:` 输入须为上游、AI 节点必须有工作区而人工节点不能有、目录相对且不含 `..`、不在 `.team-workflow`、不重复不嵌套、`software` 类目录英文、说明里 `{{params.x}}` 引用存在），`selectOptionalNodes`（去掉未选可选端及所有指向它的依赖 / 打回 / 输入），`upstreamMap`，`sopJsonSchema`。
- `server/sop-file.ts`：`parseSopText`（YAML 1.2 核心模式严格解析：重复键、别名、自定义标签、超过 256 KB、更高格式版本都拒绝；错误转成中文并带提示，如"版本号被当成了数字，请加引号""半角冒号请改用块文本"），`serializeSop`（YAML 带 Schema 注释、多行文字用块文本、默认值省略；或 JSON）。
- YAML 解析库打包进插件：`scripts/vendor-yaml.mjs`（`npm run vendor:yaml`）→ `server/vendor/yaml.mjs`（yaml 2.9.1，约 98 KB）+ `LICENSE-yaml` + 类型声明 `yaml.d.mts`；`package.json` 不新增运行时依赖。
- 内置 SOP `plugin/sops/software-multiplatform.sop.yaml`（10 个节点：需求与 PRD、UI/UX 设计、接口约定、后台、iOS / Android / HarmonyOS / 管理后台前端（可选）、测试（可打回开发，最多 5 轮）、上线确认（人工））。
- JSON Schema `plugin/schema/sop-v1.schema.json` 由 zod 模型生成（`npm run gen:schema`），测试保证两者一致。`package.json` 的 `files` 加入 `sops/`、`schema/`。
- 测试：新增 `shared/sop.test.ts` 12 个、`server/sop-file.test.ts` 16 个；全部 215 个通过；typecheck、DOM 审计通过；esbuild 单独打包 `server/sop-file.ts` 后能解析内置 SOP。
- 上线：本步没有接入界面和 RPC，不需要重载插件。

### 2026-12-26 · 闭环检查 A4：需人工介入的运行算作进行中（缺陷修复）

- 问题（`review-closure.md` A4）：`service.createRun` 只在已有"进行中 / 已暂停"的运行时拒绝新建，不拦"需人工介入"；`control(resume)` 也不检查别的运行。于是可能两个运行同时进行，成员工具经 `activeRun()` 取"第一个进行中的运行"，汇报会记错运行。
- 修复：`server/service.ts` 新增 `isInProgress`（进行中、已暂停、需人工介入）；新建运行时用它判断；继续运行前若还有别的进行中运行就拒绝并说明（兼容旧数据里已存在两个运行的情况）。
- 测试：`server/service.test.ts` 新增"a run waiting for a human still counts as in progress (review A4)"；全部 216 个通过，typecheck、DOM 审计通过。
- 上线：待重载（共用 daemon，先确认没有其它 Agent 在工作）。
- 同时按用户决定把 SOP 运行的人工介入改为在会话里处理（PRD F-CHAT-13），随 ③ 实现。

### 2026-12-26 · 闭环检查收尾 + ①b SOP 运行状态机

- 闭环检查全部处理（`review-closure.md` 第五节）：用户定「中止运行」两次确认，B3、B5~B11、C1~C9 按建议；PRD、`ui-sop.md`、原型、内置 SOP（测试节点改用 `workflow_report_bugs`）已同步。原型里的人名换成示例名。
- `shared/sop-run.ts`：SOP 运行数据（流程快照、参数、按节点的执行者指派、节点状态 pending / ready / running / awaiting_approval / done / skipped、打回次数、反馈、检查清单回答、bug、`attentionNode`、`pendingRework`）。
- `server/sop-engine.ts`（纯函数，返回 run + effects + events）：
  - `createSopRun` / `startProblems`：缺参数、AI 节点没有执行会话、人工节点不是人时拒绝启动。
  - 推进：上游完成后 AI 节点进 ready、人工节点进 awaiting_approval；全部完成即运行完成。`startNode` 派发；`pickStartable` 跨运行保证同一工作区同一时间只执行一个节点（等确认不占工作区），旧运行优先。
  - `reportNode` / `reportProblems`：只接受该会话当前在办的节点；SOP 声明的产出和汇报的产出都要存在且在本工作区内；检查清单逐项回答；`approval: human` 的节点进入等确认。返工（`status: "rework"`）按 `reworkTo` 或按未关闭 P0/P1 bug 的所属节点（`platform` = 节点 id）打回，限于 `rejectTo`。`reportBugs` 复用 `engine.mergeBugs`（签名放宽为泛型）。
  - `approveNode` / `rejectNode`：人工通过、打回到 `rejectTo` 内的节点并附意见；打回时目标进 ready，目标到当前节点之间的节点回 pending。
  - 打回次数超过 `maxRejects` → 需人工介入，记下 `pendingRework`；`intervene`：重试 / 交给某会话（执行被拦下的打回，计数重置）、标记完成（要写说明，记为人工完成）、跳过（仅可选节点）、中止。
  - `pauseSopRun` / `resumeSopRun` / `abortSopRun`：暂停和中止发出停止回合的 effect，继续时把原来在做的节点重新派发。
- 测试：新增 `server/sop-engine.test.ts` 15 个（用内置「软件开发（多端）」只选 iOS 走完整流程）；全部 231 个通过，typecheck、DOM 审计通过。
- 还没接入：运行的存储与事件日志、服务层调度（`pickStartable` → `startNode` → 派发）、任务提示与工具（`workflow_report` 的 `nodeId` / `checklist`、`workflow_report_bugs`、`sop_intervene`）。不需要重载插件。

### 2026-12-28 · 第二轮闭环复查修复（`review-closure-2.md`）

- 用户定 X4（只锁出问题的节点）、X6（启动前全部指派）、X8（运行中只改已有节点）、X9（升级时处理本地改动）、Y2（打回重置所有已开始的下游）、Y5（先来先做）按建议；其余 20 项按建议修改。
- `shared/sop-run.ts`：`statusReason` / `attentionNode` / `pendingRework` 换成 `attention: Attention[]`（每项可带 `nodeId` 和被拦下的 `rework`）。
- `server/sop-engine.ts`：
  - 被锁节点不能开始、不能汇报，其它节点照常（`lockedNodes`、`withAttention`）；`intervene` 只解除相关事项，新增 `continue`；对 pending 节点「交给」只改执行者、「重试」拒绝。
  - `sendBack` 重置所有已开始的下游并对仍在执行的发 `stop`；把关节点有未关闭 P0/P1 时 `reportProblems` 拒绝。
  - 新增 `runtimeChangeProblems` / `applyRuntimeChange`。
- `shared/sop.ts`：打回目标不能是人工节点。内置 SOP「上线确认」加 `rejectTo`。
- 测试：新增 8 个（X1、X2、X4、Y2×2、Y4、Y8、X8），更新 3 个；全部 239 个通过，typecheck、DOM 审计通过。仍未接入插件入口，不需要重载。

### 2026-12-30 · ①b 运行引擎接入插件

- 数据：`shared/sop.ts` 新增 `SopBindingSchema`（工程绑定的流程副本文件、版本、所选可选端、基线、节点目录与工作区），`ProjectConfig.sop` 可选字段；`SopRun` 新增 `questions`、`startedBy`，节点状态新增 `nudges`。
- 引擎：`turnEnded`（回合结束没汇报：提醒一次，第二次转需人工介入）、`blockNode`、`askQuestion` / `answerQuestion`、`runningNodeOf`；新 effect `nudge` / `question` / `answer`。
- 存储：`ProjectStore` 新增 `listSopRuns` / `readSopRun` / `writeSopRun` / `readSopCopy`，运行放 `.team-workflow/sop-runs/`（加入 .gitignore），事件仍写 `events/`（`stageId` = 节点 id）。
- `shared/sop-replies.ts`：回复句式识别（确认 / 通过 / 打回 / 重试 / 交给 / 标记完成 / 跳过 / 继续 / 中止运行 → 确定），疑问句不算决定。
- `server/sop-prompts.ts`：任务、提醒、等确认、需要介入、完成、提问、回答的文案。
- `server/sop-service.ts`：按工程串行；`placeOf`（会话属于哪个工程、哪个节点工作区）、`loadSop`、`startRun`（每个 AI 节点的会话必须在自己的工作区里且未归档）、`schedule`（每次状态变化后都跑）、`report`（真实文件检查，`bugs.md` 由插件生成）、`reportBugs`、`ask` / `answer`、`block`、`decide` / `intervene` / `control`（核对调用会话里用户的原话）、`turnEnded`、`recover`（执行会话不在了 → 需人工介入）、`context`。
- `server/sop-port.ts`：Paseo 实现（send steer、refresh、reload、timeline 取用户消息、agents.list）。
- `server/sop-tools.ts`：`workflow_get_context` / `workflow_report` / `workflow_report_bugs` / `workflow_ask` / `workflow_block` / `sop_list_sessions` / `sop_start` / `sop_decide` / `sop_intervene` / `sop_answer`。
- `index.server.ts`：非团队成员的会话若在 SOP 工程目录里就注入上述工具（排除 `team-workflow/role=scope-judge`）；回合结束（非取消）调用 `turnEnded`；首次拿到 Paseo 连接时 `recover`。
- 测试：新增 `shared/sop-replies.test.ts` 5 个、`server/sop-service.test.ts` 10 个（临时目录 + 假会话端口：端到端跑完内置流程、打回、提醒转人工、交给须对上原话、两次确认中止、提问回答、同工作区排队、重启恢复）、引擎 2 个；全部 256 个通过；typecheck、DOM 审计、服务端打包通过。
- 隔离 daemon（Buddy 0.22.1-buddy.1，`--home /tmp/tw-sop-home`，127.0.0.1:6798）：插件从工作副本安装后正常运行，52 个 RPC 注册，无插件报错；用 SDK 无提示建会话的脚本连不上 daemon（未查明，已按 PID 停掉），测试 daemon 已停止。下一步需要真实会话（会消耗额度）验证：工具注入、任务派发、`timeline.refetch` 取用户消息（插件 `send` 的消息是否也算 user_message）、技术评估 7.3 的 6 项。
- 未重载共用 daemon；未提交。

### 2026-12-30 · ①b 真实会话实测（隔离 daemon）

环境：Buddy 0.22.1-buddy.1，`--home /tmp/tw-sop-home`（127.0.0.1:6798，relay 关，team-work 插件在测试 home 里停用），测试工程 `/tmp/tw-sop-proj`（内置「软件开发（多端）」，选 iOS），7 个会话（总控 + 6 个节点）均用 claude-haiku-5-5、Bypass 模式，`paseo run --new-workspace local` 创建。共用 daemon 未改动。

| 项 | 结果 |
| --- | --- |
| 工具注入 | ✅ 7 个会话都拿到 10 个工具，插件按目录认出总控和 prd / design / api / backend / ios / test |
| `workflow_get_context` | ✅ 内容正确 |
| 启动前确认 | ✅ 回复「直接启动吧」时 AI 调用 `sop_start` 被拒，没有运行生成；回复「开始」后通过 |
| 启动参数 | ❌→✅ AI 用中文参数名，被判缺参数。已修：参数可用 id 或中文名，`sop_list_sessions` 列出参数，报错带键名 |
| 派发与汇报 | ✅ 需求-1 收到完整任务，写 `PRD.md`，逐项回答检查清单汇报，节点进入等确认 |
| 提问与回答 | ✅ `workflow_ask` → 总控收到【提问 Q-001】→ 用户回答 → `sop_answer` → 原话转给需求-1 |
| 通过 | ✅「通过 需求与 PRD」后 UI/UX 设计、接口约定并行派发 |
| 中止 | ✅「中止运行」时 AI 只追问；「确定」后中止，已完成节点保留，执行中的会话停下 |

实测发现并已修复：
1. 插件 `send` 的消息在时间线里也是 user_message。回复核对改为跳过插件消息（统一前缀 `PLUGIN_MESSAGE_PREFIXES`），避免用户刚回复后被插件通知"顶掉"而误拒。另外：从别的 agent 会话发来的消息带 agent-message 包装，不会被认作用户原话（符合预期）。
2. AI 会自创确认说法（「现在通过」），插件不认。工具说明和【等你确认】文案改为列出固定句式并要求原样转告。
3. 节点等确认期间按用户回答改了产出，再汇报被拒。改为：执行会话可在等确认时重新交付，交付内容替换，用户收到"更新了交付，请重新查看"。
4. 事件里执行者显示为会话 id：`sop_start` 改为记录会话名。

仍待验证（随 ② / ③ 做）：技术评估 7.3 的子目录工作区归属、会话是否加载子目录 `CLAUDE.md` / skill、越界写入是否产生权限请求、`agent.create.before` 改系统提示词、判定会话耗时、时间线卡片按钮。测试：259 个通过。

### 2026-12-31 · ② 新建工程（服务端）

- `shared/sop-project.ts`：`planProject`（工程名与目录校验、可选端、目录覆盖）、`rulesText` / `rulesSection`（根目录段写明"只适用于在工程根目录打开的会话"，节点段写只做 / 不做 / 只读参考 / 先调 `workflow_check_scope`）、`mergeRules`（只替换插件维护段，保留用户内容）、`scopeGuardSkill`、`nodeForPath`。
- `server/sop-project.ts`：`createSopProject`（逐步记录结果，失败不中断后续步骤：目录、规则文件、范围守卫与岗位技能、Paseo 工作区、流程副本与工程配置、登记、git init）、`checkSopProject` / `repairSopProject`（目录、规则段、技能、工作区是否在本工程的 Paseo 项目下）。Paseo 工作区先建根目录工作区拿到项目 id，再以该 id 建各节点工作区。
- `server/sop-guard.ts`：写入拦截判断（节点只能写本目录；总控不能写节点目录），路径先取真实路径再比较（/tmp ↔ /private/tmp）。
- `server/sop-judge.ts`：范围判定。每个工程一个长期判定会话（插件数据目录 `scope-judge/`、plan 模式、Haiku、标签 `team-workflow/role=scope-judge`），同一要求缓存，20 秒超时 / 出错 / 看不懂 → 拿不准，每天每工程 200 次上限，连续失败计数。
- `server/sop-port.ts`：`paseoWorkspacePort`、`paseoJudgePort`。`shared/sop-rpc.ts`：`sop.builtins` / `sop.project.plan` / `sop.project.create` / `sop.project.check` / `sop.project.repair`（修复后把工作区 id 和 Paseo 项目 id 写回绑定）。
- `index.server.ts`：新工具 `workflow_check_scope`；`agent.create.before` 给工程内新会话追加节点规则到系统提示词并预先批准插件工具；`agent.permission.before` 自动批准插件自己的工具（工程内会话、团队成员），并对越界写入代为拒绝。
- 测试：新增 21 个（工程规划与创建、规则合并、一致性检查与修复、写入拦截、真实路径、判定），全部 281 个通过；typecheck、DOM 审计、服务端打包通过。

隔离 daemon 实测（`/tmp/tw-new/demo-shop`）：
| 项 | 结果 |
| --- | --- |
| 新建工程 RPC | ✅ 目录、规则文件、技能、流程副本、配置、git 全部生成；首次因 RPC 处理函数没拿 Paseo 连接而没建工作区 → 已修（RPC 也取 `ctx.paseo`） |
| 一致性检查 / 修复 | ✅ 准确报出缺少的 7 个工作区；修复后 7 个工作区都在同一个 Paseo 项目下，绑定里写回 id |
| 系统提示词（7.3 第 5 项） | ✅ 移走规则文件后新会话仍知道"不做"和只读参考目录，并说明来自系统提示词 |
| 事前越界判定 | ✅ 后台会话收到"整理需求写进 PRD"→ 判定会话判为属于需求工作区 → 不动手，告诉用户到 requirements/ 去做；判定会话建在插件数据目录、复用 |
| 插件工具的权限 | ❌→✅ 默认「自动」模式下每次调用插件工具都要人点批准（①b 测试用 Bypass 没暴露）。已修：新会话预先批准，已打开的会话由插件自动放行；Shell 等其它权限仍留给用户 |
| 越界写入拦截 | ✅ 「每次询问」模式写 requirements/ 被插件直接回绝，文件未写；回绝原因起初因 /tmp 与 /private/tmp 不一致而写错 → 已修 |

待做：F-WS-7 回合后改动检测与事后补判、越界记录；新建工程向导界面（④）。
