// Development mirror of app/src-tauri/src/agent_link.rs for the dev backend: accepts AI agents
// on this computer (MCP servers started with --project) and watches the open project's folder,
// so the browser build behaves like the desktop app. Events reach the page as server-sent
// events on /api/agentEvents. Started on first use, so tests that import the handlers do not
// open a port.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import type { ServerResponse } from "node:http";
import { decodeFrames, encodeFrame, liveDir, MAX_FRAME, PRE_AUTH_MAX_FRAME, projectSignature } from "./app-link.ts";

type Emit = (event: string, data: unknown) => void;

const subscribers = new Set<ServerResponse>();
const emit: Emit = (event, data) => {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) res.write(line);
};

interface State {
  port: number;
  key: string;
  file: string;
  conns: Map<number, Socket>;
  project: string | null;
  watch: { dir: string | null; known: string; told: string };
}
let state: State | null = null;
let starting: Promise<State> | null = null;

/** Names, sizes and times of the project's files (as agent_link.rs `signature`). */
export const signature = projectSignature;

const canon = (p: string) => {
  try {
    return realpathSync(resolve(p));
  } catch {
    return resolve(p);
  }
};

function advertise(s: State) {
  mkdirSync(liveDir(), { recursive: true, mode: 0o700 });
  const tmp = `${s.file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ format: "latchworks.live/0", pid: process.pid, port: s.port, key: s.key, project: s.project, updated: Date.now(), app: "dev" }), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, s.file);
}

function start(): Promise<State> {
  if (state) return Promise.resolve(state);
  starting ??= new Promise((resolveStart) => {
    const conns = new Map<number, Socket>();
    let next = 1;
    const key = randomBytes(32).toString("base64url");
    const server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      let conn = 0;
      const hurry = setTimeout(() => !conn && sock.destroy(), 5000);
      sock.setNoDelay(true);
      sock.on("data", (chunk) => {
        try {
          if (!conn && buf.length + chunk.length > PRE_AUTH_MAX_FRAME + 5) {
            sock.destroy();
            return;
          }
          buf = Buffer.concat([buf, chunk]);
          buf = decodeFrames(
            buf,
            (data) => {
              if (sock.writableEnded) return;
              if (!conn) {
                let hello: { t?: string; key?: string; name?: string; project?: string } = {};
                try {
                  hello = JSON.parse(data as string);
                } catch {}
                const given = Buffer.from(String(hello.key ?? ""));
                const want = Buffer.from(key);
                if (hello.t !== "hello" || given.length !== want.length || !timingSafeEqual(given, want)) {
                  sock.end(encodeFrame(JSON.stringify({ t: "error", reason: hello.t === "hello" ? "wrong-key" : "no-hello" })));
                  return;
                }
                conn = next++;
                conns.set(conn, sock);
                emit("agent-link", { conn, kind: "open", name: hello.name ?? null, project: hello.project ?? null });
                return;
              }
              emit("agent-link", typeof data === "string" ? { conn, kind: "text", text: data } : { conn, kind: "bin", data: Buffer.from(data).toString("base64") });
            },
            conn ? MAX_FRAME : PRE_AUTH_MAX_FRAME,
          );
        } catch {
          sock.destroy();
        }
      });
      sock.on("close", () => {
        clearTimeout(hurry);
        if (conn && conns.delete(conn)) emit("agent-link", { conn, kind: "close" });
      });
      sock.on("error", () => {});
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      state = { port, key, file: join(liveDir(), `${process.pid}.json`), conns, project: null, watch: { dir: null, known: "", told: "" } };
      const s = state;
      const forget = () => rmSync(s.file, { force: true });
      process.on("exit", forget);
      setInterval(() => {
        const dir = s.watch.dir;
        if (!dir) return;
        const now = signature(dir);
        if (now !== s.watch.told && now !== s.watch.known) {
          s.watch.told = now;
          emit("project-files-changed", { dir });
        }
      }, 700).unref();
      server.unref();
      resolveStart(s);
    });
  });
  return starting;
}

/** The page subscribes to agent and folder events. */
export function subscribe(res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  res.write(": latchworks\n\n");
  subscribers.add(res);
  res.on("close", () => {
    subscribers.delete(res);
    // The last page went away, as when the desktop app quits: agents go back to the folder.
    if (subscribers.size === 0 && state) {
      for (const sock of state.conns.values()) sock.end(encodeFrame(JSON.stringify({ t: "error", reason: "project-closed" })));
      state.conns.clear();
      state.project = null;
      state.watch.dir = null;
      advertise(state);
    }
  });
  void start();
}

/** True when another program changed `dir` (the watched folder) since the page read or wrote it. */
export function changedBehindOurBack(dir: string): boolean {
  const w = state?.watch;
  return !!w?.dir && canon(w.dir) === canon(dir) && signature(w.dir) !== w.known;
}

export function seen(dir: string) {
  const w = state?.watch;
  if (w?.dir && canon(w.dir) === canon(dir)) w.known = w.told = signature(w.dir);
}

export const agentHandlers: Record<string, (args: any) => unknown> = {
  agentLinkProject: async ({ dir }: { dir: string | null }) => {
    if (dir !== null && dir !== undefined && dir !== "") {
      if (typeof dir !== "string" || dir.includes("\0") || dir.split(/[\\/]/).includes("..")) {
        throw new Error("Invalid project directory path.");
      }
    }
    const s = await start();
    s.project = dir || null;
    s.watch.dir = s.project;
    s.watch.known = s.watch.told = s.project ? signature(s.project) : "";
    advertise(s);
    return null;
  },
  agentLinkSend: ({ conn, text, data }: { conn: number; text?: string; data?: string }) => {
    const sock = state?.conns.get(conn);
    if (sock && !sock.destroyed) sock.write(encodeFrame(text !== undefined ? text : new Uint8Array(Buffer.from(data ?? "", "base64"))));
    return null;
  },
  agentLinkClose: ({ conn, reason }: { conn: number; reason: string }) => {
    const sock = state?.conns.get(conn);
    state?.conns.delete(conn);
    sock?.end(encodeFrame(JSON.stringify({ t: "error", reason })));
    return null;
  },
};

let relay: { child: ChildProcess; url: string } | null = null;
let relayExitHooked = false;

/** As `host_relay` in main.rs: a relay on this computer, through the MCP server's --relay. */
export async function hostRelay(): Promise<string> {
  if (relay && relay.child.exitCode === null) return relay.url;
  const child = spawn(process.execPath, [join(import.meta.dirname, "mcp-server.ts"), "--relay", "--host", "0.0.0.0", "--port", "0", "--exit-with-stdin"], { stdio: ["pipe", "pipe", "inherit"] });
  const port = await new Promise<number>((ok, fail) => {
    child.stdout!.once("data", (d) => {
      const m = /listening on ws:\/\/[^:]+:(\d+)/.exec(String(d));
      if (m) ok(Number(m[1]));
      else fail(new Error(`The relay did not start: ${String(d).trim()}`));
    });
    child.once("exit", (code) => fail(new Error(`The relay stopped (exit ${code}). Run npm ci in relay/.`)));
  });
  if (!relayExitHooked) {
    relayExitHooked = true;
    process.on("exit", () => {
      try {
        relay?.child.kill();
      } catch {}
    });
  }
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1";
  relay = { child, url: `ws://${lan}:${port}` };
  return relay.url;
}
