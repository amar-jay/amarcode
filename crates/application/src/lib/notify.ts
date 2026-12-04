import { isWeb } from "@/lib/platform";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { toast, type ExternalToast } from "sonner";
import { createElement } from "react";
import type { LucideIcon } from "lucide-react";
import { ToastIconAction } from "@/components/toast-icon-action";
import { showWebNotification } from "@/lib/web-notifications";

type IconToastAction = { label: string; icon: LucideIcon; onClick: () => void };
type NotifyToastOptions = Omit<ExternalToast, "action"> & {
  action?: ExternalToast["action"] | IconToastAction;
};

export type NotificationKind = "success" | "error" | "info" | "warning";

const announcedAttention = new Set<string>();
/** Toast ids recently sent to the OS, so two toasts for one event alert once. */
const recentlySent = new Map<string, number>();
const RESEND_AFTER_MS = 10_000;
let permissionRequest: Promise<boolean> | undefined;

async function hasNotificationPermission(): Promise<boolean> {
  if (await isPermissionGranted()) return true;

  permissionRequest ??= requestPermission().then(
    (permission) => permission === "granted",
  );
  return permissionRequest;
}

async function sendWhenAppIsUnfocused(
  title: string,
  body: string,
  tag?: string,
  chatId?: string,
) {
  if (tag) {
    if (chatId) tag = JSON.stringify([chatId, tag]);
    const now = Date.now();
    for (const [sent, at] of recentlySent)
      if (now - at > RESEND_AFTER_MS) recentlySent.delete(sent);
    if (recentlySent.has(tag)) return;
    recentlySent.set(tag, now);
  }
  // Remote sessions run in a browser, which has its own notifications.
  if (isWeb) return showWebNotification(title, body, tag, chatId);
  try {
    const pageIsFocused = () =>
      typeof document !== "undefined" && document.hasFocus();
    // The Tauri bridge is absent when the Vite app is opened in a browser.
    if (pageIsFocused()) return;
    const window = getCurrentWindow();
    if (await window.isFocused()) return;
    if (!(await hasNotificationPermission())) return;
    // Permission checks (and the permission dialog) can outlive a focus change.
    // Recheck native focus, then synchronously check the webview before dispatch.
    if (await window.isFocused()) return;
    if (pageIsFocused()) return;
    sendNotification({ title, body });
  } catch {
    // Native notifications are an enhancement; the in-app toast still works.
  }
}

/** A toast's id doubles as the OS notification tag, so updates don't stack. */
const toastTag = (id: string | number | undefined) =>
  id === undefined ? undefined : `toast:${id}`;

export function notify(
  message: string,
  kind: NotificationKind = "info",
  options?: ExternalToast,
  chatId?: string,
) {
  toast[kind](message, options);
  void sendWhenAppIsUnfocused(
    kind === "info" ? "Amarcode" : `Amarcode, ${kind}`,
    message,
    toastTag(options?.id),
    chatId,
  );
}

/** For Sonner features such as an action button that have no OS equivalent. */
export function notifyToast(
  message: string,
  options?: NotifyToastOptions,
  chatId?: string,
) {
  const action = options?.action;
  if (action && typeof action === "object" && "icon" in action) {
    const id = toast(message, {
      ...options,
      action: createElement(ToastIconAction, {
        label: action.label,
        icon: action.icon,
        onClick: () => {
          action.onClick();
          toast.dismiss(id);
        },
      }),
    });
  } else {
    toast(message, options as ExternalToast | undefined);
  }
  const body =
    typeof options?.description === "string" ? options.description : message;
  void sendWhenAppIsUnfocused("Amarcode", body, toastTag(options?.id), chatId);
}

/** Announces a background event that is already represented by a blocking dialog. */
export function notifyAttention(
  id: string,
  title: string,
  body: string,
  chatId?: string,
) {
  if (announcedAttention.has(id)) return;
  announcedAttention.add(id);
  void sendWhenAppIsUnfocused(title, body, id, chatId);
}
