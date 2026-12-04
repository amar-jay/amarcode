import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  enableWebNotifications,
  disableWebNotifications,
  showWebNotification,
  suggestWebNotifications,
  webNotificationState,
} from "./web-notifications";

vi.mock("@/lib/platform", () => ({ isWeb: true }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast }));

const page = { visibilityState: "hidden", focused: false };
const storage = new Map<string, string>();
const created: { title: string; options: NotificationOptions }[] = [];
const showNotification = vi.fn();
let registration:
  { active?: object; showNotification: typeof showNotification } | undefined;
let ready: Promise<unknown>;

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(() => {
    FakeNotification.permission = "granted";
    return Promise.resolve("granted");
  });
  onclick: (() => void) | null = null;
  constructor(title: string, options: NotificationOptions) {
    created.push({ title, options });
  }
  close() {}
}

beforeEach(() => {
  created.length = 0;
  storage.clear();
  vi.clearAllMocks();
  page.visibilityState = "hidden";
  page.focused = false;
  registration = undefined;
  ready = new Promise(() => {});
  FakeNotification.permission = "granted";
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("window", {
    Notification: FakeNotification,
    isSecureContext: true,
    focus: vi.fn(),
  });
  vi.stubGlobal("document", {
    get visibilityState() {
      return page.visibilityState;
    },
    hasFocus: () => page.focused,
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: () => Promise.resolve(registration),
      get ready() {
        return ready;
      },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("notifies while the page is hidden", async () => {
  await showWebNotification("Approval needed", "rm -rf build", "request-1");
  expect(created).toEqual([
    {
      title: "Approval needed",
      options: expect.objectContaining({
        body: "rm -rf build",
        tag: "request-1",
      }),
    },
  ]);
});

test("stays quiet while the page is in view", async () => {
  page.visibilityState = "visible";
  page.focused = true;
  await showWebNotification("Agent turn failed", "Rate limited");
  expect(created).toEqual([]);
});

test("notifies when the tab is visible but another window has focus", async () => {
  page.visibilityState = "visible";
  await showWebNotification("Agent turn failed", "Rate limited");
  expect(created).toHaveLength(1);
});

test("stays quiet when turned off in Settings, despite permission", async () => {
  disableWebNotifications();
  expect(webNotificationState()).toBe("off");
  await showWebNotification("Approval needed", "body");
  expect(created).toEqual([]);
});

test("uses the service worker when one is active, as mobile browsers require", async () => {
  registration = { active: {}, showNotification };
  await showWebNotification(
    "Input needed",
    "Choose a name.",
    undefined,
    "chat-42",
  );
  expect(showNotification).toHaveBeenCalledWith(
    "Input needed",
    expect.objectContaining({
      body: "Choose a name.",
      data: { chatId: "chat-42" },
    }),
  );
  expect(created).toEqual([]);
});

test("waits for a registered service worker to activate", async () => {
  registration = { showNotification: vi.fn() };
  ready = Promise.resolve({ showNotification });
  await showWebNotification("Input needed", "Choose a name.");
  expect(showNotification).toHaveBeenCalledOnce();
  expect(created).toEqual([]);
});

test("falls back when a registered service worker never activates", async () => {
  vi.useFakeTimers();
  registration = { showNotification };
  const shown = showWebNotification("Input needed", "Choose a name.");
  await vi.advanceTimersByTimeAsync(3_000);
  await shown;
  expect(showNotification).not.toHaveBeenCalled();
  expect(created).toHaveLength(1);
});

test("asks the browser synchronously when enabled, every time it is undecided", async () => {
  FakeNotification.permission = "default";
  FakeNotification.requestPermission.mockImplementationOnce(() =>
    Promise.resolve("default"),
  );
  // Dismissed prompt: the next click must be able to ask again.
  const first = enableWebNotifications();
  expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
  expect(await first).toBe("off");
  const second = enableWebNotifications();
  expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(2);
  expect(await second).toBe("on");
});

test("reports blocked permission instead of asking", async () => {
  FakeNotification.permission = "denied";
  expect(await enableWebNotifications()).toBe("blocked");
  expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  await showWebNotification("Approval needed", "body");
  expect(created).toEqual([]);
});

test("suggests enabling once, and the suggestion's button asks", () => {
  FakeNotification.permission = "default";
  suggestWebNotifications();
  suggestWebNotifications();
  expect(toast).toHaveBeenCalledOnce();
  const options = toast.mock.calls[0][1] as {
    action: { onClick: () => void };
  };
  options.action.onClick();
  expect(FakeNotification.requestPermission).toHaveBeenCalledOnce();
});

test("does nothing on an insecure origin", async () => {
  vi.stubGlobal("window", {
    Notification: FakeNotification,
    isSecureContext: false,
  });
  FakeNotification.permission = "default";
  expect(webNotificationState()).toBe("unsupported");
  suggestWebNotifications();
  expect(await enableWebNotifications()).toBe("unsupported");
  await showWebNotification("Approval needed", "body");
  expect(toast).not.toHaveBeenCalled();
  expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
  expect(created).toEqual([]);
});
