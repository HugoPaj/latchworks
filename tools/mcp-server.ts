// Latchworks MCP server: lets any MCP-capable AI agent design, simulate, optimize, lay out
// and tape out ICs with Latchworks' real engines. Zero dependencies beyond the repo.
//
//   node tools/mcp-server.ts --project <dir>                       the project in that folder
//   node tools/mcp-server.ts --session ws://host:port#room.key     live multiplayer peer (Yjs)
//   node tools/mcp-server.ts                                       the project open in the app, else a scratch project
//   options: --name "Latchworks AI"  --pdk sky130 (new projects)  --out <dir> (tapeout files)  --no-app
//
// When the Latchworks desktop app on this computer has the project open, the server attaches
// to it (tools/app-link.ts) and edits it live, like a person in a live session: changes show
// up in the window at once and the app's undo takes them back. When the app is not running
// (or has another project open) it reads and writes the folder, and the app reloads the
// folder when it notices. It keeps looking for the app, so opening it later works too.
//
// Transport: JSON-RPC 2.0 over stdio, newline-delimited or Content-Length framed (auto-detected
// per message, answered in the same framing). Logs go to stderr only.
//
// In --session mode the server joins a relay room (relay/server.js) as a peer: it reads and
// writes the shared project through SharedProject (app/src/collab/shared.ts), so every edit
// shows up live in everyone's editor, and it publishes its presence (name, colour, cursor and
// selection on the parts it edits) over the Awareness protocol.
//
// The server is split by concern: mcp-core.ts (types and shared helpers), mcp-tools-*.ts (one
// file per tool family, listed in order by mcp-tools.ts; schemas in mcp-schemas.ts),
// mcp-session.ts (project stores and live sessions), mcp-rpc.ts (JSON-RPC dispatch and stdio).
// This file creates the server and runs it from the command line.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { detectAnalogMotifs, ExperimentManager } from "../core/agent-ops.ts";
import { readProjectDir } from "./cli.ts";
import { type McpServerOptions, type Store, type Live, type McpServer, pdkOf, newProject } from "./mcp-core.ts";
import { TOOLS } from "./mcp-tools.ts";
import { connectSession, DEFAULT_NAME, dirStore, ensureAppLink, lazyStore, memoryStore, parseSessionLink } from "./mcp-session.ts";
import { serveStdio } from "./mcp-rpc.ts";
import { folderExperiments } from "./experiment-store.ts";

export { SERVER_NAME, SERVER_VERSION, type McpServer, type McpServerOptions } from "./mcp-core.ts";
export { TOOL_NAMES } from "./mcp-tools.ts";
export { agentNameOf, ensureAppLink, parseSessionLink } from "./mcp-session.ts";
export { handleJsonRpc, reviewing, serveStdio, type JsonRpcMessage } from "./mcp-rpc.ts";
export { detectAnalogMotifs };

// ---------- server ----------

/** Creates a server over a project folder, an in-memory project, or a live session. */
export async function createMcpServer(opts: McpServerOptions = {}): Promise<McpServer> {
  const log = opts.log ?? ((s: string) => process.stderr.write(`[latchworks-mcp] ${s}\n`));
  const o = { ...opts, log };
  const pdkId = opts.pdk ?? "sky130";
  let store: Store;
  let live: Live | null = null;
  if (opts.session) {
    const seed = () => opts.project ?? (opts.projectDir && existsSync(join(resolve(opts.projectDir), "project.json")) ? readProjectDir(resolve(opts.projectDir)) : newProject(pdkId));
    const s = await connectSession(opts.session, opts.name ?? DEFAULT_NAME, seed, log, opts.plaintext ? { e2ee: false } : undefined);
    store = s.store;
    live = s.live;
  } else if (opts.projectDir) store = lazyStore(() => dirStore(opts.projectDir!, pdkId));
  else store = memoryStore(opts.project ?? newProject(pdkId));
  const server: McpServer = {
    opts: o,
    store,
    // Kept in the project folder (the one named, else the one the app has open), so a later
    // server process finds them; in memory when there is no folder.
    experiments: new ExperimentManager(pdkOf, () => {
      const dir = opts.session ? null : (opts.projectDir ?? server.appProject ?? null);
      return dir ? folderExperiments(dir) : null;
    }),
    runtime: new Map(),
    live,
    initialized: false,
    appLookedAt: 0,
    tools: TOOLS,
    async close() {
      // Cleared first, so the link closing does not send a closed server back to the folder
      // (which would write the project there again).
      const was = server.live;
      server.live = null;
      was?.close();
    },
  };
  // The app has the project open: edit it there rather than behind its back. Over stdio this
  // waits for `initialize`, which says what to call the agent.
  if (opts.name) await ensureAppLink(server);
  return server;
}

