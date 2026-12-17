#!/usr/bin/env node
/**
 * M2 B5 · End-to-end run on examples/demo-app with real member sessions (costs tokens).
 *
 * Creates any missing team members on a cheap model, starts a requirement, then plays the user:
 * approves human gates, answers questions addressed to the user, and prints the event stream until
 * the run completes, needs a human, or times out (then it aborts the run, which stops member turns).
 *
 *   node scripts/demo-run.mjs --dry-run                      # check daemon, plugin, project, members; sends nothing
 *   node scripts/demo-run.mjs                                # full run with defaults below
 *   node scripts/demo-run.mjs --model claude/claude-haiku-5-5 --title "手机号验证码登录" --timeout-min 60
 *   node scripts/demo-run.mjs --max-loops 1                  # exercise the loop limit → needs_human path
 *
 * Exit code: 0 completed, 2 needs_human (expected with a low --max-loops), 1 anything else.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SDK = path.join(here, "..", "node_modules", "@getpaseo", "client", "dist");
const { DaemonClient } = await import(path.join(SDK, "daemon-client.js"));
const { createPaseoApi } = await import(path.join(SDK, "index.js"));

const args = parseArgs(process.argv.slice(2), {
  "project": path.resolve(here, "..", "..", "examples", "demo-app"),
  "model": "claude/co:route:deepseek:deepseek-v4.1-flash-1017",
  "title": "手机号验证码登录",
  "description": "用户输入手机号，获取 6 位短信验证码登录；60 秒内不能重发；验证码 5 分钟有效。",
  "timeout-min": "90",
  "max-loops": "",
  "url": "ws://127.0.0.1:6767/ws",
  "dry-run": false,
  "answer": "按你的判断继续，保持最小可行方案，不要扩大范围。",
});
const PLUGIN = "team-workflow";
const LABEL_PROJECT = "team-workflow/project";
const LABEL_ROLE = "team-workflow/role";

const dc = new DaemonClient({ url: args.url, clientId: `tw-demo-run-${process.pid}`, reconnect: { enabled: false } });
await dc.connect();
const api = createPaseoApi(dc);
const rpc = (method, input) => dc.invokePluginRpc(PLUGIN, method, input);
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

let exitCode = 1;
try {
  const { projects } = await rpc("project.list", {});
  const entry = projects.find((p) => path.resolve(p.rootPath) === path.resolve(args.project));
  if (!entry) throw new Error(`${args.project} 没有初始化为 Team Workflow 项目（先在项目视图初始化）`);
  let { project } = await rpc("project.get", { projectId: entry.id });
  log(`项目 ${project.name}（${project.id}），${Object.keys(project.roles).length} 个角色`);

  const { runs } = await rpc("run.list", { projectId: project.id });
  const active = runs.find((r) => r.status === "running" || r.status === "paused");
  if (active) throw new Error(`已有进行中的运行「${active.title}」（${active.id}），先在需求视图中止它`);

  // Members: keep live ones, create the rest.
  const { problems } = await rpc("project.check_bindings", { projectId: project.id });
  const missing = [...new Set(problems.map((p) => p.roleKey))];
  log(missing.length ? `需要新建成员：${missing.join("、")}（模型 ${args.model}）` : "所有角色都有可用成员");
  if (args["dry-run"]) {
    log("dry-run：不新建成员、不启动运行。");
    exitCode = 0;
  } else {
    for (const roleKey of missing) {
      const role = project.roles[roleKey];
      const dir = project.modules[role.module]?.dir;
      const handle = await api.agents.create({
        config: { provider: args.model, systemPrompt: role.soul || undefined },
        cwd: dir ? path.join(project.rootPath, dir) : project.rootPath,
        title: `${project.name} · ${role.name}`,
        labels: { [LABEL_PROJECT]: project.id, [LABEL_ROLE]: roleKey },
      });
      ({ project } = await rpc("project.bind_role", { projectId: project.id, roleKey, agentId: handle.id }));
      log(`新建成员 ${role.name} → ${handle.id}`);
    }
    if (args["max-loops"]) {
      ({ project } = await rpc("project.update_pipeline", { projectId: project.id, patch: { maxLoops: Number(args["max-loops"]) } }));
      log(`循环上限设为 ${project.pipeline.maxLoops}`);
    }

    let { run } = await rpc("run.create", { projectId: project.id, title: args.title, description: args.description });
    log(`运行 ${run.id}「${run.title}」已启动（${run.mode === "lead" ? "项目负责人派发" : "插件托管"}）`);
    const deadline = Date.now() + Number(args["timeout-min"]) * 60_000;
    let seq = -1;
    const answered = new Set();
    while (true) {
      ({ run } = await rpc("run.get", { projectId: project.id, runId: run.id }));
      const { events } = await rpc("events.list", { projectId: project.id, runId: run.id, afterSeq: seq, limit: 200 });
      for (const e of events) {
        seq = Math.max(seq, e.seq);
        log(`[${e.level}] ${e.role ? (project.roles[e.role]?.name ?? e.role) + " · " : ""}${e.message}`);
      }
      if (run.status === "completed" || run.status === "needs_human" || run.status === "aborted") break;
      if (Date.now() > deadline) {
        log(`超时 ${args["timeout-min"]} 分钟，中止运行（会停止成员当前回合）`);
        ({ run } = await rpc("run.control", { projectId: project.id, runId: run.id, action: "abort" }));
        break;
      }
      // Play the user: approve gates and answer questions addressed to the user.
      for (const t of run.tasks.filter((t) => t.status === "awaiting_approval")) {
        log(`自动确认 ${t.id}「${t.title}」`);
        await rpc("task.approve", { projectId: project.id, runId: run.id, taskId: t.id });
      }
      for (const [stageId, st] of Object.entries(run.stages)) {
        if (run.mode === "managed" && st.status === "awaiting_approval") {
          log(`自动确认阶段 ${stageId}`);
          await rpc("stage.approve", { projectId: project.id, runId: run.id, stageId });
        }
      }
      for (const q of run.questions.filter((q) => !q.answeredAt && (q.toRole === null || q.nudges > 1) && !answered.has(q.id))) {
        answered.add(q.id);
        log(`代用户回答 ${q.id}：${args.answer}`);
        await rpc("question.answer", { projectId: project.id, runId: run.id, questionId: q.id, answer: args.answer });
      }
      await new Promise((r) => setTimeout(r, 15_000));
    }

    console.log("\n==== 结果 ====");
    console.log(`状态：${run.status}${run.statusReason ? `（${run.statusReason}）` : ""}`);
    console.log(`轮次：${run.loop} / ${project.pipeline.maxLoops}`);
    console.log(`任务：${run.tasks.map((t) => `${t.id}→${t.toRole}[${t.status}]`).join(" ") || "—"}`);
    console.log(`Bug：${run.bugs.map((b) => `${b.id} ${b.severity} ${b.platform} ${b.status}`).join("；") || "无"}`);
    console.log(`用量：${run.usage.tokens} token · $${run.usage.costUsd.toFixed(4)} · ${run.usage.turns} 回合`);
    for (const [role, u] of Object.entries(run.roleUsage)) console.log(`  ${project.roles[role]?.name ?? role}: ${u.tokens} token · $${u.costUsd.toFixed(4)} · ${u.turns} 回合`);
    exitCode = run.status === "completed" ? 0 : run.status === "needs_human" ? 2 : 1;
  }
} catch (error) {
  console.error(`失败：${error instanceof Error ? error.message : String(error)}`);
  exitCode = 1;
} finally {
  await dc.close().catch(() => {});
}
process.exit(exitCode);

function parseArgs(argv, defaults) {
  const out = { ...defaults };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, "");
    if (!(key in defaults)) throw new Error(`未知参数 --${key}`);
    if (typeof defaults[key] === "boolean") out[key] = true;
    else out[key] = argv[++i] ?? "";
  }
  return out;
}
