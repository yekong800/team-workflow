# Team Workflow · Paseo 插件 PRD

版本 0.2 · 2026-11-13 · 作者 yekong

配套文档：`ui-prototype.html`（界面原型）、`DEVELOPMENT_PLAN.md`（开发计划）

---

## 1. 背景与目标

### 1.1 背景

一个移动端产品通常由 iOS、Android、后台服务、需求/设计四类工程组成。现在的做法是人工在多个 Paseo 会话之间来回复制 PRD、设计稿、bug 列表，开发和测试之间的循环全靠人盯。

`docs/ui-prototype.html` 已经给出了一个"Agents Team"管理台的视觉方案：团队（Agent 卡片）、编排（画布）、技能库、运行监控（执行流 + 事件 + 黑板）、设置、以及右侧检查器。本 PRD 把这套界面落到一个具体场景：**软件研发流水线的多角色协作**，并把它做成一个 Paseo 插件。

### 1.2 目标

把"需求 → PRD → 设计/用例 → 多端开发 → 测试 → bug 清单 → 修复 → 回归"这条链路做成可在 Paseo 内一键启动、自动流转、可观察、可干预的流水线。每个工程目录对应一个 Paseo 工作区和一个长期存活的角色 Agent，产物以文件形式落在项目目录中，可被 git 跟踪。

### 1.3 非目标（v1 不做）

- 不替代 Jira/Linear 之类的需求管理系统；需求来源是用户输入或项目内文档。
- 不做跨主机（多台 daemon）编排；v1 只在当前 daemon。
- 不做可视化拖拽自定义流水线；v1 提供固定的研发流水线模板，阶段可开关、不可自由连线。
- 不做真机/模拟器自动化测试的框架封装；测试 Agent 能用什么工具取决于角色配置和机器环境。

---

## 2. 用户与场景

### 2.1 用户

- **技术负责人 / 独立开发者**：一人管多端，希望把重复的"传话"工作交给插件。
- **产品经理**：输入需求，确认 PRD，查看进度和 bug 收敛情况。
- **测试负责人**：维护测试用例，查看测试报告和 bug 清单。

### 2.2 核心场景

**场景 A：新功能从需求到可测版本**

1. 用户在 Paseo 侧栏打开"Team Workflow"，选择项目，点击"新建需求"，输入一句话需求 + 可选附件（截图、竞品链接）。
2. 需求 Agent 产出 `PRD.md`；用户在界面上审阅，可以打回修改或点击"确认 PRD"。
3. 确认后，UI/UX Agent 和测试 Agent **并行**产出设计稿 + 设计说明、测试用例。
4. 三个开发 Agent（iOS、Android、后台）并行开发，各自单元自测，完成后标记"开发完成"。
5. 测试 Agent 按测试用例执行测试，产出 `bug-list.md`（含严重级别、所属端、复现步骤）。
6. 插件按所属端把 bug 分发给对应开发 Agent；开发修复后标记"已修复"。
7. 测试 Agent 回归；直到 P0/P1 清零或达到最大循环次数，流水线进入"完成"或"需要人工介入"。

**场景 B：中途干预**

- 用户在任一开发 Agent 的会话里直接对话（Paseo 原生能力），插件不阻止；插件只在阶段流转时发指令。
- 用户在流水线视图里点"暂停"，之后插件不再派发新阶段；点"继续"从当前阶段继续。
- 用户修改 PRD 后点"重新派发"，下游阶段重跑。

**场景 C：daemon 重启后恢复**

- 流水线状态持久化在项目目录内，daemon 或插件重启后自动恢复到上一个阶段，不丢进度。

---

## 3. 概念模型

