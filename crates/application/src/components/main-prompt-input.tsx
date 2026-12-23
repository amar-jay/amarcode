"use client";

import { useEffect, useRef, useState } from "react";
import {
  PromptInput,
  PromptInputProvider,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputMessage,
  PromptInputSubmit,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import {
  Context,
  ContextContent,
  ContextContentFooter,
  ContextContentHeader,
  ContextTrigger,
} from "@/components/ai-elements/context";

import { shortcutHint } from "@/lib/app-shortcuts";
import { Cloud, FolderOpen, Square, ListPlus } from "lucide-react";
import { connectionIdentity } from "@/lib/daemon-connection-form";
import { useAgentCatalog } from "@/hooks/use-agent-catalog";
import { daemonApi } from "@/api";
import { notify } from "@/lib/notify";
import { suggestWebNotifications } from "@/lib/web-notifications";
import { useWorkspacePicker } from "@/hooks/use-workspace-picker";
import type {
  AgentInfo,
  Chat,
  ContextUsage,
  PromptAttachment,
  SessionCommands,
  SessionConfigAssignment,
  SessionConfigOption,
  SessionConfigValue,
} from "@/types";
import {
  assignmentsFromOptions,
  hasAcpSessionMode,
  loadLastSessionConfig,
  rememberSessionConfig,
} from "@/state/session-config";
import { AgentSelectionDialog } from "./agent-selection-dialog";
import { useCommandDiscovery } from "@/hooks/use-command-discovery";
import { useDictation } from "@/hooks/use-dictation";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { SessionConfigControls } from "./session-config-controls";
import NewChatOptionsMenu from "./new-chat-options-menu";
import { DictationControls } from "./dictation-controls";
import { SlashCommandInput } from "./slash-command-input";
import { PromptAttachmentPreviews } from "./prompt-attachment-previews";

function toPromptAttachments(
  files: PromptInputMessage["files"],
): PromptAttachment[] {
  return files.map((file) => {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(file.url);
    if (!match?.[1] || !match[2]) {
      throw new Error("The attachment could not be prepared for sending.");
    }
    return {
      filename: file.filename ?? null,
      mime_type: match[1],
      data: match[2],
    };
  });
}

interface AppPromptInputProps {
  onChatStarted?: (chat: Chat, agent: AgentInfo, workspacePath: string) => void;
  onStartedPromptFailed?: (chatId: string, error: string) => void;
  onSendPrompt?: (
    text: string,
    attachments: PromptAttachment[],
    configValues: SessionConfigAssignment[],
  ) => Promise<void>;
  workspacePath: string;
  chatId?: string;
  onWorkspacePathChange?: (workspacePath: string) => void;
  selectedAgentId: string;
  onAgentSelected?: (agent: AgentInfo) => void;
  isWorking?: boolean;
  hasQueuedPrompts?: boolean;
  onStop?: () => void;
  sessionConfig?: SessionConfigOption[];
  sessionCommands?: SessionCommands | null;
  sessionConfigAgentId?: string | null;
  onSessionConfigChange?: (
    configId: string,
    value: SessionConfigValue,
  ) => Promise<void> | void;
  contextUsage?: ContextUsage | null;
}

function AppPromptInput({
  onChatStarted,
  onStartedPromptFailed,
  onSendPrompt,
  workspacePath,
  chatId,
  onWorkspacePathChange,
  selectedAgentId,
  onAgentSelected,
  isWorking = false,
  hasQueuedPrompts = false,
  onStop,
  sessionConfig,
  sessionConfigAgentId,
  sessionCommands,
  onSessionConfigChange,
  contextUsage,
}: AppPromptInputProps) {
  const [pendingConfig, setPendingConfig] = useState<{
    agentId: string;
    options: SessionConfigOption[];
  }>({ agentId: selectedAgentId, options: [] });
  const [remoteIdentity, setRemoteIdentity] = useState<string | null>(null);
  useEffect(() => {
    void daemonApi
      .getConnection()
      .then((info) => setRemoteIdentity(connectionIdentity(info)))
      .catch(() => {});
  }, []);
  const isChatComposer = Boolean(onSendPrompt);
  const lastKnown = loadLastSessionConfig(selectedAgentId);
  const pendingOptions =
    pendingConfig.agentId === selectedAgentId ? pendingConfig.options : [];
  const usesLiveSessionConfig =
    sessionConfig !== undefined && sessionConfigAgentId === selectedAgentId;
  const options = usesLiveSessionConfig
    ? sessionConfig
    : pendingOptions.length
      ? pendingOptions
      : lastKnown;
  const showPermissionFallback = !hasAcpSessionMode(options);

  const { chooseWorkspace, workspaceDialog } = useWorkspacePicker(
    (path) => onWorkspacePathChange?.(path),
    workspacePath,
  );
  const openDirectory = () =>
    chooseWorkspace().catch((error: unknown) => notify(String(error), "error"));

  const composerRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const dictation = useDictation({
    textareaContainerRef: composerRef,
    onError: (message) => notify(message, "error"),
  });
  const dictating = dictation.status !== "idle";

  const commandDiscovery = useCommandDiscovery({
    chatId,
    workspacePath,
    agentId: selectedAgentId,
    catalog: sessionCommands,
  });

  const handleSubmit = async (message: PromptInputMessage) => {
    dictation.cancel();
    const text = message.text.trim();
    const attachments = toPromptAttachments(message.files);
    if (!text && attachments.length === 0) return;
    // Work is starting that may need attention while the page is away.
    suggestWebNotifications();
    if (onSendPrompt) {
      await onSendPrompt(text, attachments, assignmentsFromOptions(options));
      return;
    }
    if (!workspacePath || !selectedAgentId) {
      notify("Choose a workspace and agent, then enter a prompt.", "error");
      return;
    }
    try {
      const agent = agents.find(
        (candidate) => candidate.id === selectedAgentId,
      );
      if (!agent) throw new Error("Selected agent is no longer available.");
      if (!agent.available)
        throw new Error(
          agent.unavailable_reason ?? "Selected agent is not installed.",
        );
      const title =
        text.length > 48
          ? `${text.slice(0, 48).trimEnd()}…`
          : text || message.files[0]?.filename || "Attachment prompt";
      const preparedChat = await commandDiscovery.preparedChat();
      const chat = preparedChat
        ? await daemonApi.updateChat(preparedChat.id, { title })
        : await daemonApi.createChat(workspacePath, title);

      // Transition immediately. The daemon's prompt RPC remains open until the
      // agent turn finishes, while the chat screen renders via the event stream.
      onChatStarted?.(chat, agent, workspacePath);
      void daemonApi
        .prompt(
          chat.id,
          selectedAgentId,
          text,
          attachments,
          assignmentsFromOptions(options),
        )
        .catch((error: unknown) => {
          console.error("Error submitting prompt:", error);
          const message =
            error instanceof Error
              ? error.message
              : "The agent could not start this prompt.";
          // Toast comes from failStartedPrompt / live-chat failure events.
          onStartedPromptFailed?.(chat.id, message);
        });
    } catch (error) {
      console.error("Error submitting prompt:", error);
      notify(
        error instanceof Error
          ? error.message
          : "An error occurred while submitting the prompt.",
        "error",
      );
    }
  };
  const agents = useAgentCatalog();
  const selectAgent = (agentId: string) => {
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (agent) onAgentSelected?.(agent);
  };
  const selectConfig = async (configId: string, value: SessionConfigValue) => {
    if (onSessionConfigChange && usesLiveSessionConfig) {
      await onSessionConfigChange(configId, value);
      return;
    }
    setPendingConfig((current) => {
      const base =
        current.agentId === selectedAgentId && current.options.length
          ? current.options
          : options;
      const next = base.map((option) =>
        option.id === configId
          ? {
              ...option,
              current_value:
                value.type === "boolean" ? value.value : value.value,
            }
          : option,
      );
      rememberSessionConfig(selectedAgentId, next);
      return { agentId: selectedAgentId, options: next };
    });
  };
  return (
    <PromptInputProvider>
      {workspaceDialog}
      <div
        className="@container/prompt w-full min-w-0"
        ref={composerRef}
        data-chat-composer
        onSubmitCapture={dictation.cancel}
      >
        <PromptInput
          className="[&>[data-slot=input-group]]:overflow-visible"
          accept="image/png,image/jpeg,image/webp,image/gif,text/plain"
          maxFiles={4}
          maxFileSize={10 * 1024 * 1024}
          multiple
          onError={({ message }) => notify(message, "error")}
          onSubmit={handleSubmit}
          clearOnSuccess={isWorking || hasQueuedPrompts}
        >
          <PromptInputBody>
            <PromptAttachmentPreviews />
            <SlashCommandInput
              placeholder={
                chatId ? undefined : "Describe a task or ask about your code…"
              }
              commands={commandDiscovery.catalog?.commands ?? []}
              sessionReady={Boolean(commandDiscovery.catalog)}
              disabled={false}
              onDiscover={commandDiscovery.discover}
              discovering={commandDiscovery.discovering}
              discoveryError={commandDiscovery.error}
              onRetry={commandDiscovery.retry}
            />
          </PromptInputBody>
          <PromptInputFooter>
            {dictating && (
              <span
                aria-hidden="true"
                className="hidden min-w-0 items-center gap-2 px-2 text-xs text-muted-foreground @max-[480px]/prompt:flex"
              >
                {dictation.status === "recording" && (
                  <span className="size-2 shrink-0 animate-pulse rounded-full bg-destructive" />
                )}
                <span className="truncate">
                  {dictation.status === "recording"
                    ? "Recording"
                    : dictation.status === "transcribing"
                      ? "Transcribing…"
                      : dictation.status === "requesting"
                        ? "Waiting for microphone…"
                        : "Transcription failed"}
                </span>
              </span>
            )}
            {/* While dictating on a narrow composer the recording controls need
                the room, so the session tools step aside until it ends. */}
            <PromptInputTools
              className={cn(
                "flex-1",
                dictating && "@max-[480px]/prompt:hidden",
              )}
            >
              {remoteIdentity && (
                <PromptInputButton
                  tooltip={remoteIdentity}
                  className="text-primary hover:text-primary"
                  aria-label={`Remote session ${remoteIdentity}`}
                >
                  <Cloud size={16} />
                </PromptInputButton>
              )}
              {isChatComposer && (
                <>
                  <SessionConfigControls
                    options={options}
                    disabled={isWorking}
                    workspacePath={isMobile ? workspacePath : undefined}
                    onChange={(configId, value) =>
                      void selectConfig(configId, value)
                    }
                  />
                </>
              )}
              {onAgentSelected && (
                <AgentSelectionDialog
                  setSelectedAgent={selectAgent}
                  selectedAgent={selectedAgentId}
                  agents={agents}
                />
              )}
              <PromptInputButton
                tooltip={workspacePath || "Choose a project folder"}
                disabled={isChatComposer}
                onClick={openDirectory}
                className="max-w-40 min-w-0 @max-[480px]/prompt:max-w-7"
              >
                <FolderOpen size={16} />
                {(workspacePath || !isChatComposer) && (
                  <span className="min-w-0 truncate text-left [direction:rtl] @max-[480px]/prompt:hidden">
                    {workspacePath || "Choose folder"}
                  </span>
                )}
              </PromptInputButton>
              {!isChatComposer && (
                <NewChatOptionsMenu
                  options={options}
                  showPermissionFallback={showPermissionFallback}
                  onConfigChange={(configId, value) =>
                    void selectConfig(configId, value)
                  }
                />
              )}
              {contextUsage && contextUsage.size > 0 && (
                <Context
                  usedTokens={contextUsage.used}
                  maxTokens={contextUsage.size}
                >
                  <ContextTrigger hidePercent={isMobile} />
                  <ContextContent>
                    <ContextContentHeader />
                    {contextUsage.cost && (
                      <ContextContentFooter>
                        <span className="text-muted-foreground">
                          Session cost
                        </span>
                        <span>
                          {new Intl.NumberFormat(undefined, {
                            style: "currency",
                            currency: contextUsage.cost.currency,
                          }).format(contextUsage.cost.amount)}
                        </span>
                      </ContextContentFooter>
                    )}
                  </ContextContent>
                </Context>
              )}
            </PromptInputTools>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              <DictationControls dictation={dictation} />
              {isWorking && onStop && (
                <PromptInputButton
                  type="button"
                  onClick={onStop}
                  tooltip={`Stop response (${shortcutHint("stop-response")})`}
                  aria-label="Stop response"
                >
                  <Square className="size-3.5" />
                </PromptInputButton>
              )}
              <PromptInputSubmit
                title={
                  isWorking || hasQueuedPrompts
                    ? "Queue follow-up (Enter)"
                    : "Send message (Enter)"
                }
                disabled={
                  !selectedAgentId ||
                  !workspacePath ||
                  commandDiscovery.discovering
                }
                status="ready"
                aria-label={
                  isWorking || hasQueuedPrompts
                    ? "Queue follow-up"
                    : "Send message"
                }
              >
                {isWorking || hasQueuedPrompts ? (
                  <ListPlus className="size-4" />
                ) : undefined}
              </PromptInputSubmit>
            </div>
          </PromptInputFooter>
        </PromptInput>
      </div>
    </PromptInputProvider>
  );
}

export default AppPromptInput;
