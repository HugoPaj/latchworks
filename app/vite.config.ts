import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;

// The ports can be moved so several checkouts can run their servers side by side.
const uiPort = Number(process.env.LATCHWORKS_UI_PORT ?? 5173);
const apiPort = Number(process.env.LATCHWORKS_API_PORT ?? 5174);

export default defineConfig({
  plugins: [react()],
  define: { __APP_VERSION__: JSON.stringify(version) },
  clearScreen: false,
  server: { port: uiPort, strictPort: true, fs: { allow: [".."] }, proxy: { "/api": `http://127.0.0.1:${apiPort}` } },
  build: {
    target: "es2022",
    outDir: "dist",
    rollupOptions: {
      output: {
        // Libraries in chunks of their own: they change less often than the app, so an update
        // re-downloads less, and the entry chunk is only the app. Workspaces and dialogs are split
        // by React.lazy (screens/Editor.tsx, ui/Modals.tsx).
        manualChunks(id: string) {
          if (!id.includes("/node_modules/")) return undefined;
          if (/\/node_modules\/(react|react-dom|scheduler|zustand|use-sync-external-store)\//.test(id)) return "vendor-react";
          if (/\/node_modules\/(yjs|y-protocols|lib0)\//.test(id)) return "vendor-yjs";
          return undefined;
        },
      },
    },
  },
});