| 概念 | 说明 |
| --- | --- |
| **项目 Project** | 一个总目录，下面有若干工程子目录。插件在总目录下维护 `.team-workflow/` 存状态。 |
| **工程 Module** | 项目的一个子目录（如 `ios/`、`android/`、`web-service/`、`requirements/`），对应一个 Paseo 工作区（directory 类型）。 |
| **Agent** | 本机 daemon 上的任意 Paseo Agent。团队视图展示本机**全部** Agent（不限于本插件创建的），并支持在插件内新建。 |
| **角色 Role** | 一类职责，如需求、UI/UX、iOS 开发、Android 开发、后台开发、测试。角色是项目配置里的一条记录：绑定一个工程目录、一个 Agent、一段 SOUL 和平台标识。一个角色同一时间只绑定一个 Agent；一个 Agent 可以不属于任何角色。 |
| **角色 Agent** | 被某个角色绑定的 Agent。它长期存活（不随阶段结束而归档），保留上下文，可以被用户直接对话。 |
| **需求 Feature** | 一次流水线的输入，有唯一 slug。产物放在 `requirements/features/<slug>/`。 |
| **运行 Run** | 一次需求走完流水线的过程。一个需求可以有多次运行（例如 PRD 改了重跑）。 |
| **阶段 Stage** | 运行中的一个节点，有负责角色、输入产物、输出产物、完成条件、门禁类型（自动/人工）。 |
| **产物 Artifact** | 阶段输出的文件：PRD、测试用例、设计稿、设计说明、接口约定、bug 清单、测试报告。 |
| **Bug** | 测试 Agent 报告的缺陷，有 id、严重级别（P0–P3）、所属端、状态（open / fixed / verified / wontfix）。 |

### 3.1 默认目录约定

```
<project>/
  .team-workflow/            # 插件状态（可提交 git，也可 gitignore）
    project.json             # 项目配置：模块、角色、模型、门禁
    runs/<runId>.json        # 每次运行的状态机快照
    events/<runId>.jsonl     # 事件流（审计、运行监控数据源）
  requirements/              # 需求 + 原型 + UI/UX 工程
    features/<slug>/
      PRD.md
      test-cases.md
      design/                # 设计稿（图片/HTML 原型）+ design-notes.md
      api-contract.md        # 后台与前端的接口约定（后台 Agent 产出）
      bug-list.md            # 当前 bug 清单（人类可读）
      bug-list.json          # 结构化 bug 清单（插件读写）
      test-report-<n>.md     # 第 n 轮测试报告
  ios/
  android/
  web-service/
```

目录名可在项目配置中改；以上是初始化向导的默认值。

### 3.2 默认角色

| 角色 id | 名称 | 工作目录 | 职责 | 默认产物 |
| --- | --- | --- | --- | --- |
| `pm` | 需求 | `requirements/` | 澄清需求、写 PRD、回答各端提问 | `PRD.md` |
| `design` | UI/UX | `requirements/` | 设计稿、交互说明、设计走查 | `design/` |
| `qa` | 测试 | `requirements/` | 测试用例、执行测试、bug 清单、回归 | `test-cases.md`、`bug-list.*`、`test-report-*.md` |
| `backend` | 后台开发 | `web-service/` | 接口约定、后台实现、单元测试 | `api-contract.md` + 代码 |
| `ios` | iOS 开发 | `ios/` | iOS 实现、单元自测 | 代码 |
| `android` | Android 开发 | `android/` | Android 实现、单元自测 | 代码 |

角色可增删（比如加 Web 前端、去掉 Android）。

### 3.3 默认流水线

```
需求澄清 (pm, 人工门禁: 确认 PRD)
   │
   ├──► UI/UX 设计 (design) ──┐
   ├──► 测试用例 (qa) ────────┤
   └──► 接口约定 (backend) ───┤
                              ▼
          开发 (ios ‖ android ‖ backend, 各自单元自测)
                              │
                              ▼
                    集成测试 (qa) ──► bug 清单
                              │
              ┌───── P0/P1 为 0 ──► 完成
              │
              ▼
          修复 bug (按所属端分发给 ios / android / backend)
              │
              └──► 回归测试 (qa) ──► 回到判定（最多 N 轮，默认 5）
```

说明：

- 开发阶段的三个角色并行；每个角色把自己做完后调用工具 `workflow_complete_stage`。全部完成才进入集成测试。
- 开发阶段开始前，后台 Agent 先产出 `api-contract.md`，前端两端以它为准；这是一个可关闭的子阶段。
- 修复阶段只唤醒有 open bug 的端。
- 任何阶段 Agent 可以调用 `workflow_ask` 向需求 Agent 提问；插件把问题转给 pm Agent，答案回填给提问者，不打断流水线。
- 循环上限、门禁类型、哪些阶段并行，都在项目配置里。

---

## 4. 功能需求

编号规则：`F-<模块>-<序号>`。优先级：P0 必须、P1 应该、P2 可以。

### 4.1 项目与团队（对应原型"团队"视图）

