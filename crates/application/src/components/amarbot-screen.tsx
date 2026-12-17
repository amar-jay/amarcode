import { useAtomValue, useSetAtom } from "jotai";
import { AmarbotOrb } from "./amarbot-orb";
import { AudioLines, ChevronDown, FolderOpen } from "lucide-react";
import { useState } from "react";
import { daemonApi } from "@/api";
import { AgentSelectionDialog } from "@/components/agent-selection-dialog";
import { AmarbotVoicePanel } from "@/components/amarbot-voice-panel";
import { Button } from "@/components/ui/button";
import { useWorkspacePicker } from "@/hooks/use-workspace-picker";
import { notify } from "@/lib/notify";
import { cn } from "@/lib/utils";
import {
  agentsAtom,
  selectAgentByIdAtom,
  selectedAgentAtom,
  setWorkspacePathAtom,
  workspacePathAtom,
} from "@/state";
import { daemonConnectionGenerationAtom } from "@/state/daemon-events";

type VoiceTarget = { workspace: string; agentId: string; agentName: string };

export function AmarbotScreen({
  background = false,
  onOpen,
}: {
  /** Shown as a floating dock while the user browses chats. */
  background?: boolean;
  onOpen?: () => void;
}) {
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
  // Opening a chat changes the global workspace and agent. Pin them while a
  // voice session is active so browsing chats does not tear the session down.
  const [session, setSession] = useState<VoiceTarget | null>(null);
  const target: VoiceTarget | null =
    session ??
    (agent?.available && workspace
      ? { workspace, agentId: agent.id, agentName: agent.name }
      : null);

  return (
    <main
      aria-label="Amarbot"
      className={cn(
        background
          ? "contents"
          : "flex min-h-0 min-w-0 flex-1 flex-col items-center overflow-y-auto",
      )}
    >
      {!background && (
        <header className="flex w-full flex-wrap items-center justify-between gap-3 border-b px-5 py-3">
          <h1 className="flex items-center gap-2 text-sm font-semibold">
            <AudioLines className="size-4 text-primary" />
            Amarbot
          </h1>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
            {/* Like chats, a voice session's workspace is fixed once it starts. */}
            <span
              className="min-w-0 max-w-full"
              title={
                session
                  ? `${session.workspace} (fixed for this voice session)`
                  : workspace || undefined
              }
            >
              <Button
                variant="ghost"
                size="sm"
                className="max-w-full min-w-0 text-muted-foreground"
                disabled={Boolean(session)}
                onClick={() =>
                  void chooseWorkspace().catch((error: unknown) =>
                    notify(String(error), "error"),
                  )
                }
              >
                <FolderOpen />
                <span className="min-w-0 truncate text-left [direction:rtl]">
                  {(session?.workspace || workspace)
                    ?.split(/[\\/]/)
                    .filter(Boolean)
                    .pop() ||
                    workspace ||
                    "Choose workspace"}
                </span>
                {!session && <ChevronDown className="size-3" />}
              </Button>
            </span>
            {session ? (
              <Button variant="outline" disabled>
                {session.agentName}
              </Button>
            ) : (
              <AgentSelectionDialog
                agents={agents}
                selectedAgent={agent?.id ?? ""}
                setSelectedAgent={selectAgent}
              />
            )}
          </div>
        </header>
      )}
      {target ? (
        <AmarbotVoicePanel
          key={JSON.stringify([connection, target.workspace, target.agentId])}
          agentId={target.agentId}
          agentName={target.agentName}
          background={background}
          onOpen={onOpen}
          onActiveChange={(active) => setSession(active ? target : null)}
          createVoiceChat={async () =>
            (await daemonApi.createChat(target.workspace)).id
          }
        />
      ) : (
        !background && (
          <section
            aria-label="Amarbot voice"
            className="my-auto flex w-full max-w-lg flex-col items-center gap-3 px-6 py-16 text-center"
          >
            <AmarbotOrb state="idle" />
            <h2 className="mt-8 text-2xl font-semibold tracking-tight">
              Start a voice session
            </h2>
            <p className="text-sm text-muted-foreground">
              Choose a workspace and an available agent to start voice.
            </p>
          </section>
        )
      )}
      {!background && workspaceDialog}
    </main>
  );
}
