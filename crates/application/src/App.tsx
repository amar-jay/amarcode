import { AgentSetupDialog } from "@/components/agent-setup-dialog";
import { isWeb } from "@/lib/platform";
import { amarbotResumeAtom, amarbotVoiceEnabled } from "@/state/amarbot-call";
import { useIsMobile } from "@/hooks/use-mobile";
import { disconnectWeb } from "@/lib/web-connections";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { getCurrentWindow } from "@tauri-apps/api/window";
import MainPromptInput from "@/components/main-prompt-input";
import { AppSidebar } from "@/components/app-sidebar";
import { HomeWatermark } from "@/components/home-watermark";
import { AmarbotScreen } from "@/components/amarbot-screen";
import { LiveChatScreen } from "@/components/live-chat-screen";
import { TopBar } from "@/components/top-bar";
import { SettingsDialog } from "@/components/settings-dialog";
import { DaemonConnectionDialog } from "@/components/daemon-connection-dialog";
import { UpdateDialog } from "@/components/update-dialog";
import { Toaster } from "@/components/ui/sonner";
import { daemonApi } from "@/api";
import { useEffect, useState } from "react";
import { useSidebar } from "@/components/ui/sidebar";
import {
  useAppCommands,
  useAppShortcutRouter,
} from "@/hooks/use-app-shortcuts";
import { AppCommandPalette } from "@/components/app-command-palette";
import {
  activeSessionAtom,
  agentsAtom,
  chatsAtom,
  defaultAgentIdAtom,
  defaultWorkspacePathAtom,
  latestTurnByChatAtom,
  liveChatIsWorkingAtom,
  openStartedChatAtom,
  paletteAtom,
  refreshChatsAtom,
  selectAgentByIdAtom,
  selectedAgentAtom,
  failStartedPromptAtom,
  selectChatAtom,
  setWorkspacePathAtom,
  settingsOpenAtom,
  sidePanelMaximizedAtom,
  sidePanelOpenAtom,
  sidePanelPinnedAtom,
  stopLiveChatAtom,
  startNewChatAtom,
  themeAtom,
  useAppBootstrap,
  workspacePathAtom,
} from "@/state";
import AppSidePanel from "./components/app-sidepanel";

/**
 * Shell only: route home vs live chat and host chrome.
 * Domain state lives in `src/state/*` (jotai).
 */