团队视图的数据源是 Paseo SDK 的 agent 目录（`paseo.agents.list({ subscribe })`），展示本机 daemon 上的全部 Agent，不只是项目角色。角色绑定存在项目配置里。

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-PRJ-1 | 从 Paseo 已注册项目或任意绝对路径初始化一个工作流项目，向导里勾选模块目录、选择角色模板，生成 `.team-workflow/project.json`。 | P0 |
| F-PRJ-2 | 每个模块目录自动创建或复用 Paseo 工作区（directory 类型）。 | P0 |
| F-TEAM-1 | 团队视图列出本机全部 Agent（含其它插件和用户手动创建的），实时反映状态（工作中 / 空闲 / 离线）、模型、工作目录、标签、最近一轮 token 用量；支持按状态筛选和搜索。 | P0 |
| F-TEAM-2 | 新建 Agent：标题、provider/model（从 provider 快照里选）、工作目录（默认当前项目的某个模块目录）、系统提示（可从角色 SOUL 模板带入或空白）、可选直接绑定到项目角色。通过 SDK `agents.create` 创建，打标签 `team-workflow/project` 与 `team-workflow/role`。 | P0 |
| F-TEAM-3 | 角色绑定：在 Agent 检查器里把它绑定到当前项目的某个角色，或解绑；绑定关系写入 `project.json`，流水线派发只认绑定关系。一个角色同时只绑定一个 Agent。 | P0 |
| F-TEAM-4 | Agent 卡片显示它在当前项目里的角色和当前阶段任务；未绑定角色的 Agent 正常显示但不参与流水线。 | P0 |
| F-TEAM-5 | 检查器：身份（标题、模型）、角色（绑定 / 解绑、SOUL 编辑）、预算（用量、上限）、记忆（P2）。 | P0 |
| F-TEAM-6 | 从团队视图归档 Agent（Paseo 原生归档）；归档的 Agent 从角色上自动解绑。 | P1 |
| F-TEAM-7 | 角色的模型/模式修改后通过 SDK 对已绑定 Agent 生效（`update_agent`）。 | P1 |
| F-TEAM-8 | 复制角色、删除角色、新增自定义角色。 | P1 |
| F-TEAM-9 | 角色"技能"字段映射到 Agent 可用的 skills/slash commands 列表（通过 `agent.commands()` 读取），只做展示与开关提示，不做安装。 | P2 |

### 4.2 流水线（对应原型"编排"视图）

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-PIPE-1 | 内置"研发流水线"模板，阶段可启用/禁用（例如没有 Android 就关掉）。 | P0 |
| F-PIPE-2 | 每个阶段可配置：负责角色、门禁（自动 / 人工确认）、超时、提示词模板。 | P0 |
| F-PIPE-3 | 画布只读展示阶段 DAG 与当前运行的节点状态（等待/运行中/完成/失败/需人工）。 | P0 |
| F-PIPE-4 | 修复-回归循环上限（默认 5），超限进入"需人工介入"。 | P0 |
| F-PIPE-5 | bug 收敛门槛可配置：默认 P0+P1 为 0 即通过；可改为所有级别为 0。 | P1 |
| F-PIPE-6 | 模板校验：每个启用的阶段都有角色，角色都有 Agent，无环。 | P1 |

### 4.3 运行与流转（核心引擎）

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-RUN-1 | 新建需求：标题 + 描述 + 可选附件；生成 slug 和 runId；创建 `requirements/features/<slug>/`。 | P0 |
| F-RUN-2 | 阶段启动：向负责角色 Agent 发送结构化提示（含任务、输入产物路径、输出要求、完成方式）。 | P0 |
| F-RUN-3 | 阶段完成判定：主路径是 Agent 调用插件注入的工具 `workflow_complete_stage`；兜底是 `agent.turn.after` 事件后检查输出产物是否存在；两者都没有则该阶段标记"等待确认"并提醒用户。 | P0 |
| F-RUN-4 | 并行阶段：同一层的阶段同时派发，全部完成后进入下一层。 | P0 |
| F-RUN-5 | 人工门禁：阶段完成后暂停，界面上出现"确认 / 打回并附意见"。打回时把意见发回该 Agent 重做。 | P0 |
| F-RUN-6 | bug 分发：测试 Agent 通过工具 `workflow_report_bugs` 提交结构化 bug；插件按 `platform` 字段分发给对应开发 Agent，开发 Agent 通过 `workflow_update_bug` 标记 fixed；回归时测试 Agent 标记 verified / reopen。 | P0 |
| F-RUN-7 | 暂停 / 继续 / 中止运行；中止不会归档角色 Agent。 | P0 |
| F-RUN-8 | 状态持久化：每次状态变化写 `runs/<runId>.json` 和追加 `events/<runId>.jsonl`；插件启动时恢复所有未完成运行，对"运行中"阶段重新订阅对应 Agent。 | P0 |
| F-RUN-9 | 跨角色提问：`workflow_ask` 工具把问题转给目标角色（默认 pm），答案回传给提问 Agent 的会话。 | P1 |
| F-RUN-10 | 阶段超时（默认 30 分钟无 turn 结束）提醒用户，不自动中止。 | P1 |
| F-RUN-11 | 预算：每次运行的累计 token / 成本（来自 `lastUsage`）超过阈值时告警；可配置超限自动暂停。 | P1 |
| F-RUN-12 | 重跑某个阶段或从某阶段起重跑下游。 | P1 |
| F-RUN-13 | 同一项目同时跑多个需求；同一角色 Agent 被多个运行占用时按队列串行。 | P2 |

