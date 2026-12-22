import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { amarbotResumeAtom } from "@/state/amarbot-call";
import { AmarbotAvatar } from "./amarbot-face";
import { ChevronDown, FolderOpen } from "lucide-react";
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

type VoiceTarget = {
  workspace: string;
  agentId: string;
  agentName: string;
  /** An existing chat to resume instead of creating one. */
  chatId?: string;
  nonce?: number;
};

export function AmarbotScreen({
  background = false,
  onOpen,
}: {
  /** Shown in the title bar while the user browses chats. */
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
  // A chat's top bar asked to start Amarbot on that chat.
  const [resume, setResume] = useAtom(amarbotResumeAtom);
  const target: VoiceTarget | null =
    session ??
    resume ??
    (agent?.available && workspace
      ? { workspace, agentId: agent.id, agentName: agent.name }
      : null);

  const selectors = (
    <div className="flex max-w-full items-center justify-center gap-1 [&>div]:min-w-0 [&>div>button]:max-w-full [&>div]:max-w-36">
      {session ? (
        <Button
          variant="ghost"
          size="sm"
          className="max-w-36 truncate"
          disabled
        >
          {session.agentName}
        </Button>
      ) : (
        <AgentSelectionDialog
          agents={agents}
          selectedAgent={agent?.id ?? ""}
          setSelectedAgent={selectAgent}
        />
      )}
      {/* Like chats, a voice session's workspace is fixed once it starts. */}
      <span
        className="min-w-0 max-w-40"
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
            {session?.workspace || workspace || "Choose workspace"}
          </span>
          {!session && <ChevronDown className="size-3" />}
        </Button>
      </span>
    </div>
  );

  return (
    <main
      aria-label="Amarbot"
      className={cn(
        background
          ? "contents"
          : "flex min-h-0 min-w-0 flex-1 flex-col items-center overflow-y-auto",
      )}
    >
      {target ? (
        <AmarbotVoicePanel
          key={JSON.stringify([
            connection,
            target.workspace,
            target.agentId,
            target.chatId ?? null,
            target.nonce ?? null,
          ])}
          chatId={target.chatId}
          autoStart={
            target.nonce !== undefined && target.nonce === resume?.nonce
          }
          agentId={target.agentId}
          agentName={target.agentName}
          selectors={selectors}
          background={background}
          onOpen={onOpen}
          onActiveChange={(active) => {
            setSession(active ? target : null);
            // The call pins its target; later Amarbot starts use the defaults.
            if (active && resume) setResume(null);
          }}
          createVoiceChat={async () =>
            target.chatId ?? (await daemonApi.createChat(target.workspace)).id
          }
        />
      ) : (
        !background && (
          <section
            aria-label="Amarbot voice"
            className="my-auto flex w-full max-w-2xl shrink-0 flex-col items-center gap-3 px-4 py-8 text-center"
          >
            <AmarbotAvatar state="idle" />
            <p className="mt-3 text-sm text-muted-foreground">
              {!workspace && !agent?.available
                ? "Choose an agent and a workspace to talk."
                : !workspace
                  ? "Choose a workspace to talk."
                  : "Choose an available agent to talk."}
            </p>
            {selectors}
          </section>
        )
      )}
      {!background && workspaceDialog}
    </main>
  );
}
