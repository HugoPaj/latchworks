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
  build: { target: "es2022", outDir: "dist" },
});
