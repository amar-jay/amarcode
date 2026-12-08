import { useAtomValue, useSetAtom } from "jotai";
import { FolderOpen } from "lucide-react";
import { daemonApi } from "@/api";
import { AgentSelectionDialog } from "@/components/agent-selection-dialog";
import { AmarbotVoicePanel } from "@/components/amarbot-voice-panel";
import { Button } from "@/components/ui/button";
import { useWorkspacePicker } from "@/hooks/use-workspace-picker";
import { notify } from "@/lib/notify";
import {
  agentsAtom,
  selectAgentByIdAtom,
  selectedAgentAtom,
  setWorkspacePathAtom,
  workspacePathAtom,
} from "@/state";
import { daemonConnectionGenerationAtom } from "@/state/daemon-events";

export function AmarbotScreen() {
  const workspace = useAtomValue(workspacePathAtom);
  const agent = useAtomValue(selectedAgentAtom);
  const agents = useAtomValue(agentsAtom);
  const connection = useAtomValue(daemonConnectionGenerationAtom);
  const setWorkspace = useSetAtom(setWorkspacePathAtom);
  const selectAgent = useSetAtom(selectAgentByIdAtom);
  const { chooseWorkspace, workspaceDialog } = useWorkspacePicker(
    setWorkspace,
    workspace,
  );

  return (
    <main
      aria-label="Amarbot"
      className="flex min-w-0 flex-1 flex-col items-center justify-center gap-8 px-6"
    >
      <div className="flex w-full max-w-xl flex-wrap items-center justify-center gap-2">
        <Button
          variant="outline"
          className="min-w-0 max-w-full"
          title={workspace || undefined}
          onClick={() =>
            void chooseWorkspace().catch((error: unknown) =>
              notify(String(error), "error"),
            )
          }
        >
          <FolderOpen />
          <span className="truncate">{workspace || "Choose workspace"}</span>
        </Button>
        <AgentSelectionDialog
          agents={agents}
          selectedAgent={agent?.id ?? ""}
          setSelectedAgent={selectAgent}
        />
      </div>
      {agent?.available && workspace ? (
        <AmarbotVoicePanel
          key={JSON.stringify([connection, workspace, agent.id])}
          agentId={agent.id}
          agentName={agent.name}
          createVoiceChat={async () =>
            (await daemonApi.createChat(workspace, "Amarbot voice")).id
          }
        />
      ) : (
        <section aria-label="Amarbot voice" className="text-center">
          <h1 className="text-lg font-semibold">Amarbot</h1>
          <p className="text-sm text-muted-foreground">
            Choose a workspace and an available agent to start voice.
          </p>
        </section>
      )}
      {workspaceDialog}
    </main>
  );
}
