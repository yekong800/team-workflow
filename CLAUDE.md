# Team Workflow 工程规范

本目录是规范化工程。Paseo 里任何会话（包括新建的会话）接到新增或修改功能的要求，都按下面的顺序办，不能跳步直接改代码。

## 变更流程

1. **登记**：在 `docs/CHANGE_REQUESTS.md` 新增一条变更单（CR-编号），写清原话、提出时间、提出的会话，状态「待写 PRD」。
2. **同步 PRD**：改 `docs/PRD.md` 对应章节（功能编号、验收标准），PRD 版本号加 0.1，在第 9 节或变更单里写明改了什么。需求含糊时把问题写进变更单「待确认」，向用户提问，不要猜。状态改为「待确认 UI/UX」。
3. **UI/UX 确认**：涉及界面的，先更新设计说明（`docs/ui-*.md`）和可点击原型（`docs/*prototype*.html`），给用户看；用户明确确认后状态改为「已确认」。不涉及界面的，用户确认 PRD 改动即可。
4. **改代码**：只实现已确认的内容。完成后跑 `npm run typecheck && npm test && npm run audit`，在 `docs/DEVELOPMENT_PLAN.md` 第 7 节写进度记录，变更单状态改为「已完成」并注明版本。
5. **上线**：重载插件前先确认共用 daemon 上没有其它 Agent 在工作（见下）。

用户说"先改代码再补文档"或明确跳过某一步时可以照办，但要在变更单里注明。

## 目录

- `docs/PRD.md` 需求；`docs/DEVELOPMENT_PLAN.md` 计划与进度记录；`docs/CHANGE_REQUESTS.md` 变更单；`docs/ui-*.md`、`docs/*prototype*.html` 设计与原型。
- `plugin/` 插件源码（`shared/` 纯逻辑、`server/` 服务端、`client/` React Native 界面）。
- `examples/demo-app/` 集成测试用的示例项目。

## 本机共用环境

- daemon 由多人共用：不要重启 daemon；`paseo plugin reload team-workflow` 前确认没有其它 Agent 在运行，有人在用就等空闲再重载。
- 只停自己启动的辅助进程，按 PID 停，不用 pkill 模式匹配。
- 不读、不转述别人的会话内容、Bot 配置和凭证。
- 提交和推送 git 只在用户要求时做。
- 发版：版本号是 `plugin/package.json` 的 `version`；发布 = 在 GitHub `yekong800/team-workflow` 打 tag `vX.Y.Z` 并推送 main 和 tag。发版前在根目录 `CHANGELOG.md` 顶部加一节 `## vX.Y.Z · 日期`，插件的「版本与更新」页从 tag 里的这份文件读更新说明。
- 远端只有 GitHub：`origin` = `git@github.com:yekong800/team-workflow.git`（2026-12-16 起不再用 Codeup）。本仓库 `core.sshCommand` 已配 `~/.ssh/id_ed25519_github_yekong800`；这台机器上 HTTPS 推送不可用。
