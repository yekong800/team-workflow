import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { MainScreen } from "./client/screen/Main";

function WorkflowItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      label="Team Workflow"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Team Workflow", Component: MainScreen });
  client.addSidebarHeaderItem({ id: "main", title: "Team Workflow", Component: WorkflowItem });
  client.addCommandCenterItem({
    id: "open-main",
    title: "Open Team Workflow",
    icon: "Workflow",
    keywords: ["workflow", "pipeline", "流水线", "团队"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "main" });
    },
  });
  return () => {};
}