### 4.4 Agent 侧工具（插件通过 `agent.open.before` 注入）

只注入给带 `team-workflow/project` 标签的 Agent。

| 工具名 | 用途 | 输入 |
| --- | --- | --- |
| `workflow_get_context` | 读取当前阶段的任务说明、输入产物内容、项目约定 | `{}` |
| `workflow_complete_stage` | 声明阶段完成，附产物路径列表和一句话摘要 | `{ summary, artifacts[] }` |
| `workflow_report_bugs` | 测试 Agent 提交 bug 列表（覆盖式） | `{ bugs: [{ id?, title, severity, platform, steps, expected, actual, evidence? }] }` |
| `workflow_update_bug` | 开发/测试更新单个 bug 状态 | `{ id, status, note? }` |
| `workflow_ask` | 向其他角色提问 | `{ toRole, question }` |
| `workflow_block` | 声明阻塞，需要人工 | `{ reason }` |

工具返回文本给模型，同时插件据此推进状态机。

### 4.5 界面（对应原型五个视图 + 检查器）

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-UI-1 | 侧栏头部项"Team Workflow"，点开插件 Screen；Screen 内左侧导航：项目、团队、流水线、需求、Bug、运行监控、设置（对应原型 `sidebar`）。 | P0 |
| F-UI-2 | 团队视图：角色卡片网格 + 筛选（全部/工作中/空闲/离线）+ 检查器（身份 / 技能 / 预算 / 记忆四个 tab，v1 实现身份和预算）。 | P0 |
| F-UI-3 | 流水线视图：阶段 DAG 只读画布 + 右侧节点属性 + 底部状态条（节点数、当前轮次、循环上限）。 | P0 |
| F-UI-4 | 需求视图：需求列表（状态、当前阶段、轮次、耗时）+ 新建需求表单 + 详情页（产物列表，可打开文件、人工门禁按钮）。 | P0 |
| F-UI-5 | Bug 视图：按端分列的看板（open / fixed / verified），点击看详情。 | P0 |
| F-UI-6 | 运行监控：进行中运行的执行流（对应原型 `.dag`）、实时事件（`events/*.jsonl` 订阅）、预算条、历史运行列表。 | P0 |
| F-UI-7 | 设置：运行时（循环上限、并发、超时）、预算与告警、安全（外部写操作需确认、工具白名单）。用 `defineSettings` 持久化。 | P0 |
| F-UI-8 | 每个角色工作区的"工作流"面板（`addWorkspacePanel`）：显示该角色当前阶段、任务说明、产物、待修 bug。 | P1 |
| F-UI-9 | 工作区头部按钮"工作流"打开上述面板；工作区行徽标显示当前阶段名。 | P1 |
| F-UI-10 | Agent 时间线卡片：阶段派发卡（任务 + 输入）、bug 清单卡、阶段完成卡（`timeline.append`，同 id 更新）。 | P1 |
| F-UI-11 | Command Center：`新建需求`、`打开 Team Workflow`、`暂停/继续当前运行`；斜杠命令 `/wf start <需求>`、`/wf status`、`/wf approve`。 | P1 |
| F-UI-12 | 移动端兼容：全部 React Native 原语，`layout.compact` 下单列布局。 | P1 |
| F-UI-13 | 原型中的"技能库"视图作为 P2，v1 只在角色检查器里列出 Agent 的 skills。 | P2 |

### 4.6 视觉对齐

