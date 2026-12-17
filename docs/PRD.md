# Team Workflow · Paseo 插件 PRD

版本 1.1 · 2026-12-16 · 作者 yekong（1.0 草案第 4.7 节待确认；1.1 新增 4.8 版本检查与在线更新，见 CR-003）

配套文档：`ui-prototype.html`（界面原型）、`ui-agent-management.md` + `ui-agents-prototype.html`（Agent 管理设计说明与原型）、`DEVELOPMENT_PLAN.md`（开发计划）

> 变更流程（2026-12-04 起）：新增或修改功能先登记 `CHANGE_REQUESTS.md`，再改本 PRD，再做 UI/UX 并经用户确认，最后改代码。详见仓库根目录 `CLAUDE.md`。


---

## 1. 背景与目标

### 1.1 背景

一个移动端产品通常由 iOS、Android、后台服务、需求/设计四类工程组成。现在的做法是人工在多个 Paseo 会话之间来回复制 PRD、设计稿、bug 列表，开发和测试之间的循环全靠人盯。

`docs/ui-prototype.html` 已经给出了一个"Agents Team"管理台的视觉方案：团队（Agent 卡片）、编排（画布）、技能库、运行监控（执行流 + 事件 + 黑板）、设置、以及右侧检查器。本 PRD 把这套界面落到一个具体场景：**软件研发流水线的多角色协作**，并把它做成一个 Paseo 插件。

### 1.2 目标

插件由三块能力组成，对应原型左侧导航的"资源"和"成员 / 运行时"：

| 模块 | 内容 | 对应原型 |
| --- | --- | --- |
| **技能管理** | 列出并维护本机可用的技能：用户自建的（`SKILL.md` 目录）和 Paseo / provider 自带的；查看每个技能被哪些 Agent 使用；启停、编辑、新建；按角色分配。 | 技能库 |
| **团队管理** | 维护用户自定义创建的团队成员：新建（选引擎与模型，带 SOUL 和角色）、编辑、查看用量、归档、重建会话。Paseo 里的临时会话不属于团队。 | 团队 + 检查器 |
| **工作流编排** | 在画布上用 Agent 库里的 Agent 搭出团队结构和任务流：拖拽节点、连线、选模板、校验、部署；运行时按编排自动流转，产出 PRD、设计、用例、代码、bug 清单，开发与测试循环直到收敛。 | 编排 + 运行监控 |

目标场景仍然是研发流水线："需求 → PRD → 设计 / 用例 → 多端开发 → 测试 → bug 清单 → 修复 → 回归"。但工程目录和角色不固定：真实项目 Jinyun-app 有后端接口、阿里云 FC 实时服务、admin 后台前端、需求+原型+UI/UX、HarmonyOS、iOS、Android 七个工程，每个工程一个工作区、一个 Agent。研发流水线只是内置模板之一。

### 1.3 非目标（v1 不做）

- 不替代 Jira/Linear 之类的需求管理系统；需求来源是用户输入或项目内文档。
- 不做跨主机（多台 daemon）编排；v1 只在当前 daemon。
- 不做技能的安装与分发（不从网络拉取技能包）；技能管理只覆盖本机已有目录和 Paseo 报告的技能。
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
| **团队成员** | 用户在 Team Workflow 里自定义创建的 Agent：名称、角色、SOUL、引擎与模型、所属工作流项目。背后是一个由插件创建、带本项目标签的 Paseo 会话。团队视图只显示团队成员。 |
| **临时会话** | Paseo 里其它所有会话：直接开的对话、其它插件开的会话、子 Agent。不属于团队，不显示、不能绑定角色、不参与流水线，插件不读也不改。 |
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

### 3.2 角色（可自由增删，以下是研发模板的默认值）

角色数量和种类由项目决定。模板给出常见角色，用户可以增删、改名、换目录。

| 角色 id | 名称 | 工作目录（示例） | 职责 | 默认产物 |
| --- | --- | --- | --- | --- |
| `pm` | 需求 | `requirements/` 或 `app 需求+原型规划+UI-UX设计/` | 澄清需求、写 PRD、回答各端提问 | `PRD.md` |
| `design` | UI/UX | 同上 | 设计稿、交互说明、设计走查 | `design/` |
| `qa` | 测试 | 同上 | 测试用例、执行测试、bug 清单、回归 | `test-cases.md`、`bug-list.*`、`test-report-*.md` |
| `backend` | 后端接口 | `kinglucky-service/` | 接口约定、后台实现、单元测试 | `api-contract.md` + 代码 |
| `realtime` | 实时服务 | `kinglucky-realtime/` | 云函数 / 实时链路实现 | 代码 |
| `admin` | 后台前端 | `admin-后台前端/` | 管理端页面实现 | 代码 |
| `ios` | iOS 开发 | `iOS-开发/` | iOS 实现、单元自测 | 代码 |
| `android` | Android 开发 | `android-开发/` | Android 实现、单元自测 | 代码 |
| `harmony` | HarmonyOS 开发 | `HarmonyOS-开发/` | HarmonyOS 实现、单元自测 | 代码 |

每个角色有：工作目录、平台标识（bug 分发按它路由）、绑定的 Agent、SOUL、技能列表、预算。平台标识是自由字符串，不再限定为固定枚举。

### 3.3 编排模型：汇报与派发

画布上的连线是**汇报给**。每个节点做完自己的任务向上游汇报；上游节点收到汇报后决定下一步，向它的下游派任务。根节点（没有上游）向用户汇报。

研发团队模板里，根节点是**项目 Agent**（原型中的"导演"），其余角色都汇报给它：

```
                       用户
                        ▲ 汇报（人工门禁在此）
                        │
                    项目 Agent (lead)
   ▲      ▲      ▲      ▲      ▲      ▲      ▲      ▲
   │      │      │      │      │      │      │      │   汇报给
  需求   UI/UX   测试   后端   实时   admin  iOS   Android / HarmonyOS
```

