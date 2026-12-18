import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    ...(process.env.VITE_AMARBOT_VOICE === "1"
      ? {
          proxy: {
            "^/amarbot/offer(?:\\?|$)": {
              target: "http://127.0.0.1:8788",
              changeOrigin: false,
              rewrite: (url: string) => url.replace(/^\/amarbot/, ""),
            },
          },
        }
      : {}),
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "es2022",
    sourcemap: mode !== "web",
    // A strict CSP (`script-src 'self'`) rejects data: URLs, so the AmarBot
    // capture worklet must stay a real file rather than be inlined.
    assetsInlineLimit: (file: string) =>
      file.endsWith("-worklet.js") ? false : undefined,
    ...(mode === "web"
      ? {
          outDir: "dist-web",
          rollupOptions: { input: path.resolve(__dirname, "web.html") },
        }
      : {}),
  },
}));