export default function App() {
  const {
    daemonConnection,
    retryDaemon,
    installDaemon,
    updatePlan,
    updateProgress,
    updateError,
    updateOpen,
    updateChecking,
    updating,
    updateAvailable,
    checkUpdates,
    installUpdates,
    closeUpdate,
  } = useAppBootstrap();

  const [theme, setTheme] = useAtom(themeAtom);
  const [palette, setPalette] = useAtom(paletteAtom);
  const [settingsOpen, setSettingsOpen] = useAtom(settingsOpenAtom);
  const workspacePath = useAtomValue(workspacePathAtom);
  // Maximizing only applies beside the chat; phones always overlay the panel.
  const isMobile = useIsMobile();
  const workspaceMaximized = useAtomValue(sidePanelMaximizedAtom) && !isMobile;
  const setWorkspaceMaximized = useSetAtom(sidePanelMaximizedAtom);
  const setWorkspaceOpen = useSetAtom(sidePanelOpenAtom);
  const workspacePinned = useAtomValue(sidePanelPinnedAtom);
  const stopResponse = useSetAtom(stopLiveChatAtom);
  const { toggleSidebar } = useSidebar();
  const [voiceOpen, setVoiceOpen] = useState(false);
  // Keep Amarbot mounted after first use so a voice session survives
  // browsing chats; it shrinks to a floating dock while in the background.
  const [voiceMounted, setVoiceMounted] = useState(false);
  const voiceEnabled = amarbotVoiceEnabled;
  // A chat's top bar can start Amarbot on that chat, which mounts it.
  const resumingVoice = useAtomValue(amarbotResumeAtom) !== null;
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  useAppShortcutRouter();
  const setWorkspacePath = useSetAtom(setWorkspacePathAtom);
  const agents = useAtomValue(agentsAtom);
  const selectedAgent = useAtomValue(selectedAgentAtom);
  const failStartedPrompt = useSetAtom(failStartedPromptAtom);
  const [defaultAgentId, setDefaultAgentId] = useAtom(defaultAgentIdAtom);
  const [defaultWorkspacePath, setDefaultWorkspacePath] = useAtom(
    defaultWorkspacePathAtom,
  );
  const chats = useAtomValue(chatsAtom);
  const activeSession = useAtomValue(activeSessionAtom);
  const latestTurns = useAtomValue(latestTurnByChatAtom);
  const activeChatIsWorking = useAtomValue(liveChatIsWorkingAtom);
  const runningChatIds = new Set(
    Object.entries(latestTurns)
      .filter(([, turn]) => turn.status === "started")
      .map(([chatId]) => chatId),
  );
  if (activeChatIsWorking && activeSession) {
    runningChatIds.add(activeSession.chat.id);
  }

  const toasterTheme =
    theme === "system"
      ? typeof window !== "undefined" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;

  const selectChat = useSetAtom(selectChatAtom);
  const startNewChat = useSetAtom(startNewChatAtom);
  const openStartedChat = useSetAtom(openStartedChatAtom);
  const selectAgentById = useSetAtom(selectAgentByIdAtom);
  const refreshChats = useSetAtom(refreshChatsAtom);

  useEffect(() => {
    if (!isWeb) return;
    const openLinkedChat = () => {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      const chatId = fragment.get("chat");
      if (!chatId || !chats.some((chat) => chat.id === chatId)) return;
      setVoiceOpen(false);
      selectChat(chatId);
      setWorkspaceMaximized(false);
      if (!workspacePinned) setWorkspaceOpen(false);
      fragment.delete("chat");
      const url = new URL(window.location.href);
      url.hash = fragment.toString();
      window.history.replaceState(window.history.state, "", url);
    };
    const onMessage = (event: MessageEvent) => {
      if (
        event.data?.type !== "open-notification-chat" ||
        typeof event.data.chatId !== "string"
      )
        return;
      window.location.hash = new URLSearchParams({
        chat: event.data.chatId,
      }).toString();
    };
    openLinkedChat();
    window.addEventListener("hashchange", openLinkedChat);
    navigator.serviceWorker?.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("hashchange", openLinkedChat);
      navigator.serviceWorker?.removeEventListener("message", onMessage);
    };
  }, [
    chats,
    selectChat,
    setWorkspaceMaximized,
    setWorkspaceOpen,
    workspacePinned,
  ]);

  const focusPrompt = () => {
    setWorkspaceMaximized(false);
    if (!workspacePinned) setWorkspaceOpen(false);
    requestAnimationFrame(() => {
      document
        .querySelector<HTMLTextAreaElement>("[data-chat-composer] textarea")
        ?.focus();
    });
  };
  useAppCommands({
    "new-chat": () => {
      setVoiceOpen(false);
      startNewChat();
      focusPrompt();
    },
    "focus-prompt": focusPrompt,
    "stop-response": {
      enabled: activeChatIsWorking,
      run: () => {
        void stopResponse();
      },
    },
    settings: () => setSettingsOpen(true),
    sidebar: toggleSidebar,
    "command-palette": () => setCommandPaletteOpen((open) => !open),
  });

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <TopBar />
      <div className="flex min-h-0 flex-1 w-full">
        <AppSidebar
          activeChatId={voiceOpen ? null : (activeSession?.chat.id ?? null)}
          runningChatIds={runningChatIds}
          chats={chats}
          voiceOpen={voiceOpen}
          onOpenVoice={
            voiceEnabled
              ? () => {
                  setVoiceMounted(true);
                  setVoiceOpen(true);
                }
              : undefined
          }
          onNewChat={() => {
            setVoiceOpen(false);
            startNewChat();
          }}
          onSelectChat={(chatId) => {
            setVoiceOpen(false);
            selectChat(chatId);
          }}
          onUpdateChat={async (chatId, changes) => {
            await daemonApi.updateChat(chatId, changes);
            await refreshChats();
          }}
          onDeleteChat={async (chatId) => {
            await daemonApi.deleteChat(chatId);
            if (activeSession?.chat.id === chatId) startNewChat();
            await refreshChats();
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          updateAvailable={updateAvailable}
          updateBusy={updateChecking || updating}
          onCheckForUpdates={() => void checkUpdates(true)}
        />
        <div className="flex min-h-0 min-w-0 flex-1">
          {(voiceMounted || resumingVoice) && (
            <AmarbotScreen
              background={!voiceOpen}
              onOpen={() => setVoiceOpen(true)}
            />
          )}
          <div
            className={
              voiceOpen || workspaceMaximized
                ? "hidden"
                : "flex min-h-0 min-w-0 flex-1"
            }
          >
            {voiceOpen ? null : activeSession ? (
              <LiveChatScreen />
            ) : (
              <main
                data-home-stage
                className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden px-8 py-12"
              >
                <HomeWatermark />
                <div
                  data-prompt-shell
                  className="relative z-10 w-full max-w-2xl"
                >
                  <MainPromptInput
                    workspacePath={workspacePath}
                    onWorkspacePathChange={setWorkspacePath}
                    selectedAgentId={selectedAgent?.id ?? ""}
                    onAgentSelected={(agent) => selectAgentById(agent.id)}
                    onChatStarted={(chat, agent) => {
                      openStartedChat({ chat, agent });
                      void refreshChats();
                    }}
                    onStartedPromptFailed={(chatId, error) => {
                      failStartedPrompt({ chatId, error });
                      startNewChat();
                      void refreshChats();
                    }}
                  />
                </div>
              </main>
            )}
          </div>
          {!voiceOpen && <AppSidePanel workspacePath={workspacePath} />}
        </div>
      </div>
      <Toaster
        // On phones the prompt box and keyboard own the bottom of the screen.
        position={isMobile ? "top-center" : "bottom-right"}
        mobileOffset={{ top: "max(16px, env(safe-area-inset-top))" }}
        closeButton
        theme={toasterTheme}
        className="pointer-events-auto z-100!"
      />
      <AppCommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
      />
      <AgentSetupDialog />
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        theme={theme}
        onThemeChange={setTheme}
        palette={palette}
        onPaletteChange={setPalette}
        agents={agents}
        defaultAgentId={defaultAgentId}
        defaultWorkspacePath={defaultWorkspacePath}
        onDefaultWorkspacePathChange={setDefaultWorkspacePath}
        onDefaultAgentChange={(agentId) => {
          setDefaultAgentId(agentId);
          selectAgentById(agentId);
        }}
      />
      {daemonConnection.status !== "ready" && (
        <DaemonConnectionDialog
          status={daemonConnection}
          onRetry={retryDaemon}
          onInstall={() => void installDaemon()}
          onCloseApplication={() =>
            isWeb ? disconnectWeb() : void getCurrentWindow().close()
          }
        />
      )}
      <UpdateDialog
        open={updateOpen}
        plan={updatePlan}
        progress={updateProgress}
        error={updateError}
        updating={updating}
        onConfirm={() => void installUpdates()}
        onClose={closeUpdate}
      />
    </div>
  );
}