一次需求的典型流转（项目 Agent 决定，插件记账）：

1. 用户把需求交给项目 Agent。项目 Agent 把"需求澄清"派给需求 Agent。
2. 需求 Agent 写完 PRD 向项目 Agent 汇报。PRD 阶段设了人工门禁，插件先让用户确认，确认后汇报才送达。
3. 项目 Agent 并行派发：UI/UX 出设计、测试出用例、后端出接口约定。
4. 三者汇报齐了，项目 Agent 给各端研发 Agent 派开发任务，附 PRD、设计、接口约定路径。
5. 各端开发完汇报；项目 Agent 派测试 Agent 做集成测试。
6. 测试 Agent 用 `workflow_report_bugs` 提交 bug 清单并汇报；插件按门槛判定：清零则运行完成；否则项目 Agent 收到按端分组的 bug，给对应研发 Agent 派修复任务。
7. 修复汇报齐了，项目 Agent 派回归测试。循环直到清零或达到上限（插件计数，超限转人工）。

插件与项目 Agent 的分工：

| 项目 Agent 负责 | 插件负责 |
| --- | --- |
| 读汇报、决定下一步、拆任务、选派给谁、写任务说明 | 把汇报送到正确的上游；把派发送到正确的下游 Agent |
| 遇到异常时调整（重派、追加任务、向用户提问） | 记录每个任务的状态、产物、用量；人工门禁；bug 合并与门槛判定；循环计数与上限；预算告警；超时提醒 |
| 判断"汇报齐了"可以进入下一步 | 校验派发对象是模板里存在且已绑定 Agent 的节点；拒绝越权派发（只能派给自己的下游） |

模板里的阶段列表（需求、设计、用例、接口约定、各端开发、集成测试、修复、回归）作为项目 Agent 的**剧本**写进它的 SOUL 和每次汇报的提示里："按剧本，下一步通常是 X，你可以调整"。它不是插件强制执行的硬依赖图。

说明：

- 任何节点可以用 `workflow_ask` 向自己的上游提问；上游是项目 Agent 时由它回答或转问需求 Agent。
- 多层结构也成立：例如"移动端负责人"节点汇报给项目 Agent，iOS / Android / HarmonyOS 汇报给移动端负责人；它收到三端汇报后再向上汇总。委派深度上限默认 5。
- 单层团队（没有项目 Agent，所有节点直接汇报给用户）也允许：此时由插件按阶段依赖自动派发，即 0.2 版的模式，作为"托管编排"保留。

---

## 4. 功能需求

编号规则：`F-<模块>-<序号>`。优先级：P0 必须、P1 应该、P2 可以。

### 4.1 项目初始化

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-PRJ-1 | 从 Paseo 已注册项目或任意绝对路径初始化一个工作流项目，向导里勾选模块目录、选择编排方式（项目负责人派发 / 插件托管），生成 `.team-workflow/project.json`。 | P0 |
| F-PRJ-2 | 每个模块目录自动创建或复用 Paseo 工作区（directory 类型）。 | P0 |

### 4.1b 团队管理（对应原型"团队"视图）

2026-11-27 用户确认：**团队是用户自定义创建的，临时会话产生的 Agent 不算进团队。** 本节取代 0.5–0.7 版"列出本机全部 Agent、按 Paseo 项目分组、其它项目只读"的设计。

#### 团队成员与临时会话

| | 团队成员 | 临时会话 |
| --- | --- | --- |
| 是什么 | 在 Team Workflow 里新建的 Agent，属于一个工作流项目 | Paseo 里其它所有会话 |
| 怎么识别 | 会话带 `team-workflow/project = 本项目 ID` 标签，新建时写入 | 没有本项目标签 |
| 团队视图 | 显示 | 不显示 |
| 绑定角色、派任务、注入工具 | 可以 | 一律不可以 |
| 插件会不会读写它 | 会 | 不会 |

成员的定义（名称、角色、SOUL、模型、目录）存在 `project.json` 的角色里；成员背后的 Paseo 会话是它的运行实例。会话关闭不影响成员；会话被归档或删除后，成员保留，显示"会话已失效"，可以重建。

"Paseo 自带"的部分落在**新建成员时选引擎和模型**：引擎是 daemon 里可用的 provider（claude、codex，及启用的自定义 provider），模型从 provider 快照里选，按"原生 / 公司路由"分组。

