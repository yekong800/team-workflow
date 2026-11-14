import type { PluginServerContext } from "@getpaseo/plugin/server";
import { settings } from "./shared/settings";
import { registerRpc } from "./server/rpc";
import { WorkflowService } from "./server/service";

export default function contribute(server: PluginServerContext) {
  const persisted = server.registerSettings(settings);

  const readSettings = async () => {
    const state = await persisted.read();
    return state.status === "ready" ? state.values : null;
  };

  const service = new WorkflowService({
    gitignoreRuntimeState: async () => (await readSettings())?.gitignoreRuntimeState ?? true,
  });

  registerRpc(server, service, {
    defaultProvider: async () => (await readSettings())?.defaultProvider ?? "claude/opus",
  });

  console.log("[team-workflow] server ready");
  return () => {};
}