原型 CSS 变量与 Paseo 主题 token 一一对应：`--surface0..4` → `theme.colors.surface0..`，`--fg` → `foreground`，`--fg-muted` → `foregroundMuted`，`--accent` → `accent`，`--success/--danger/--warning` → 对应语义色。插件内不写死颜色，全部走 `theme.colors`，以兼容浅色主题。

---

## 5. 关键交互流程（详细）

### 5.1 初始化项目与组建团队

1. Screen 首页没有项目时显示"初始化项目"。
2. 选择根目录（从 `paseo.projects.list()` 选，或手输路径，由服务端 RPC 校验存在）。
3. 扫描子目录，提示映射：`ios`/`iOS`/`*.xcodeproj` 上级 → ios；`android`/`build.gradle` → android；`server`/`backend`/`web-service`/`api` → backend；`requirements`/`docs`/`design` → requirements。用户可改。
4. 写 `project.json`，生成角色记录（此时角色未绑定 Agent）。
5. 进入团队视图：列表里是本机全部 Agent。对每个角色，用户二选一：
   - 点"新建 Agent"，表单默认带入该角色的 SOUL、模块目录和默认模型，创建后自动绑定；
   - 或在已有 Agent 的检查器里选择"绑定到角色"。
6. 所有启用阶段涉及的角色都绑定了 Agent 后，需求视图的"新建需求"才可用；否则提示缺哪些角色。

### 5.2 启动一个需求

1. "新建需求"表单：标题、描述（多行）、附件（图片，经 Paseo 附件机制传给 pm Agent）。
2. 服务端创建 run，状态 `requirements.clarify: running`，向 pm Agent `send()` 提示：

   ```
   [Team Workflow · 阶段：需求澄清]
   需求：<标题>
   描述：<描述>
   请：1) 用 workflow_get_context 读取项目约定；2) 如需澄清，调用 workflow_ask(toRole="user")；
   3) 在 requirements/features/<slug>/PRD.md 写出 PRD（模板见上下文）；
   4) 完成后调用 workflow_complete_stage({ summary, artifacts: ["requirements/features/<slug>/PRD.md"] })。
   ```

3. pm Agent 完成 → 阶段进入 `awaiting_approval`；需求详情页出现 PRD 预览 + "确认 / 打回"。
4. 确认 → 并行派发 design / qa / backend（接口约定）。

### 5.3 开发与自测

派发给每个开发 Agent 的提示包含：PRD 路径、设计稿目录、接口约定路径、测试用例路径、该端负责范围、完成标准（编译通过、单元测试通过、调用 `workflow_complete_stage`）。

### 5.4 测试与 bug 循环

1. 全部开发完成 → qa Agent 收到"集成测试"提示：测试用例路径、三端产物摘要、要求用 `workflow_report_bugs` 提交。
2. 插件收到 bug 列表 → 写 `bug-list.json/md` → 判定门槛：
   - 通过 → run `completed`。
   - 不通过 → 轮次 +1；按 `platform` 分组，向每个有 open bug 的开发 Agent 发"修复"提示（含该端 bug 详情），阶段 `fix: running`。
3. 开发 Agent 每修一个调 `workflow_update_bug(status="fixed")`；全部 fixed 后调 `workflow_complete_stage`。
4. 全部有 bug 的端完成 → qa 收到"回归"提示（只列 fixed 的 bug + 全量冒烟），再次 `workflow_report_bugs`（可标 verified / reopen / 新增）。
5. 回到 2。超过上限 → `needs_human`，界面红色提示。

### 5.5 恢复

插件 `contribute(server)` 启动时：读所有 `runs/*.json`，对 `running` 阶段：检查 Agent 是否存在且未归档；存在则继续等它的工具调用/turn 事件；不存在则阶段标 `failed` 并提示用户重建角色。

---

## 6. 非功能需求

| 项 | 要求 |
| --- | --- |
| 兼容性 | 当前环境 Paseo CLI 0.15.3 / daemon 0.15.0；`addHook` 需 ≥0.14，`addAgentPanel` / `useTabState` 需 ≥0.13。`backgroundWork`、`background` 字段需 0.16，v1 不依赖。`requirements.paseo` 设为 `>=0.15.0`。 |
| 可靠性 | 状态写入先写临时文件再 rename；事件追加写；插件崩溃重启不丢运行。 |
| 性能 | Agent 列表用 SDK 目录订阅实时更新；运行事件流在 0.15.3 SDK 下用 RPC 轮询（3 秒），SDK 提供 `defineSubscription` 后改为推送；界面列表用 TanStack Query 缓存。 |
| 安全 | 插件只注入工具给带本插件标签的 Agent；工具只读写项目目录内文件（路径规范化后校验前缀）；不自动回答权限请求（P2 可配置白名单）。 |
| 可观测 | 所有状态变化写事件；`paseo plugin logs team-workflow` 可看关键日志；不记录提示词全文以外的敏感信息。 |
| 可移植 | 客户端只用 RN 原语；`rg` 审计无 DOM API。 |

