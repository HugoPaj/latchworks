// The running Latchworks's version (Node): the hardened macros' toolchain, the run versions
// (core/versions-node.ts) and whether a plug-in fits (core/plugins-installed.ts).

import { readFileSync } from "node:fs";

let appVersionCache: string | null = null;

/**
 * This checkout's or app's version: LATCHWORKS_APP_VERSION (the MCP server's single executable
 * sets it to the version it was built from, tools/build-mcp.ts; the desktop app passes its own),
 * else app/package.json's, else "dev".
 */
export function appVersion(): string {
  if (process.env.LATCHWORKS_APP_VERSION) return process.env.LATCHWORKS_APP_VERSION;
  if (appVersionCache) return appVersionCache;
  try {
    appVersionCache = String(JSON.parse(readFileSync(new URL("../app/package.json", import.meta.url), "utf8")).version ?? "dev");
  } catch {
    appVersionCache = "dev";
  }
  return appVersionCache;
}
