/// <reference types="vite/client" />
/** A separate build target; desktop IPC remains the default (including tests). */
export const isWeb = import.meta.env.MODE === "web";

/**
 * WebKit engines (WebKitGTK on Linux, WKWebView on macOS, Safari) without
 * Chromium. Their backdrop blur is missing or unreliable, so glass surfaces
 * render opaque there instead (see the `webkit:` variant in index.css).
 */
export const isWebKit =
  typeof navigator !== "undefined" &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrom(e|ium)|Edg|OPR/.test(navigator.userAgent);
