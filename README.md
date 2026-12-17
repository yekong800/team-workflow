# Team Workflow

一个 Paseo 插件：把多端产品的研发流程做成在 Paseo 里可启动、自动流转、看得见、可干预的团队协作流水线。

一个项目根目录下的需求、iOS、Android、后台等子目录各有自己的角色，每个角色由你在插件里新建的一个长期会话（团队成员）担任。默认团队有一位项目负责人，其余角色向它汇报：负责人拆任务、派给下游，成员做完用工具汇报，插件负责送达、记账、人工门禁、bug 合并和修复回归循环。

当前版本 0.1.0。

## 功能

- **团队**：新建、复制、重建成员；按汇报关系查看；检查器里改模型和 SOUL、看用量和技能。只操作你在插件里建的成员，Paseo 里的其它会话不会被列出、绑定或发消息。
- **流转**：项目负责人派发（`workflow_assign`），成员汇报（`workflow_report`）、提问与回答（`workflow_ask` / `workflow_answer`）、提交 bug（`workflow_report_bugs`）；PRD 等阶段可设人工确认；bug 按端派修复，回归直到 P0/P1 清零或达到循环上限。所有角色都直接向你汇报时，插件按阶段依赖自动派发（托管模式）。
- **兜底**：成员回合结束没汇报时提醒一次，再不汇报转人工确认；任务太久没动静告警；插件启动时检查在办任务的成员是否还在；用量按运行和角色累计，可设预算、超出时暂停；暂停或中止会停止成员正在跑的回合。
- **编排**：画布上拖节点、连汇报线、分配阶段和门禁；内置「研发团队」「内容团队」模板，可另存；校验后部署。
- **技能库**：本机和项目里的技能、成员会话实际加载的技能；按角色分配或复制到角色目录。本机级技能目录只读。
- **Paseo 集成**：成员工作区和会话里的「工作流」面板与头部按钮、时间线里的任务 / 汇报 / bug 卡片、`/wf` 斜杠命令、Command Center 项。
- **界面**：项目、团队、编排、流水线、技能库、需求、Bug、运行监控、设置；窄屏可用。

## 环境要求

- Paseo 0.15.0 或更高版本（daemon 开启插件）。
- Node.js 与 npm（安装依赖、开发时使用）。
- 至少一个 Paseo 内置引擎可用（claude 或 codex）。

## 安装

```bash
git clone git@github.com:yekong800/team-workflow.git
cd team-workflow/plugin
npm install
paseo plugin install "$PWD"
paseo plugin ls          # team-workflow 应为 running
```

之后在 Paseo 侧栏打开「Team Workflow」：

1. 「项目」里选择项目根目录，扫描子目录并初始化，生成 `.team-workflow/project.json`。
2. 「团队」里按顶部的角色缺口逐个新建成员（选引擎和模型）。
3. 「需求」里新建需求，项目负责人开始派发。需要你确认的步骤会出现在运行详情里。

示例项目在 `examples/demo-app/`。完整跑一次的脚本见 `plugin/scripts/demo-run.mjs`（会真实调用模型、消耗 token；`--dry-run` 只检查不发送）。

## 数据放在哪里

| 位置 | 内容 | 进 git |
| --- | --- | --- |
| `<项目>/.team-workflow/project.json` | 团队、汇报关系、阶段、门禁、画布布局 | 是 |
| `<项目>/.team-workflow/templates/` | 另存的团队模板 | 是 |
| `<项目>/.team-workflow/runs/`、`events/` | 运行状态与事件流 | 默认忽略 |
| `<项目>/requirements/features/<slug>/` | PRD、设计、测试用例、bug 清单等产物 | 是 |

插件或 daemon 重启后运行状态不丢失。

## 开发

```bash
cd plugin
npm run typecheck        # 类型检查
npm test                 # vitest 单测
npm run audit            # 客户端不得使用 DOM API（只用 React Native 原语）
paseo plugin reload team-workflow
paseo plugin logs team-workflow
```

注意：

- 不要重启 daemon，改完只用 `paseo plugin reload`。插件注入了会话工具，重载会让打开的会话在下次发消息前重开一次；daemon 多人共用时，等没人在跑任务再重载。
- 测试请用 `examples/demo-app`，不要在真实仓库上初始化项目。

目录：

```
plugin/
  index.server.ts / index.client.tsx   插件入口
  shared/    纯逻辑：领域模型、编排、模板、技能解析、用量等（两端共用）
  server/    状态机（engine / ledger / watch）、存储、RPC、Agent 工具、派发
  client/    React Native 界面
  scripts/   集成脚本
docs/        PRD、开发计划、变更单、设计说明与可点击原型
examples/    示例项目
```

## 变更流程

本仓库按规范化流程开发：新增或修改功能先在 `docs/CHANGE_REQUESTS.md` 登记，再改 `docs/PRD.md`，再出 UI/UX 设计并经确认，最后改代码。详见 `CLAUDE.md`。

| 文档 | 内容 |
| --- | --- |
| `docs/PRD.md` | 需求与验收标准 |
| `docs/DEVELOPMENT_PLAN.md` | 里程碑与进度记录 |
| `docs/CHANGE_REQUESTS.md` | 变更单与状态 |
| `docs/ui-*.md`、`docs/*prototype*.html` | 设计说明与可点击原型 |

## 已知限制

- 改成员的模型需要重建会话（Paseo 0.15 的插件接口不能直接改已有会话的模型）。
- 有运行在进行时不能部署新的编排。
- 界面尚未在桌面端完整走查，真实 Agent 全流程实测待做（见开发计划）。
- 只在当前 daemon 上工作，不跨主机编排。

## 许可证

暂未选择许可证。