// ---------- command line ----------

type Argv = McpServerOptions & { help?: boolean; relay?: boolean; port?: number; host?: string; exitWithStdin?: boolean };

function parseArgv(argv: string[]): Argv {
  const o: Argv = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [k, inline] = a.startsWith("--") ? a.slice(2).split(/=(.*)/s, 2) : [a, undefined];
    const val = () => inline ?? argv[++i];
    if (k === "project") o.projectDir = val();
    else if (k === "session") o.session = val();
    else if (k === "name") o.name = val();
    else if (k === "pdk") o.pdk = val();
    else if (k === "out") o.outDir = val();
    else if (k === "no-app") o.appLink = false;
    else if (k === "plaintext") o.plaintext = true;
    else if (k === "relay") o.relay = true;
    else if (k === "port") o.port = Number(val());
    else if (k === "host") o.host = val();
    else if (k === "exit-with-stdin") o.exitWithStdin = true;
    else if (k === "help" || k === "h") o.help = true;
  }
  o.appLink ??= true;
  return o;
}

/** How this server is started: `node <checkout>/tools/mcp-server.ts`, or the app's bundled executable. */
function launchCommand(): string {
  if (process.env.LATCHWORKS_MCP_EXECUTABLE) return process.env.LATCHWORKS_MCP_EXECUTABLE;
  return `node ${resolve(import.meta.dirname, "mcp-server.ts")}`;
}

const usage = () => `Latchworks MCP server: lets an AI agent (Claude Code, Codex, Cursor, ...) design with Latchworks.
It speaks MCP (JSON-RPC 2.0) on stdin and stdout; your agent starts it, you do not run it yourself.

Usage:
  ${launchCommand()} [--project <dir>] [--name <agent name>] [options]

  --project <dir>   The project folder to work on. When the Latchworks app has it open, edits
                    appear live in the app window (and its undo takes them back); otherwise the
                    folder is read and written directly, and the app reloads it.
                    Without --project: the project open in the app, else a scratch project.
  --name <name>     Name shown in the app's Live peers list (default: your agent's, e.g. "Claude").
  --session <link>  Join a remote live session instead: ws://host:port#room.key.
  --no-app          Never attach to the running app; work on the folder only.
  --pdk <id>        PDK of a new project (default sky130).
  --out <dir>       Where tapeout bundles and GDS files go.
  --relay [--host 0.0.0.0] [--port 5245]
                    Host a relay for live sessions on this computer instead.
  --harden          Harden one block for the app: a JSON request on stdin, a JSON reply on stdout.
  --help            Show this help.

Claude Code:  claude mcp add latchworks -- ${launchCommand()} --project ./my-chip --name Claude
In the app, the "Connect AI agent" dialog gives the exact command for this computer.
`;

/**
 * `--relay`: host a relay for live sessions instead (relay/relay.js), e.g. for the app's "Host a
 * relay on this computer" button, which passes --exit-with-stdin so the relay stops with the app.
 */
async function hostRelay(o: Argv): Promise<never> {
  try {
    const { startRelay } = await import("../relay/relay.js");
    const relay = await startRelay({ port: Number.isFinite(o.port) ? o.port : 5245, host: o.host ?? "127.0.0.1" });
    process.stdout.write(`Latchworks relay listening on ${relay.url}\n`);
    const stop = async () => {
      await relay.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (o.exitWithStdin) {
      process.stdin.on("end", stop);
      process.stdin.on("close", stop);
      process.stdin.resume();
    }
    return await new Promise<never>(() => {});
  } catch (e) {
    process.stderr.write(`[latchworks-mcp] Could not host a relay: ${(e as Error).message}\n`);
    process.exit(2);
  }
}

/** Runs the server on stdio with command-line arguments (without the program name). */
export async function main(argv: string[]): Promise<never> {
  // The app's Harden button (app/src-tauri/src/macros.rs, tools/dev-backend.ts): one request on stdin, one JSON reply on stdout.
  if (argv[0] === "--harden") return (await import("./harden-request.ts")).runHardenCommand();
  const o = parseArgv(argv);
  if (o.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (o.relay) return hostRelay(o);
  try {
    const server = await createMcpServer(o);
    server.opts.log?.(`ready (${server.live && server.store.kind === "app" ? "live in the app" : server.store.kind}${o.projectDir ? ` ${resolve(o.projectDir)}` : ""}${o.session ? ` ${parseSessionLink(o.session)?.room}` : ""}), ${server.tools.length} tools`);
    await serveStdio(server);
    await server.close();
    process.exit(0);
  } catch (e) {
    process.stderr.write(`[latchworks-mcp] ${(e as Error).message}\n`);
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