#### 需求

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-TM-1 | **成员列表**：只列本项目的团队成员，按汇报关系排列（项目负责人在前，其下按角色）。卡片：名称、角色、状态（圆点 + 文字）、引擎与模型、工作目录（相对项目根）、当前任务、最近活动、最近一轮 token。顶部统计：成员数、工作中、空闲、已关闭。 | P0 |
| F-TM-2 | **角色缺口提示**：列表顶部列出还没有成员的角色，每个角色一个"新建成员"按钮。 | P0 |
| F-TM-3 | **新建成员**：先选模板（项目角色模板 / 空白），带入名称、角色、目录、SOUL、默认模型；引擎和模型从 provider 快照选，模型按"原生 / 公司 / 公司·团队池 / 公司·路由"分组；可直接绑定到角色。创建时写入本项目标签。**只提供 Paseo 内置引擎（claude、codex）**：其它插件贡献的 provider（如 Team Work 的）可能随插件消失，模型 id 格式也不同。角色模板里的模型不在快照中时，回退到该引擎的默认模型。工作目录必须在项目目录内。（2026-11-28 实现） | P0 |
| F-TM-4 | **编辑成员**：SOUL 与模型保存到成员设定（角色定义），**重建会话后生效**，界面提示这一点并提供"现在重建"。插件 SDK 0.15.3 的 Agent 句柄没有改名、改模型的方法（只在插件拿不到的底层 DaemonClient 上），所以不支持直接修改运行中会话的模型。 | P1 |
| F-TM-5 | **归档成员**：二次确认；运行中时按钮变为"中断并归档"；归档后解除角色绑定（已实现）。 | P0 |
| F-TM-6 | **重建会话**：成员的会话失效时，用成员定义新建一个会话并自动重新绑定。 | P1 |
| F-TM-7 | **复制成员**：以选中成员的定义为初值打开新建表单，名称加"副本"。 | P1 |
| F-TM-8 | **筛选与搜索**：按状态、引擎、模型、角色筛选；搜索名称、角色、目录、模型。 | P1 |
| F-TM-9 | **检查器**：身份（名称、角色、引擎模型、目录、会话 ID）、SOUL、用量、技能（`agent.commands()`，P1）；底部操作：打开会话、复制、归档。 | P0 |
| F-TM-10 | **范围强制**（取代 F-AGT-17）：插件只列出、绑定、驱动本项目成员。`project.bind_role` 拒绝非成员；`project.check_bindings` 对旧的非成员绑定报"不是本项目的团队成员"并阻止启动运行；`agent.open.before` 不给非成员注入工具。**已实现，72 个单测通过，待重载生效。** | P0 |
| F-TM-11 | **窄屏**：单列卡片；检查器全屏，有返回。 | P0 |
| ~~F-TM-12~~ | ~~从已有会话导入为成员~~：**不提供**（2026-11-27 用户确认）。每个角色都新建成员，原有会话的上下文不带过来；已有会话继续作为临时会话留在 Paseo 里，插件不碰。 | — |
| F-TEAM-8 | 复制角色、删除角色、新增自定义角色。 | P1 |

### 4.2 工作流编排（对应原型"编排"视图）

编排画布定义一个**团队模板**：节点是 Agent（带角色），边是"汇报给"（下游 → 上游）。运行时汇报沿边向上送，派发沿边向下送；上游节点决定派什么给谁（见 3.3）。每个节点还声明它通常负责的阶段，作为上游派发时的剧本。

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-ORCH-1 | 画布：从左侧"Agent 库"把 Agent 拖到画布成为节点；节点可拖动、删除；缩放、自动布局。 | P0 |
| F-ORCH-2 | 连线：从下游节点拖到上游节点建立"汇报给"边；一个节点只能有一个上游；实时环检测和最大层级校验（默认 5 层）。 | P0 |
| F-ORCH-3 | 节点属性：角色定义、模型、人格预设、汇报给、可委派给、技能、token 预算、运行状态；在右侧属性面板编辑。 | P0 |
| F-ORCH-4 | 阶段分配：每个节点声明它通常负责哪些阶段（如 iOS 节点负责"iOS 开发"和"修复 iOS bug"）；上游派发时据此生成建议，不强制。 | P0 |
| F-ORCH-4a | 根节点：模板必须恰好有一个根（通常是项目 Agent），根向用户汇报；人工门禁挂在"向用户汇报"这一步上。单层模板（根为空、所有节点直接汇报给用户）走托管编排。 | P0 |
| F-ORCH-5 | 模板：内置"研发团队"（本 PRD 3.3 的流水线）和"内容团队"（原型示例）；可把当前画布另存为模板；模板随项目保存在 `.team-workflow/templates/`。 | P0 |
| F-ORCH-6 | 校验：无环、恰好一个根或全部为根、层级不超限、每个阶段至少有一个节点声明负责、每个节点绑定了存在的 Agent、每个节点的技能都可用。校验不通过不能部署。 | P0 |
| F-ORCH-7 | 部署：把画布写入项目配置并成为当前流水线；已有进行中的运行不受影响，下一次运行使用新编排。 | P0 |
| F-ORCH-8 | 运行时覆盖：画布上实时显示每个节点的状态（工作中 / 空闲 / 离线）和当前阶段，与运行监控一致。 | P1 |
| F-ORCH-9 | 门禁与循环：每个阶段可设自动 / 人工确认；修复-回归循环上限（默认 5）；bug 收敛门槛（默认 P0+P1 清零）。 | P0 |
| F-ORCH-10 | 失败自动转移：节点失败时切换到备用节点一次（原型设置项），v1 作为 P2。 | P2 |

### 4.2a 技能管理（对应原型"技能库"视图）

技能有两类来源：**自建**（本机目录里的 `SKILL.md`，如 `~/.claude/skills/<name>/`、项目 `.claude/skills/<name>/`）和 **Paseo / provider 自带**（会话实际加载的内置命令与技能，由 `agent.commands()` 报告）。

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-SKILL-1 | 技能列表：名称、描述、来源（内置 / 插件 / 工作区 / 自建）、版本、依赖工具、使用它的 Agent、启用状态；按来源筛选和搜索。 | P0 |
| F-SKILL-2 | 来源发现：扫描本机技能目录得到自建技能；对每个 Agent 调 `agent.commands()` 得到它实际加载的技能和命令，合并去重。 | P0 |
| F-SKILL-3 | 技能详情：打开 `SKILL.md`、允许调用的工具（权限边界）、使用者列表；"在 Agent 中试跑"向选定 Agent 发送该技能的调用。 | P1 |
| F-SKILL-4 | 新建 / 编辑自建技能：在插件内创建技能目录和 `SKILL.md` 模板，编辑保存；删除需确认。 | P1 |
| F-SKILL-5 | 按角色分配：角色记录里的技能列表作为该角色 Agent 的建议技能；创建 Agent 时把技能目录写入它的工作区（项目级 `.claude/skills/`）或在 SOUL 中声明。 | P1 |
| F-SKILL-6 | 启停：自建技能可停用（移出扫描目录或加标记），内置技能只能显示不能停。 | P2 |
| F-SKILL-7 | 依赖缺失提示：技能声明的工具或依赖在本机不可用时标红（原型"缺少 Playwright 依赖"）。 | P2 |

