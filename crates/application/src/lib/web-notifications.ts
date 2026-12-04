import { isWeb } from "@/lib/platform";
import { toast } from "sonner";

/**
 * OS notifications for the web client (remote sessions), shown only while the
 * page is hidden or unfocused, through the browser's Notification API.
 *
 * Browsers only show the permission prompt from a user gesture, so it is asked
 * from the Settings switch, or from the one-time suggestion shown on the first
 * prompt; both call `enableWebNotifications` straight from a click.
 */

const PREFERENCE_KEY = "amarcode.web-notifications";
const SUGGESTED_KEY = "amarcode.web-notifications-suggested";
/** How long to wait for a registered service worker to activate. */
const SERVICE_WORKER_TIMEOUT_MS = 3_000;

export type WebNotificationState = "unsupported" | "blocked" | "off" | "on";

const supported = () =>
  isWeb &&
  typeof window !== "undefined" &&
  "Notification" in window &&
  // Notifications need a secure origin (https, or localhost).
  window.isSecureContext;

const pageIsActive = () =>
  typeof document !== "undefined" &&
  document.visibilityState === "visible" &&
  document.hasFocus();

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private browsing can refuse storage; the setting then lasts this page.
  }
}

export function webNotificationState(): WebNotificationState {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  return readStorage(PREFERENCE_KEY) === "off" ? "off" : "on";
}

/**
 * Turn notifications on, asking the browser if needed. Call synchronously from
 * a click: any `await` before the request can lose the user gesture.
 */
export async function enableWebNotifications(): Promise<WebNotificationState> {
  if (!supported()) return "unsupported";
  writeStorage(PREFERENCE_KEY, "on");
  if (Notification.permission === "default") {
    try {
      // Older Safari takes a callback and returns nothing.
      await new Promise<void>((resolve) => {
        const request = Notification.requestPermission(() => resolve());
        void request?.then(
          () => resolve(),
          () => resolve(),
        );
      });
    } catch {
      // Treated as not granted below.
    }
  }
  return webNotificationState();
}

export function disableWebNotifications() {
  writeStorage(PREFERENCE_KEY, "off");
}

/**
 * Offer notifications once, when the user first starts work that may need
 * them later. The toast's button is the user gesture the browser requires.
 */
export function suggestWebNotifications() {
  if (!supported() || Notification.permission !== "default") return;
  if (readStorage(PREFERENCE_KEY) || readStorage(SUGGESTED_KEY)) return;
  writeStorage(SUGGESTED_KEY, "true");
  toast("Get notified in the background?", {
    id: "web-notifications-suggestion",
    description:
      "Amarcode can notify you when an agent needs approval or a run fails while this page isn't in view. You can change this in Settings.",
    duration: 15_000,
    action: {
      label: "Enable",
      onClick: () => void enableWebNotifications(),
    },
  });
}

function activeRegistration(
  serviceWorker: ServiceWorkerContainer,
  registration: ServiceWorkerRegistration,
): Promise<ServiceWorkerRegistration | undefined> {
  if (registration.active) return Promise.resolve(registration);
  // A registration may exist before its worker activates, or never activate
  // after a failed install; don't wait on it forever.
  return Promise.race([
    serviceWorker.ready,
    new Promise<undefined>((resolve) =>
      setTimeout(() => resolve(undefined), SERVICE_WORKER_TIMEOUT_MS),
    ),
  ]);
}

/**
 * Show an OS notification unless the page is in view or notifications are
 * off. `tag` replaces an earlier notification with the same tag instead of
 * stacking another.
 */
export async function showWebNotification(
  title: string,
  body: string,
  tag?: string,
  chatId?: string,
) {
  if (webNotificationState() !== "on" || pageIsActive()) return;
  const options: NotificationOptions = {
    body,
    tag,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    ...(chatId ? { data: { chatId } } : {}),
  };
  try {
    // Mobile browsers only show notifications through a service worker
    // (`new Notification` throws on Android).
    const serviceWorker =
      "serviceWorker" in navigator ? navigator.serviceWorker : undefined;
    const registration =
      serviceWorker && (await serviceWorker.getRegistration());
    const worker =
      serviceWorker && registration
        ? await activeRegistration(serviceWorker, registration)
        : undefined;
    if (pageIsActive()) return;
    if (worker) {
      await worker.showNotification(title, options);
      return;
    }
    const notification = new Notification(title, options);
    notification.onclick = () => {
      if (chatId)
        window.location.hash = new URLSearchParams({ chat: chatId }).toString();
      window.focus();
      notification.close();
    };
  } catch {
    // Notifications are an enhancement; the in-app toast still works.
  }
}
