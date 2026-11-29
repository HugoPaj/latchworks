// The Yjs modules the MCP server needs to join a live session. From a checkout they come from
// the app's own copies (app/node_modules), so shared.ts and the protocols share one Yjs
// instance. tools/build-mcp.ts swaps this file for static imports of the same modules when it
// compiles the server into the desktop app's single executable.

const APP_MODULES = () => new URL("../app/node_modules/", import.meta.url);
const appModule = (spec: string): Promise<unknown> => import(new URL(spec, APP_MODULES()).href);

export async function loadYjs() {
  return {
    Y: (await appModule("yjs/dist/yjs.mjs")) as typeof import("yjs"),
    syncProtocol: (await appModule("y-protocols/sync.js")) as typeof import("y-protocols/sync"),
    awarenessProtocol: (await appModule("y-protocols/awareness.js")) as typeof import("y-protocols/awareness"),
    encoding: (await appModule("lib0/encoding.js")) as typeof import("lib0/encoding"),
    decoding: (await appModule("lib0/decoding.js")) as typeof import("lib0/decoding"),
  };
}