### 4.3 运行与流转（核心引擎）

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-RUN-1 | 新建需求：标题 + 描述 + 可选附件；生成 slug 和 runId；创建 `requirements/features/<slug>/`。 | P0 |
| F-RUN-2 | 任务派发：上游 Agent 调用 `workflow_assign` 后，插件向下游 Agent 发送结构化任务提示（任务、输入产物路径、输出要求、汇报方式）。运行开始时插件把需求交给根节点。 | P0 |
| F-RUN-3 | 任务完成判定：主路径是 Agent 调用 `workflow_report`；兜底是 `agent.turn.after` 后发现回合结束但没有汇报，向该 Agent 补发一次"请用 workflow_report 汇报"，仍无汇报则标记"等待确认"并提醒用户。 | P0 |
| F-RUN-4 | 并行：上游一次派多个任务即并行；插件把"汇报齐了"的判断信息（已汇报 / 未汇报列表）随每次汇报提示给上游。 | P0 |
| F-RUN-5 | 人工门禁：阶段完成后暂停，界面上出现"确认 / 打回并附意见"。打回时把意见发回该 Agent 重做。 | P0 |
| F-RUN-6 | bug 流转：测试 Agent 通过 `workflow_report_bugs` 提交结构化 bug；插件合并、判门槛，把按端分组的清单随汇报送给上游，上游派修复任务；开发 Agent 用 `workflow_update_bug` 标记 fixed；回归时测试 Agent 标记 verified / reopen。门槛通过时插件直接把运行标为完成并通知根节点与用户。 | P0 |
| F-RUN-7 | 暂停 / 继续 / 中止运行；中止不会归档角色 Agent。 | P0 |
| F-RUN-8 | 状态持久化：每次状态变化写 `runs/<runId>.json` 和追加 `events/<runId>.jsonl`；插件启动时恢复所有未完成运行，对"运行中"阶段重新订阅对应 Agent。 | P0 |
| F-RUN-9 | 提问：`workflow_ask` 把问题送给上游 Agent，答案回传给提问者；根节点的提问显示给用户。 | P1 |
| F-RUN-10 | 阶段超时（默认 30 分钟无 turn 结束）提醒用户，不自动中止。 | P1 |
| F-RUN-11 | 预算：每次运行的累计 token / 成本（来自 `lastUsage`）超过阈值时告警；可配置超限自动暂停。 | P1 |
| F-RUN-12 | 重跑某个阶段或从某阶段起重跑下游。 | P1 |
| F-RUN-13 | 同一项目同时跑多个需求；同一角色 Agent 被多个运行占用时按队列串行。（1.0 起提升为 P0，见 4.7 F-FLOW-9） | P0 |

### 4.4 Agent 侧工具（插件通过 `agent.open.before` 注入）

只注入给带 `team-workflow/project` 标签的 Agent。上游专用工具只注入给有下游的节点。

| 工具名 | 谁用 | 用途 | 输入 |
| --- | --- | --- | --- |
| `workflow_get_context` | 所有节点 | 读取当前任务说明、输入产物、项目约定、自己的上下游 | `{}` |
| `workflow_report` | 所有节点 | 向上游汇报：任务完成或阶段性结果，附产物路径和摘要。根节点的汇报送给用户。 | `{ taskId, summary, artifacts[], status: "done" \| "partial" }` |
| `workflow_assign` | 有下游的节点 | 向一个或多个下游派任务；插件校验对象是自己的下游且已绑定 Agent，生成 taskId，发送任务提示 | `{ tasks: [{ toRole, title, instructions, inputs[], stageId? }] }` |
| `workflow_list_tasks` | 有下游的节点 | 查看自己派出的任务状态（待办 / 进行中 / 已汇报），用于判断"汇报齐了" | `{}` |
| `workflow_report_bugs` | 测试节点 | 提交 bug 清单（覆盖式）；插件合并、判门槛、按端分组后随汇报送给上游 | `{ bugs: [{ id?, title, severity, platform, steps, expected, actual, evidence? }] }` |
| `workflow_update_bug` | 研发 / 测试节点 | 更新单个 bug 状态 | `{ id, status, note? }` |
| `workflow_ask` | 所有节点 | 向上游提问，不结束当前任务；根节点的提问送给用户 | `{ question }` |
| `workflow_block` | 所有节点 | 声明阻塞，需要人工 | `{ reason }` |
| `workflow_answer` | 有下游的节点 | 回答下游用 `workflow_ask` 提的问题，插件转给提问者（0.9 新增） | `{ questionId?, answer }` |

`workflow_report` 取代 0.2 版的 `workflow_complete_stage`。插件收到汇报后：记录任务完成 → 若该任务挂了人工门禁则等用户确认 → 把汇报内容和"按剧本下一步建议"作为提示发给上游 Agent。上游调用 `workflow_assign` 派发，插件再把任务提示发给下游。

