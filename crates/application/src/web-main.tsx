import { readTheme, readPalette } from "@/state/preferences";
import { StrictMode, Suspense, lazy, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  disconnectBrowserDaemon,
  normalizeRemoteUrl,
} from "@/lib/browser-daemon";
import {
  activeSession,
  launchLink,
  savedConnections,
} from "@/lib/web-connections";
import {
  WebConnectScreen,
  type WebConnectTarget,
} from "@/components/web-connect-screen";
import "./index.css";
import { connectAmarbot } from "@/lib/amarbot-host";

// The web app talks to the daemon over WebSocket; Amarbot uses the same client.
connectAmarbot();

const WebApp = lazy(() => import("./web-app"));
document.documentElement.dataset.style = readPalette();
const theme = readTheme();
document.documentElement.classList.toggle(
  "dark",
  theme === "dark" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches),
);

/**
 * What to connect to on load: a launch link first (removed from the address
 * bar so the token is not left in history), then this tab's session.
 */
function initialTarget(): WebConnectTarget {
  const link = launchLink(window.location);
  if (link.present)
    history.replaceState(history.state, "", window.location.pathname);
  if (link.url) {
    let token = link.token;
    if (!token)
      try {
        const url = normalizeRemoteUrl(link.url);
        token = savedConnections().find((item) => item.url === url)?.token;
      } catch {
        // Shown as a connection error once the user submits the form.
      }
    return {
      url: link.url,
      token,
    };
  }
  const session = activeSession();
  if (!session) return {};
  const keep = savedConnections().some(
    (item) => item.url === session.url && item.token === session.token,
  );
  return {
    url: session.url,
    token: session.token,
    keep,
  };
}
const initial = initialTarget();

function RemoteWeb() {
  const [connected, setConnected] = useState(false);
  if (connected)
    return (
      <Suspense
        fallback={
          <div
            role="status"
            className="grid h-dvh place-items-center bg-background text-xs text-muted-foreground"
          >
            Opening workspace…
          </div>
        }
      >
        <WebApp />
      </Suspense>
    );
  return (
    <WebConnectScreen
      initial={initial}
      onConnected={() => setConnected(true)}
    />
  );
}
// Installed app (PWA): the service worker only exists in the deployed build.
if (import.meta.env.PROD && "serviceWorker" in navigator)
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
// Match the phone's status bar / app title bar to the light or dark theme.
const themeColor = document.querySelector<HTMLMetaElement>(
  'meta[name="theme-color"]',
);
if (themeColor)
  new MutationObserver(() => {
    themeColor.content = getComputedStyle(document.body).backgroundColor;
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "data-style"],
  });
window.addEventListener("pagehide", disconnectBrowserDaemon);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) window.location.reload();
});
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RemoteWeb />
  </StrictMode>,
);
