// Finding the Latchworks desktop app on this computer and talking to it, for the MCP server.
//
// While the app runs it listens on 127.0.0.1 and writes `<home>/.latchworks/live/<pid>.json`:
//   { "format": "latchworks.live/0", "pid": 1234, "port": 50123, "key": "…", "project": "/abs/dir" | null, "updated": 1700000000000 }
// (app/src-tauri/src/agent_link.rs). The file is readable only by its owner; the key in it
// proves the connecting program runs as the same user.
//
// Wire format, both ways: frames of [u32 big-endian payload length][u8 kind][payload], kind 0
// is UTF-8 JSON text and kind 1 is a binary Yjs message (0 sync, 1 awareness, as with the
// relay). The first frame from the agent is {"t":"hello","v":1,"key","project","name"}; the
// app answers {"t":"ok"} or {"t":"error","reason"} and the Yjs exchange follows.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { normalizePath } from "../app/src/collab/paths.ts";
import { isSafeRtlFileName, RTL_DIR } from "../app/src/model/digital-files.ts";

export interface AppInstance {
  pid: number;
  port: number;
  key: string;
  /** The project folder open in that window, or null on the start screen. */
  project: string | null;
  updated: number;
  file: string;
}

/** Where running apps advertise themselves (LATCHWORKS_LIVE_DIR overrides it, for tests). */
export function liveDir(): string {
  return process.env.LATCHWORKS_LIVE_DIR || join(homedir(), ".latchworks", "live");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else, which a file in our home cannot be.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A folder as the app would compare it: absolute, symlinks resolved where possible. */
export function canonicalDir(dir: string): string {
  let abs = resolve(dir);
  try {
    abs = realpathSync.native(abs);
  } catch {}
  return normalizePath(abs);
}

/** Running app windows, newest first. Files of apps that are gone are ignored. */
export function listApps(dir = liveDir()): AppInstance[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: AppInstance[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const j = JSON.parse(readFileSync(file, "utf8"));
      if (j.format !== "latchworks.live/0" || !Number.isInteger(j.port) || typeof j.key !== "string" || !Number.isInteger(j.pid)) continue;
      if (!alive(j.pid)) continue;
      out.push({ pid: j.pid, port: j.port, key: j.key, project: typeof j.project === "string" && j.project ? j.project : null, updated: Number(j.updated) || 0, file });
    } catch {}
  }
  return out.sort((a, b) => b.updated - a.updated);
}

/**
 * The app window that has `projectDir` open; without a folder, the most recently active window
 * with any project open.
 */
export function findApp(projectDir: string | undefined, dir = liveDir()): AppInstance | null {
  const apps = listApps(dir).filter((a) => a.project);
  if (!projectDir) return apps[0] ?? null;
  const want = canonicalDir(projectDir);
  return apps.find((a) => canonicalDir(a.project!) === want) ?? null;
}

const HEADER = 5;
export const MAX_FRAME = 256 * 1024 * 1024;
/** Cap for the unauthenticated hello frame before the shared key is checked. */
export const PRE_AUTH_MAX_FRAME = 64 * 1024;

/** Names, sizes and modification times of a project's files (`project.json`, `cells/*.json`, `results/*.json`, the RTL in `rtl/`). */
export function projectSignature(dir: string): string {
  const rows: string[] = [];
  const add = (rel: string) => {
    try {
      const st = statSync(join(dir, rel));
      rows.push(`${rel}:${st.size}:${st.mtimeMs}`);
    } catch {}
  };
  add("project.json");
  for (const sub of ["cells", "results"]) {
    try {
      for (const n of readdirSync(join(dir, sub)).filter((n) => n.endsWith(".json")).sort()) add(`${sub}/${n}`);
    } catch {}
  }
  // The RTL files, which another editor may change (as agent_link.rs `signature`).
  try {
    for (const n of readdirSync(join(dir, RTL_DIR)).filter((n) => isSafeRtlFileName(n)).sort()) add(`${RTL_DIR}/${n}`);
  } catch {}
  return rows.join("|");
}

export function encodeFrame(data: string | Uint8Array): Buffer {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const head = Buffer.alloc(HEADER);
  head.writeUInt32BE(body.length, 0);
  head[4] = typeof data === "string" ? 0 : 1;
  return Buffer.concat([head, body]);
}

/** Splits a byte stream into frames; returns the bytes left over. */
export function decodeFrames(buf: Buffer, each: (data: string | ArrayBuffer) => void, maxFrame = MAX_FRAME): Buffer {
  while (buf.length >= HEADER) {
    const len = buf.readUInt32BE(0);
    if (len > maxFrame) throw new Error("frame too large");
    if (buf.length < HEADER + len) break;
    const body = buf.subarray(HEADER, HEADER + len);
    each(buf[4] === 0 ? body.toString("utf8") : body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer);
    buf = buf.subarray(HEADER + len);
  }
  return buf;
}

/**
 * A connection to the app with the shape of a browser WebSocket (readyState, send, close,
 * onopen/onmessage/onclose), so the live-session code drives it like a relay connection.
 */
export class AppSocket {
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private socket: Socket;
  private buf = Buffer.alloc(0);

  constructor(port: number, host = "127.0.0.1") {
    this.socket = connect({ port, host });
    this.socket.setNoDelay(true);
    this.socket.on("connect", () => {
      this.readyState = 1;
      this.onopen?.();
    });
    this.socket.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      try {
        this.buf = decodeFrames(this.buf, (data) => this.onmessage?.({ data }));
      } catch {
        this.socket.destroy();
      }
    });
    this.socket.on("error", (e) => this.onerror?.(e));
    this.socket.on("close", () => {
      this.readyState = 3;
      this.onclose?.();
    });
  }

  send(data: string | Uint8Array) {
    if (this.readyState === 1) this.socket.write(encodeFrame(data));
  }

  close() {
    this.readyState = 2;
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 200).unref?.();
  }
}