### 4.5 界面（对应原型五个视图 + 检查器）

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-UI-1 | 侧栏头部项"Team Workflow"，点开插件 Screen；Screen 内左侧导航分三组：成员（团队、编排）、资源（技能库、工具权限）、运行时（需求、Bug、运行监控、设置），加"项目"切换（对应原型 `sidebar`）。 | P0 |
| F-UI-2 | 团队视图：按 4.1b 的 Agent 管理实现（分组、筛选、搜索、卡片 / 列表、检查器、新建）。 | P0 |
| F-UI-3 | 编排视图：左侧 Agent 库 + 可拖拽连线的画布 + 右侧节点属性 + 底部状态条（节点数、委派边数、最大深度、环检测）+ 顶部模板 / 校验 / 部署。 | P0 |
| F-UI-4 | 需求视图：需求列表（状态、当前阶段、轮次、耗时）+ 新建需求表单 + 详情页（产物列表，可打开文件、人工门禁按钮）。 | P0 |
| F-UI-5 | Bug 视图：按端分列的看板（open / fixed / verified），点击看详情。 | P0 |
| F-UI-6 | 运行监控：进行中运行的执行流（对应原型 `.dag`）、实时事件（`events/*.jsonl` 订阅）、预算条、历史运行列表。 | P0 |
| F-UI-7 | 设置：运行时（循环上限、并发、超时）、预算与告警、安全（外部写操作需确认、工具白名单）。用 `defineSettings` 持久化。 | P0 |
| F-UI-8 | 每个角色工作区的"工作流"面板（`addWorkspacePanel`）：显示该角色当前阶段、任务说明、产物、待修 bug。 | P1 |
| F-UI-9 | 工作区头部按钮"工作流"打开上述面板；工作区行徽标显示当前阶段名。 | P1 |
| F-UI-10 | Agent 时间线卡片：阶段派发卡（任务 + 输入）、bug 清单卡、阶段完成卡（`timeline.append`，同 id 更新）。 | P1 |
| F-UI-11 | Command Center：`新建需求`、`打开 Team Workflow`、`暂停/继续当前运行`；斜杠命令 `/wf start <需求>`、`/wf status`、`/wf approve`。 | P1 |
| F-UI-12 | 移动端兼容：全部 React Native 原语，`layout.compact` 下单列布局。 | P1 |
| F-UI-13 | 技能库视图：统计卡（总数、已启用、未被使用、依赖缺失）+ 来源筛选 + 表格 + 详情检查器（见 4.2a）。 | P0 |

### 4.6 视觉对齐

原型 CSS 变量与 Paseo 主题 token 一一对应：`--surface0..4` → `theme.colors.surface0..`，`--fg` → `foreground`，`--fg-muted` → `foregroundMuted`，`--accent` → `accent`，`--success/--danger/--warning` → 对应语义色。插件内不写死颜色，全部走 `theme.colors`，以兼容浅色主题。

### 4.7 流程规划与工作节点（CR-002，1.0 草案，待确认）

软件开发只是一种流程。项目里还可以规划其它工作流程，每条流程由**工作节点**组成，节点可以由 Agent 角色执行，也可以由人执行。一个项目可以有多条流程，并且可以同时运行多个。

概念：

- **流程**：有名称、说明，由工作节点和节点间的依赖组成（有向无环）。项目的流程保存在 `.team-workflow/flows/<id>.json`，可以提交 git。
- **工作节点**：一步工作。写明执行者、要做什么、输入、产出、完成标准、完成后是否需要人工确认。
  - **Agent 节点**：由某个角色的团队成员执行。插件把节点任务发给该成员，成员用 `workflow_report` 汇报完成。
  - **人工节点**：由人执行，例如"UI/UX 确认""上线审批"。插件在界面上列出待办，用户点「完成」或「打回」。
- **依赖**：节点在所有上游节点完成后开始；没有上游的节点在运行开始时就开始；能并行的节点并行。
- **打回**：人工节点（或开了人工确认的 Agent 节点）被打回时，指定退回到哪个上游节点，附意见重做；该节点到当前节点之间的节点重置。同一节点被打回超过上限（默认 3 次）转"需人工介入"。
- **流程运行**：从某条流程启动，填标题和描述；运行有自己的产物目录 `requirements/features/<slug>/`。
- 现有的"软件开发"流程（项目负责人派发、剧本、bug 循环）保留为一种特殊流程：在流程页显示为内置的「软件开发」，节点由项目负责人动态派发，不在流程页编辑，剧本仍在编排页维护。

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-FLOW-1 | 「流程」页面：左侧流程列表（内置模板与项目流程），中间流程画布（节点从左到右按依赖排列），右侧节点属性；顶部新建流程、从模板新建、校验、保存。 | P0 |
| F-FLOW-2 | 工作节点：新建、删除、拖动；从上游拖线（或点选）到下游建立依赖；节点属性包括名称、执行者（Agent 角色 / 人）、任务说明、输入（文件路径或上游节点的产出）、产出（期望产物路径）、完成标准、完成后人工确认、超时分钟数、打回可退回的节点。 | P0 |
| F-FLOW-3 | 校验：无环；至少一个起始节点；Agent 节点的角色在团队里存在（没有成员只提醒）；人工节点有说明；打回目标必须是上游节点。校验不通过不能保存为可运行状态。 | P0 |
| F-FLOW-4 | 内置模板「需求变更流程」：登记需求（人）→ 写 PRD（需求角色）→ UI/UX 设计（UI/UX 角色）→ UI/UX 确认（人，可打回到写 PRD 或 UI/UX 设计）→ 开发（启动时选开发角色）→ 验证（测试角色）→ 上线确认（人）。本工程自己的变更就走这条流程。 | P0 |
| F-FLOW-5 | 启动运行：需求视图新建需求时先选流程（软件开发 / 需求变更 / 项目自定义流程）；Agent 节点按依赖自动派发给对应成员，任务提示里带上游节点的产出路径。 | P0 |
| F-FLOW-6 | 人工待办：人工节点开始时出现在需求视图「待我处理」列表、运行详情和侧栏数量里；用户点「完成」（可附说明和产物路径）或「打回」（选退回节点、写意见）。 | P0 |
| F-FLOW-7 | 运行跟踪：运行详情显示流程画布，节点按状态着色（未开始 / 进行中 / 待确认 / 完成 / 打回 / 阻塞），点节点看任务、汇报、产物；运行监控视图同样显示。 | P0 |
| F-FLOW-8 | 另存为模板：把项目流程存为模板；模板不带成员绑定。 | P1 |
| F-FLOW-9 | 并行运行：一个项目可以同时有多个进行中的运行（不同流程或同一流程）。同一成员一次只做一个任务，后到的任务排队，前一个汇报后自动发出；界面显示排队情况。 | P0 |
| F-FLOW-10 | 兜底沿用 M2：成员回合结束没汇报时提醒，超时告警，用量按运行和角色累计并受预算约束；人工节点超时只提醒，不自动处理。 | P0 |
| F-FLOW-11 | `/wf start` 增加流程参数：`/wf start [流程名] <需求>`；不写流程名时用项目默认流程（设置里可选）。 | P1 |

