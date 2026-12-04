// Amarcode web service worker: makes the site installable and opens it quickly
// (and offline, to the connect screen). It never touches daemon traffic, which
// is cross-origin. `__BUILD__` is replaced per build by scripts/finalize-web.ts,
// so each deploy gets a fresh cache and the previous one is deleted.
const CACHE = "amarcode-__BUILD__";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(["/", "/manifest.webmanifest"]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("amarcode-") && key !== CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Pages: always the latest deploy when online; the cached shell otherwise.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        .catch(() =>
          caches.match("/").then((cached) => cached ?? Response.error()),
        ),
    );
    return;
  }

  // Hashed build assets never change: serve from cache, fill it on first use.
  if (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/icons/")
  ) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ??
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              caches.open(CACHE).then((cache) => cache.put(request, copy));
            }
            return response;
          }),
      ),
    );
  }
});

// A notification shown while the app was in the background: bring the app
// back, focusing an open window rather than opening another.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(async (windows) => {
        const chatId = event.notification.data?.chatId;
        const hash =
          typeof chatId === "string"
            ? new URLSearchParams({ chat: chatId }).toString()
            : "";
        const target = new URL(self.registration.scope);
        target.hash = hash;
        const open = windows.find((client) => {
          const url = new URL(client.url);
          return (
            url.origin === target.origin && url.pathname === target.pathname
          );
        });
        if (!open) return self.clients.openWindow(target.href);
        if (hash) open.postMessage({ type: "open-notification-chat", chatId });
        return open.focus();
      }),
  );
});
