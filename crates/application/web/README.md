# Remote web application

The web build reuses the desktop UI and connects directly to an authenticated remote daemon. The static host does not proxy daemon requests or receive access tokens.

```sh
bun run web:build
bun run --cwd crates/application web:preview
```

The remote domain stays on Vercel. Set the existing Vercel project’s root to `crates/application`; the checked-in `vercel.json` builds `dist-web` with security headers and SPA routing. Link the repository root to that existing project using `vercel link --project amarcode-remote --scope amarjays-projects`, then deploy with `bun run web:deploy` from the repository root. This requires Vercel authentication and access to the project that owns `remote.amarcode.amarjay.com`. No DNS changes are needed.


For frontend development, use `bun run web:dev` and open `/web.html`. Connect to a daemon with a trusted TLS certificate and explicitly allow the dev page's exact origin using `AMARCODE_WS_ALLOW_ORIGIN`. Production allows `https://remote.amarcode.amarjay.com` by default for ticket authentication. Desktop bearer authentication is unchanged.

The browser exchanges the access token through `POST /web/session` for a 30-second, origin-bound, single-use ticket. The ticket authenticates `/rpc` during the WebSocket handshake. Neither credential goes in a request URL. Launch links (`/#url=…&token=…`) carry the token only in the fragment, which the browser never sends and the page strips before connecting. The active session is kept in `sessionStorage` so reloads reconnect; saved connections live in `localStorage`, with the token only if the user ticks “Remember the token on this device”, and can be forgotten from the connect screen. Each RPC uses an independent socket; event subscriptions have their own socket and reuse the application's existing reconnect/snapshot recovery. Uncertain mutations are never automatically retried. Protocol and browser API versions are checked before opening the application.

Workspace defaults and pinned chats are scoped to the normalized daemon URL. Browser access grants the same authority as the daemon token; use only trusted daemon URLs and keep tokens private. The initial web release includes chats, approvals, queues, agents, files, and Git. Native SSH/X11 and an interactive browser terminal are outside this release.

The site is an installable PWA: `public/manifest.webmanifest`, icons in `public/icons/` (maskable and Apple icons are full-bleed), and `web/sw.js`, which `scripts/finalize-web.ts` copies into `dist-web` with a per-build cache name. The worker only handles same-origin requests: pages are network-first with the cached shell as an offline fallback, and `/assets/` and `/icons/` are cache-first. Daemon traffic is never intercepted. It is registered only in production builds.
