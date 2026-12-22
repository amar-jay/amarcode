import { hostPreferenceKey } from "@/lib/connection-preferences";
import { atomWithStorage } from "jotai/utils";
import type { PermissionMode } from "./permission-mode";

export type Theme = "light" | "dark" | "system";
export type Palette = "monochrome" | "ember";

export function readTheme(): Theme {
  const stored = localStorage.getItem("amarcode-theme");
  return stored === "light" || stored === "dark" || stored === "system"
    ? stored
    : "light";
}

export function readPalette(): Palette {
  const stored = localStorage.getItem("amarcode-palette");
  return stored === "ember" || stored === "monochrome" ? stored : "ember";
}

/** User-facing chrome preference. Synced to `document.documentElement` by `useAppBootstrap`. */
export const themeAtom = atomWithStorage<Theme>(
  "amarcode-theme",
  readTheme(),
  undefined,
  {
    getOnInit: true,
  },
);

/** Color style token (`data-style` on `<html>`). */
export const paletteAtom = atomWithStorage<Palette>(
  "amarcode-palette",
  readPalette(),
  undefined,
  {
    getOnInit: true,
  },
);

/** Default agent for new chats / home composer. */
export const defaultAgentIdAtom = atomWithStorage<string>(
  hostPreferenceKey("amarcode-default-agent"),
  "",
  undefined,
  { getOnInit: true },
);

/** Default project folder for new chats / home composer. */
export const defaultWorkspacePathAtom = atomWithStorage<string>(
  hostPreferenceKey("amarcode-default-workspace"),
  "",
  undefined,
  { getOnInit: true },
);

/** How aggressively agent actions are approved from the prompt composer. */
export const permissionModeAtom = atomWithStorage<PermissionMode>(
  "amarcode-permission-mode",
  "confirm",
  undefined,
  { getOnInit: true },
);

/**
 * When true, reasoning chain shows full tool titles / shell commands and
 * untruncated thought text. Default is compact.
 */
export const verboseReasoningAtom = atomWithStorage<boolean>(
  "amarcode-verbose-reasoning",
  false,
  undefined,
  { getOnInit: true },
);

/** Chat IDs pinned in this client only. Never sent to the daemon. */
export const pinnedChatIdsAtom = atomWithStorage<string[]>(
  hostPreferenceKey("amarcode-pinned-chats"),
  [],
  undefined,
  { getOnInit: true },
);

/** Show AmarBot as the animated face instead of the orb. */
export const amarbotFaceAtom = atomWithStorage<boolean>(
  "amarcode-amarbot-face",
  true,
  undefined,
  { getOnInit: true },
);

/**
 * Experimental: offer hands-free listening in the AmarBot panel. Off by
 * default, so voice is push-to-talk unless turned on in Settings.
 */
export const amarbotHandsFreeAtom = atomWithStorage<boolean>(
  "amarcode-amarbot-hands-free",
  false,
  undefined,
  { getOnInit: true },
);

export const ambientVoiceAtom = atomWithStorage<boolean>(
  "amarcode-ambient-voice",
  true,
  undefined,
  { getOnInit: true },
);
