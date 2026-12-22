import { useAtomValue, useSetAtom } from "jotai";
import { createPortal } from "react-dom";
import { AmarbotAvatar } from "@/components/amarbot-face";
import { amarbotCallAtom, amarbotResumeAtom } from "@/state/amarbot-call";
import { voiceHeaderHostAtom } from "@/state/chat-header";

/**
 * Amarbot's top bar icon on a chat while no call is active: starts a call on
 * this chat, continuing its Amarbot history. It sits where the call dock
 * appears, so the same icon starts the call and then controls it.
 */
export function AmarbotResumeButton({
  chatId,
  workspace,
  agentId,
  agentName,
  hasHistory,
}: {
  chatId: string;
  workspace: string;
  agentId: string;
  agentName: string;
  hasHistory: boolean;
}) {
  const host = useAtomValue(voiceHeaderHostAtom);
  const call = useAtomValue(amarbotCallAtom);
  const resume = useSetAtom(amarbotResumeAtom);
  if (!host || call || !workspace) return null;
  const label = hasHistory
    ? "Resume the Amarbot call in this chat"
    : "Talk to Amarbot in this chat";
  return createPortal(
    <button
      type="button"
      aria-label={label}
      title={label}
      className="grid h-9 w-10 place-items-center opacity-70 hover:bg-muted hover:opacity-100 [&>.amarbot-face]:w-5 [&>.amarbot-orb]:w-5"
      onClick={() =>
        resume({ chatId, workspace, agentId, agentName, nonce: Date.now() })
      }
    >
      <AmarbotAvatar state="idle" />
    </button>,
    host,
  );
}