验收：

1. 在示例项目从内置模板建一条「需求变更流程」，校验通过并保存。
2. 用它启动一个需求：写 PRD 节点派给需求成员；汇报后 UI/UX 设计节点派给 UI/UX 成员；之后「UI/UX 确认」出现在待我处理；打回到写 PRD 时，需求成员收到带意见的任务，UI/UX 设计节点重置。
3. 同时再启动一个软件开发运行，两个运行都在跑；同一成员收到第二个任务时显示排队，前一个汇报后自动收到。
4. 新建一条自定义流程（3 个节点，含一个人工节点）并跑通。

数据结构增量：

```ts
interface FlowDef { id: string; name: string; description: string; builtin?: boolean;
                    nodes: WorkNode[]; layout: Record<string, { x: number; y: number }>; maxRejects: number }
interface WorkNode { id: string; name: string;
                     executor: { type: "agent"; role: string } | { type: "human"; who?: string };
                     instructions: string; inputs: string[]; outputs: string[]; doneCriteria: string;
                     dependsOn: string[]; approval: "auto" | "human"; timeoutMin?: number; rejectTo: string[] }
// Run 增加 flowId；mode 增加 "flow"；nodes: Record<nodeId, { status, attempts, report?, rejectedBy?, feedback? }>
// Task 增加 status "queued"
```

### 4.8 版本检查与在线更新（CR-003）

仓库在 GitHub `yekong800/team-workflow`，以 `vX.Y.Z` tag 作为发布版本。

| 编号 | 需求 | 优先级 |
| --- | --- | --- |
| F-UPD-1 | 当前版本：读插件 `package.json` 的 `version`，界面显示 `vX.Y.Z`；安装来源取 `paseo plugin ls --json`（git：GitHub 发布 / directory：本地目录（开发） / npm / 未知），有提交号时显示前 7 位。 | P0 |
| F-UPD-2 | 检查新版本：先 `git ls-remote --tags https://github.com/yekong800/team-workflow.git`，失败或没有 `vX.Y.Z` tag 时再用 GitHub API `/repos/yekong800/team-workflow/tags`；取语义版本最大的 tag 作为最新发布。启动 30 秒后检查一次，之后每 6 小时自动检查；「检查更新」立即刷新。连不上 GitHub 时给出原因，保留上次结果。 | P0 |
| F-UPD-3 | 更新说明：有新版本时取发布 tag 里的 `CHANGELOG.md`，列出当前版本之后到最新版本的章节；没有说明时写「这个版本没有附更新说明」。 | P0 |
| F-UPD-4 | 顶栏版本胶囊：主界面顶栏右侧常驻；平时显示 `vX.Y.Z`，有新版本时高亮显示 `新版本 vX.Y.Z`，更新中显示 `更新中 → vX.Y.Z` 并带进度指示；窄屏同样显示。点击进入「版本与更新」页。 | P0 |
| F-UPD-5 | 「版本与更新」页：不是左侧导航项；顶部「返回」+ 标题。显示当前版本、安装来源、最新发布、上次检查时间、「检查更新」按钮；有新版本时显示版本号和更新说明及「更新到 vX.Y.Z」；已是最新时显示「已是最新版本（vX.Y.Z）。每 6 小时自动检查一次。」 | P0 |
| F-UPD-6 | 在线更新：仅当安装来源是 git 且 remote 指向 `github.com/yekong800/team-workflow` 时提供。点「更新到 vX.Y.Z」后先显示确认与影响说明（插件重启约 1–2 分钟，期间不派发、不监控运行；已打开会话下次空闲时重开；项目配置、成员绑定、运行状态和事件保留），确认后执行 `paseo plugin update team-workflow --ref vX.Y.Z --json`（后台，不阻塞 daemon）。进行中每 3 秒刷新一次状态；完成（当前版本等于目标）显示成功，退出码非 0 或超过 15 分钟显示失败原因和日志最后几行。结果保留 24 小时。 | P0 |
| F-UPD-7 | 不能在线更新时（本地目录安装、非发布仓库、找不到 paseo 命令、来源未知）：仍显示新版本和更新说明，但不显示可执行的更新按钮，改为说明原因和如何改为从 GitHub 安装。 | P0 |
| F-UPD-8 | RPC：`version.state`（输入 `{ refresh?: boolean }`，输出当前版本、安装信息、最新发布与说明、是否有新版本、检查时间与错误、能否更新及原因、最近一次更新记录）；`version.update`（输入 `{ tag }`，输出 `{ ok: true }`，参数和状态校验不通过时报错）。 | P0 |

验收：

1. 从 GitHub 仓库安装的副本，GitHub 有更高 tag 时顶栏显示「新版本 vX.Y.Z」，点开能看到更新说明；确认更新后插件重启，版本变成新 tag，显示更新成功；项目、成员绑定、运行状态保留。
2. 本地目录安装时同样能看到新版本和说明，但显示不能在线更新及原因；「检查更新」可用。
3. 断网或 GitHub 不可达时显示连不上的原因，不崩溃；已是最高版本时显示已是最新版本。
4. 单元测试覆盖：tag 解析（含 annotated tag）、语义版本比较、更新说明截取、安装来源识别、更新状态机（运行中 / 成功 / 失败 / 超时）。

---

## 5. 关键交互流程（详细）

### 5.1 初始化项目与组建团队