---

## 7. 数据结构（摘要）

```ts
// shared/model.ts
type Severity = "P0" | "P1" | "P2" | "P3";
type Platform = "ios" | "android" | "backend" | "design" | "requirements";
type StageStatus = "pending" | "running" | "awaiting_approval" | "done" | "failed" | "blocked" | "skipped";
type RunStatus = "running" | "paused" | "completed" | "needs_human" | "aborted";

interface ProjectConfig {
  id: string; rootPath: string;
  modules: Record<string, { dir: string; workspaceId?: string }>;
  roles: Record<string, { name: string; module: string; provider: string; modeId?: string;
                          soul: string; agentId?: string; budget?: { tokens?: number; costUsd?: number } }>;
  pipeline: { stages: StageDef[]; maxLoops: number; gate: { severities: Severity[] } };
}
interface StageDef { id: string; name: string; role: string; dependsOn: string[];
                     approval: "auto" | "human"; enabled: boolean; promptTemplate?: string; timeoutMin?: number }
interface Run { id: string; featureSlug: string; title: string; status: RunStatus; loop: number;
                stages: Record<string, { status: StageStatus; startedAt?: string; endedAt?: string;
                                         artifacts: string[]; summary?: string; agentId?: string }>;
                bugs: Bug[]; usage: { tokens: number; costUsd: number }; createdAt: string; updatedAt: string }
interface Bug { id: string; title: string; severity: Severity; platform: Platform;
                status: "open" | "fixed" | "verified" | "reopened" | "wontfix";
                steps: string; expected: string; actual: string; evidence?: string; loop: number; history: {...}[] }
```

---

## 8. 验收标准（v1）

1. 在一个含 `ios/ android/ web-service/ requirements/` 的示例项目上完成初始化；团队视图列出本机全部 Agent；通过「新建 Agent」为 6 个角色各创建并绑定一个 Agent，卡片显示角色标记。
2. 输入一条需求，pm Agent 产出 PRD，界面出现确认按钮；确认后 design/qa/backend 三个 Agent 同时开始工作。
3. 三端开发完成后 qa 自动开始测试并提交 bug；bug 看板按端显示；对应开发 Agent 收到修复任务。
4. 修复后 qa 回归，P0/P1 清零时运行标记完成；人为制造反复失败时在第 5 轮后进入"需人工介入"。
5. 运行中 `paseo plugin reload team-workflow`，运行状态与阶段不丢，Agent 继续可用。
6. 手机端（或窄窗口）打开 Screen 能看团队、需求列表、bug 看板，不报错。
7. `npm run typecheck` 通过，`rg` DOM 审计无命中。

---

## 9. 风险与开放问题

| 风险 | 应对 |
| --- | --- |
| Agent 不按约定调用 `workflow_complete_stage` | 提示词里反复强调；`agent.turn.after` 后检查产物作为兜底；超时提醒人工。 |
| 测试 Agent 没有可用的真机/模拟器 | v1 把"测试"定义为按用例执行它能执行的（静态走查、单元测试、接口测试、浏览器测试），能力取决于角色配置；PRD 明确说明。 |
| 同一角色 Agent 被多个运行抢占 | v1 同一项目同时只允许一个 running 的 run（F-RUN-13 为 P2）。 |
| daemon 0.15 对 `metadata` 支持不确定 | 插件自己的 JSON 文件是唯一真源；labels 只用于查找；metadata 作为可选增强，运行时探测。 |
| 原型的"技能库""记忆"视图在 Paseo 中没有对应数据源 | 降为 P2；界面保留入口但显示"即将支持"。 |

已决定（2026-11-13）：

1. 角色默认 provider/model 取插件设置里的默认模型，新建 Agent 时可改。
2. `project.json` 提交 git；`runs/`、`events/` 默认写入 `.team-workflow/.gitignore`（设置可关）。
3. 默认只开 PRD 门禁，其它阶段在流水线视图切换。
4. 团队视图展示本机全部 Agent 并支持新建；角色是绑定关系，不是 Agent 本身。
