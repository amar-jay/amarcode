import { isTauri } from "@tauri-apps/api/core";
import { atom } from "jotai";
import { isWeb } from "@/lib/platform";

/** Whether this client can run Amarbot voice. */
export const amarbotVoiceEnabled =
  isTauri() ||
  isWeb ||
  (import.meta.env.DEV && import.meta.env.VITE_AMARBOT_VOICE === "1");

/** A request, from a chat's top bar, to start Amarbot on that chat. */
export type AmarbotResumeRequest = {
  chatId: string;
  workspace: string;
  agentId: string;
  agentName: string;
  /** Distinguishes repeated requests for the same chat. */
  nonce: number;
};

export const amarbotResumeAtom = atom<AmarbotResumeRequest | null>(null);

/**
 * The Amarbot call in progress, if any. `chatId` is unset while the call is
 * still connecting to a new chat.
 */
export const amarbotCallAtom = atom<{ chatId?: string } | null>(null);