1. Screen 首页没有项目时显示"初始化项目"。
2. 选择根目录（从 `paseo.projects.list()` 选，或手输路径，由服务端 RPC 校验存在）。
3. 扫描子目录，提示映射：`ios`/`iOS`/`*.xcodeproj` 上级 → ios；`android`/`build.gradle` → android；`server`/`backend`/`web-service`/`api` → backend；`requirements`/`docs`/`design` → requirements。用户可改。
4. 写 `project.json`，生成角色记录（此时角色未绑定 Agent）。
5. 进入团队视图：列表里只有本项目的团队成员，初始为空。顶部列出没有成员的角色，逐个点"新建成员"，表单带入该角色的 SOUL、模块目录和默认模型，创建后自动绑定。
6. 所有启用阶段涉及的角色都绑定了 Agent 后，需求视图的"新建需求"才可用；否则提示缺哪些角色。

### 5.2 启动一个需求

1. "新建需求"表单：标题、描述（多行）、附件。
2. 插件创建 run，向根节点（项目 Agent）发送：

   ```
   [Team Workflow · 新需求 · run_xxx]
   需求：<标题>
   描述：<描述>
   产物目录：requirements/features/<slug>/
   你的下游：需求(pm)、UI/UX(design)、测试(qa)、后端(backend)、iOS(ios)、Android(android)、HarmonyOS(harmony)
   剧本：需求澄清 → (设计 ‖ 用例 ‖ 接口约定) → 各端开发 → 集成测试 → 修复 / 回归循环
   请用 workflow_assign 派发第一步；用 workflow_list_tasks 查看进度；全部完成后用 workflow_report 向用户汇报。
   ```

3. 项目 Agent 调 `workflow_assign({ tasks: [{ toRole: "pm", title: "需求澄清与 PRD", ... }] })`。插件校验后向需求 Agent 发任务提示。
4. 需求 Agent 写完 PRD，调 `workflow_report`。该任务带人工门禁，插件把阶段置为"待确认"，界面出现 PRD 预览和确认 / 打回。
5. 用户确认后，插件把汇报发给项目 Agent："需求 Agent 已完成『需求澄清与 PRD』，产物 PRD.md，摘要 …。按剧本下一步通常是并行派发设计、用例、接口约定。"
6. 项目 Agent 派发三个任务。

### 5.3 开发与自测

三个任务都汇报后，项目 Agent 给各端研发 Agent 派开发任务。插件生成的任务提示包含：PRD 路径、设计说明路径、接口约定路径、测试用例路径、该端负责范围、完成标准（编译通过、单元测试通过）、汇报方式（`workflow_report`）。

### 5.4 测试与 bug 循环

1. 各端汇报齐，项目 Agent 派测试 Agent 做集成测试。
2. 测试 Agent 调 `workflow_report_bugs` 再 `workflow_report`。插件合并 bug、写 `bug-list.*`、判门槛：
   - 通过 → run 完成，通知项目 Agent 和用户。
   - 不通过 → 轮次 +1，把按端分组的 bug 随汇报发给项目 Agent："iOS 3 条（P0 ×1）、Android 1 条；按剧本下一步是派修复。"
3. 项目 Agent 给有 bug 的端派修复任务；开发 Agent 修一个标一个 `workflow_update_bug(fixed)`，全部修完 `workflow_report`。
4. 修复汇报齐，项目 Agent 派回归；测试 Agent 再次 `workflow_report_bugs`。
5. 回到 2。轮次超过上限时插件不再把汇报发给项目 Agent，而是把 run 置为"需人工介入"并提示用户。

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
type Platform = string; // 自由字符串，如 ios / android / harmony / backend / realtime / admin / design / requirements
type StageStatus = "pending" | "running" | "awaiting_approval" | "done" | "failed" | "blocked" | "skipped";
type RunStatus = "running" | "paused" | "completed" | "needs_human" | "aborted";

interface ProjectConfig {
  id: string; rootPath: string;
  modules: Record<string, { dir: string; workspaceId?: string }>;
  roles: Record<string, { name: string; module: string; platform: string; provider: string; modeId?: string;
                          soul: string; agentId?: string; reportsTo?: string;   // 汇报给哪个角色；无则向用户汇报
                          budget?: { tokens?: number; costUsd?: number } }>;
  pipeline: { stages: StageDef[]; maxLoops: number; gate: { severities: Severity[] } };
}
interface StageDef { id: string; name: string; role: string; dependsOn: string[];
                     approval: "auto" | "human"; enabled: boolean; promptTemplate?: string; timeoutMin?: number }
interface Task { id: string; fromRole: string; toRole: string; title: string; instructions: string; inputs: string[];
                 stageId?: string; gate: "auto" | "human";
                 status: "assigned" | "awaiting_approval" | "done" | "blocked"; report?: { summary: string; artifacts: string[] } }
interface Run { id: string; featureSlug: string; title: string; status: RunStatus; loop: number;
                mode: "lead" | "managed"; tasks: Task[];
                stages: Record<string, { status: StageStatus; startedAt?: string; endedAt?: string;
                                         artifacts: string[]; summary?: string; agentId?: string }>;
                bugs: Bug[]; usage: { tokens: number; costUsd: number }; createdAt: string; updatedAt: string }
interface Bug { id: string; title: string; severity: Severity; platform: Platform;
                status: "open" | "fixed" | "verified" | "reopened" | "wontfix";
                steps: string; expected: string; actual: string; evidence?: string; loop: number; history: {...}[] }
```

---

## 8. 验收标准（v1）

1. 在一个含 `ios/ android/ web-service/ requirements/` 的示例项目上完成初始化；团队视图只显示本项目成员，Paseo 里的临时会话不出现；为各角色新建成员后，它们出现在列表并带角色标记；尝试把临时会话绑定到角色被拒绝。
2. 输入一条需求，pm Agent 产出 PRD，界面出现确认按钮；确认后 design/qa/backend 三个 Agent 同时开始工作。
3. 三端开发完成后 qa 自动开始测试并提交 bug；bug 看板按端显示；对应开发 Agent 收到修复任务。
4. 修复后 qa 回归，P0/P1 清零时运行标记完成；人为制造反复失败时在第 5 轮后进入"需人工介入"。
5. 运行中 `paseo plugin reload team-workflow`，运行状态与阶段不丢，Agent 继续可用。
6. 手机端（或窄窗口）打开 Screen 能看团队、需求列表、bug 看板，不报错。
7. 编排视图：从 Agent 库拖入 7 个 Agent，按 Jinyun-app 的结构连线并分配阶段，校验通过后部署；画一个环时校验失败并指出环。
8. 技能库：列出本机自建技能和各 Agent 实际加载的技能，来源筛选正确；新建一个自建技能后能在列表里看到并打开 `SKILL.md`。
9. `npm run typecheck` 通过，DOM 审计无命中。

---

## 9. 风险与开放问题

| 风险 | 应对 |
| --- | --- |
| Agent 不按约定调用 `workflow_complete_stage` | 提示词里反复强调；`agent.turn.after` 后检查产物作为兜底；超时提醒人工。 |
| 测试 Agent 没有可用的真机/模拟器 | v1 把"测试"定义为按用例执行它能执行的（静态走查、单元测试、接口测试、浏览器测试），能力取决于角色配置；PRD 明确说明。 |
| 同一角色 Agent 被多个运行抢占 | 1.0 起允许并行运行；同一成员一次只做一个任务，其余排队（F-FLOW-9）。 |
| daemon 0.15 对 `metadata` 支持不确定 | 插件自己的 JSON 文件是唯一真源；labels 只用于查找；metadata 作为可选增强，运行时探测。 |
| 原型的"技能库""记忆"视图在 Paseo 中没有对应数据源 | 降为 P2；界面保留入口但显示"即将支持"。 |

已决定（2026-11-13）：

1. 角色默认 provider/model 取插件设置里的默认模型，新建 Agent 时可改。
2. `project.json` 提交 git；`runs/`、`events/` 默认写入 `.team-workflow/.gitignore`（设置可关）。
3. 默认只开 PRD 门禁，其它阶段在流水线视图切换。
4. ~~团队视图展示本机全部 Agent~~ 已由第 9 条取代（2026-11-27）：团队只含用户自定义创建的成员。

待确认（2026-11-14，来自用户补充的三块能力）：

5. ~~画布边的语义~~ 已确认：边是"汇报给"。下游做完向上游汇报，上游（项目 Agent）决定并向下派任务。已按此改写 3.3、4.2、4.4、5.2–5.4。
6. ~~技能的"自建"目录范围~~ 已按默认值实现（2026-12-03，用户要求把后续任务全部做完）：扫描 `~/.claude/skills`、`~/.codex/skills`、`~/.agents/skills`（本机级，**只读**：这台机器的账号由多人共用，改动会影响所有人的会话），以及项目 `.claude/skills` 和每个模块目录的 `.claude/skills`（可新建、编辑、停用、删除）；provider 自带和插件提供的技能通过成员会话的 `commands()` 读取。公司另有技能目录时再加一个来源即可。
7. ~~编辑 Paseo 自带 Agent 的模型~~ 已不适用：团队里只有用户自建的成员，成员的模型可以改（F-TM-4）。
8. ~~共用 daemon 上别人的 Agent~~ 已被第 9 条取代：团队视图不再列出临时会话，插件只操作本项目成员（F-TM-10）。
9. **团队只含用户自定义创建的成员（2026-11-27 已确认）。** 已有的长期会话不能导入为成员（同日确认）：每个角色都新建成员，原会话的上下文不带过来。

10. **实现中的取舍（2026-12-03，M2–M5）**，与上文描述不完全一致的地方：
    - 提问闭环：上游用新工具 `workflow_answer` 回答，插件把回答转给提问者（4.4 工具表新增，只给有下游的角色）；问用户的问题和上游两次没答的问题，用户在需求视图或成员的「工作流」面板里回答。
    - F-RUN-3 兜底：提醒一次，第二次仍不汇报转"待确认"；项目负责人停下不派也不汇报时提醒一次，第二次转"需人工介入"。插件重载后不知道回合开始时间的那一回合不提醒，由超时看门狗兜底。
    - F-RUN-7 / F-RUN-11：暂停、中止和超预算暂停会停止在办成员的当前回合（SDK 没有给插件的取消接口，用会话 `reload()` 中断）；继续时给在办成员发"继续"提示。
    - F-ORCH-1 / F-ORCH-2：加节点和连线用点选（点 Agent 库条目加入；在节点属性里点「在画布上点选上游」再点目标节点，或直接选汇报对象），节点拖动、画布平移和缩放用手势，这样在触屏上也能用。
    - F-ORCH-6：节点还没有成员只作提醒、不阻止部署——新角色只能在部署后到团队视图为它新建成员。
    - F-ORCH-7：有进行中（含暂停、需人工介入）的运行时不能部署。运行读取的是项目当前配置，中途换团队会让同一次运行混用两套编排。
    - F-UI-9：Paseo 0.15 插件接口没有工作区行徽标，当前阶段名显示在成员所在工作区的头部按钮文字上。
    - F-SKILL-5：角色的技能列表写进新成员的系统提示；另提供"复制到角色目录"，把技能放进该角色模块的 `.claude/skills/`，让会话直接加载。

11. **CR-002（2026-12-04）用户已定**：先做内置「需求变更流程」模板；工作节点可以由 Agent 或人执行；一个项目可以有多条流程并且并行运行；流程规划用新的「流程」页面，「编排」继续管团队汇报关系。PRD 1.0 的 4.7 是据此写的草案，等 UI/UX 确认。

12. **CR-003（2026-12-16）版本检查与在线更新**：新增 4.8（F-UPD-1~8）。发布版本用 GitHub tag `vX.Y.Z`，更新说明取 tag 里的 `CHANGELOG.md`；在线更新与 ai-bot 相同，仅对从 GitHub 发布仓库安装的副本开放，本地目录安装只提示新版本和原因。界面沿用 ai-bot「版本与更新」的顶栏胶囊 + 独立页面。
