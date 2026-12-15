// Where the MCP server's project lives: in memory, in a project folder, or in a live session
// (a relay room, or the Latchworks app on this computer) joined as a Yjs peer with presence.

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Project } from "../core/model/types.ts";
import { readProjectDir, writeProjectDir } from "./cli.ts";
import { AppSocket, findApp, projectSignature, type AppInstance } from "./app-link.ts";
import { loadYjs } from "./mcp-yjs.ts";
import { decryptPayload, deriveRoomKeys, encryptPayload, frameAad, type RoomKeys } from "../app/src/collab/crypto.ts";
import { type Store, type Live, type McpServer, newProject } from "./mcp-core.ts";

// ---------- stores ----------

export function memoryStore(project: Project): Store {
  let p = project;
  return { kind: "memory", read: () => p, write: (n) => void (p = n) };
}

export function dirStore(dir: string, fallbackPdk: string): Store {
  const abs = resolve(dir);
  let p: Project;
  if (existsSync(join(abs, "project.json"))) p = readProjectDir(abs);
  else {
    mkdirSync(abs, { recursive: true });
    p = newProject(fallbackPdk);
    writeProjectDir(abs, p);
  }
  let seen = projectSignature(abs);
  return {
    kind: "project",
    // Someone else (the app, git, an editor) may have changed the folder since: read it again.
    read: () => {
      const now = projectSignature(abs);
      if (now !== seen && existsSync(join(abs, "project.json"))) {
        p = readProjectDir(abs);
        seen = now;
      }
      return p;
    },
    write: (n) => {
      p = n;
      writeProjectDir(abs, n);
      seen = projectSignature(abs);
    },
  };
}

/** A folder store opened on first use, so a server that attaches to the app never creates files. */
export function lazyStore(open: () => Store): Store {
  let s: Store | null = null;
  const get = () => (s ??= open());
  return {
    kind: "project",
    read: () => get().read(),
    write: (n) => get().write(n),
  };
}

// ---------- live session (Yjs peer) ----------

const COLORS = ["#7048e8", "#0ca678", "#e8590c", "#1c7ed6", "#d6336c", "#c2255c", "#5f3dc4", "#2b8a3e"];

/** "ws://host:port#room.key" -> its parts, or null. */
export function parseSessionLink(link: string): { relay: string; room: string; key: string } | null {
  const m = /^\s*(wss?:\/\/[^#\s]+)#([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{16,200})\s*$/.exec(link);
  return m ? { relay: m[1], room: m[2], key: m[3] } : null;
}

/** What a live session needs of a connection: a browser WebSocket, or an AppSocket to the app. */
export interface SocketLike {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((e: never) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_SNAPSHOT = 2;

export interface ConnectSessionOptions {
  e2ee?: boolean;
}

export async function connectSession(
  link: string,
  name: string,
  seed: () => Project,
  log: (s: string) => void,
  options?: ConnectSessionOptions,
): Promise<{ store: Store; live: Live }> {
  const parsed = parseSessionLink(link);
  if (!parsed) throw new Error(`Not a session link: ${link} (expected ws://host:port#room.key).`);
  const e2ee = options?.e2ee ?? true;
  const keys = e2ee ? await deriveRoomKeys(parsed.room, parsed.key) : null;
  const hello: Record<string, unknown> = e2ee
    ? { t: "hello", v: 1, room: parsed.room, key: keys!.authKey, e2ee: true }
    : { t: "hello", v: 1, room: parsed.room, key: parsed.key };
  return joinPeer(
    () => new WebSocket(parsed.relay) as unknown as SocketLike,
    hello,
    { where: parsed.relay, room: parsed.room, kind: "session", e2ee, keys },
    name,
    seed,
    log,
  );
}

/** Joins the project open in the Latchworks app on this computer. */
async function connectApp(app: AppInstance, projectDir: string | undefined, name: string, log: (s: string) => void): Promise<{ store: Store; live: Live }> {
  // findApp matched the folders with links and short names resolved: send the app's own spelling.
  void projectDir;
  return joinPeer(() => new AppSocket(app.port), { t: "hello", v: 1, key: app.key, project: app.project, name }, { where: `the Latchworks app (process ${app.pid})`, room: "app", kind: "app", e2ee: false, keys: null }, name, null, log);
}

const REFUSALS: Record<string, string> = {
  "wrong-key": "the key does not match",
  "wrong-mode": "this session requires a different encryption mode",
  "other-project": "the app has a different project open",
  "no-project": "the app has no project open",
  "project-closed": "the project was closed",
};

async function joinPeer(
  open: () => SocketLike,
  hello: Record<string, unknown>,
  at: { where: string; room: string; kind: "session" | "app"; e2ee: boolean; keys: RoomKeys | null },
  name: string,
  seed: (() => Project) | null,
  log: (s: string) => void,
): Promise<{ store: Store; live: Live }> {
  const { Y, syncProtocol, awarenessProtocol, encoding, decoding } = await loadYjs();
  const { SharedProject, writeProject } = await import("../app/src/collab/shared.ts");

  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  const awareness = new awarenessProtocol.Awareness(doc);
  const REMOTE = "remote";
  const ws = open();
  ws.binaryType = "arraybuffer";
  let accepted = false;
  let synced = false;
  let replayDone = !at.e2ee;
  let replayDoc: InstanceType<typeof Y.Doc> | null = null;
  let refused = "";
  let sendChain: Promise<void> = Promise.resolve();
  let recvChain: Promise<void> = Promise.resolve();
  const enqueueEncrypted = (type: number, payload: Uint8Array) => {
    sendChain = sendChain
      .then(async () => {
        if (ws.readyState !== 1 || !at.keys) return;
        const packet = await encryptPayload(at.keys.encKey, payload, frameAad(at.room, type));
        if (ws.readyState !== 1) return;
        const out = new Uint8Array(1 + packet.byteLength);
        out[0] = type;
        out.set(packet, 1);
        ws.send(out);
      })
      .catch(() => {});
  };
  const send = (type: number, write: (enc: import("lib0/encoding").Encoder) => void) => {
    if (ws.readyState !== 1) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, type);
    write(enc);
    ws.send(encoding.toUint8Array(enc));
  };
  const sendAwareness = (ids: number[]) => {
    if (at.e2ee) {
      if (ws.readyState === 1 && replayDone) enqueueEncrypted(MESSAGE_AWARENESS, awarenessProtocol.encodeAwarenessUpdate(awareness, ids));
      return;
    }
    send(MESSAGE_AWARENESS, (enc) => encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, ids)));
  };
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || !accepted) return;
    if (at.e2ee) {
      if (replayDone && ws.readyState === 1) enqueueEncrypted(MESSAGE_SYNC, update);
      return;
    }
    send(MESSAGE_SYNC, (enc) => syncProtocol.writeUpdate(enc, update));
  });
  awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === REMOTE) return;
    const mine = [...added, ...updated, ...removed].filter((id) => id === doc.clientID);
    if (mine.length && accepted) sendAwareness(mine);
  });
  const waiters: (() => void)[] = [];
  const wake = () => waiters.splice(0).forEach((f) => f());
  ws.onopen = () => ws.send(JSON.stringify(hello));
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      let msg: { t?: string; reason?: string; e2ee?: boolean } = {};
      try {
        msg = JSON.parse(e.data);
      } catch {}
      if (msg.t === "ok") {
        if (at.e2ee && msg.e2ee !== true) {
          refused = "wrong-mode";
          try {
            ws.close();
          } catch {}
          wake();
          return;
        }
        accepted = true;
        if (at.e2ee) {
          replayDoc = new Y.Doc();
          replayDone = false;
        } else {
          send(MESSAGE_SYNC, (enc) => syncProtocol.writeSyncStep1(enc, doc));
          const me = awareness.getLocalState();
          if (me) sendAwareness([doc.clientID]);
        }
      } else if (msg.t === "synced" && at.e2ee) {
        recvChain = recvChain
          .then(() => {
            const diff = replayDoc ? Y.encodeStateAsUpdate(doc, Y.encodeStateVector(replayDoc)) : Y.encodeStateAsUpdate(doc);
            replayDoc?.destroy();
            replayDoc = null;
            replayDone = true;
            if (diff.byteLength > 2 || (diff.byteLength === 2 && (diff[0] !== 0 || diff[1] !== 0))) {
              enqueueEncrypted(MESSAGE_SYNC, diff);
            }
            const me = awareness.getLocalState();
            if (me) enqueueEncrypted(MESSAGE_AWARENESS, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
            if (!synced) {
              synced = true;
              wake();
            }
          })
          .catch(() => {});
      } else if (msg.t === "error") {
        refused = msg.reason ?? "refused";
        wake();
      }
      return;
    }
    if (at.e2ee) {
      const raw = new Uint8Array(e.data as ArrayBuffer);
      if (raw.byteLength < 2 || !at.keys) return;
      const type = raw[0];
      const packet = raw.subarray(1);
      recvChain = recvChain
        .then(async () => {
          const plain = await decryptPayload(at.keys!.encKey, packet, frameAad(at.room, type));
          if (type === MESSAGE_SYNC || type === MESSAGE_SNAPSHOT) {
            if (replayDoc) Y.applyUpdate(replayDoc, plain, REMOTE);
            Y.applyUpdate(doc, plain, REMOTE);
          } else if (type === MESSAGE_AWARENESS) {
            awarenessProtocol.applyAwarenessUpdate(awareness, plain, REMOTE);
          }
        })
        .catch(() => {});
      return;
    }
    const dec = decoding.createDecoder(new Uint8Array(e.data as ArrayBuffer));
    const type = decoding.readVarUint(dec);
    if (type === MESSAGE_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      const kind = syncProtocol.readSyncMessage(dec, enc, doc, REMOTE);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      if (kind === syncProtocol.messageYjsSyncStep2 && !synced) {
        synced = true;
        wake();
      }
    } else if (type === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), REMOTE);
    }
  };
  let live: Live | null = null;
  ws.onclose = () => {
    replayDoc?.destroy();
    replayDoc = null;
    if (!synced) {
      refused ||= "closed";
      wake();
    } else {
      log(`${at.kind === "app" ? "app" : "session"}: connection to ${at.where} closed${refused ? ` (${REFUSALS[refused] ?? refused})` : ""}`);
      live?.onClosed?.();
    }
  };
  ws.onerror = () => {};
  const discard = () => {
    replayDoc?.destroy();
    replayDoc = null;
    awareness.destroy();
    shared.destroy();
    try {
      ws.close();
    } catch {}
    doc.destroy();
  };
  await new Promise<void>((resolveWait, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`Could not join ${at.where} (no answer in 10 s).`));
    }, 10_000);
    const check = () => {
      if (synced) (clearTimeout(timer), resolveWait());
      else if (refused) (clearTimeout(timer), reject(new Error(`${at.kind === "app" ? "The app" : "The relay"} refused the connection: ${REFUSALS[refused] ?? refused}.`)));
      else waiters.push(check);
    };
    check();
  }).catch((e) => {
    discard();
    throw e;
  });
  // Someone else's project arrives with the first sync; an empty room gets ours.
  if (!shared.ready()) {
    if (!seed) {
      discard();
      throw new Error(`${at.where} sent no project.`);
    }
    doc.transact(() => writeProject(doc, null, seed()), "agent");
  }
  const color = COLORS[doc.clientID % COLORS.length];
  awareness.setLocalState({ name, color, cell: shared.read().cells[0]?.id ?? "", pointer: null, selection: { parts: [], wires: [] }, tool: "select", agent: true });
  const beat = setInterval(() => ws.readyState === 1 && ws.send('{"t":"ping"}'), 25_000);
  beat.unref?.();
  log(at.kind === "app" ? `app: editing the project open in ${at.where} live, as "${name}"` : `session: joined room ${at.room} as "${name}" (client ${doc.clientID})`);

  // In a relay session the agent's edits wait for review while anyone there holds it on: every
  // peer receives every update and the relay cannot filter them, so the gate is ours, here. (On
  // the app, the window gives a reviewed agent a staging copy itself: app/src/collab/review.ts.)
  const review = at.kind === "session" ? new (await import("../app/src/collab/review-session.ts")).AgentReview(doc, { name: () => name, onNotice: (t) => log(`review: ${t}`) }) : null;
  const store: Store = review
    ? { kind: at.kind, read: () => review.read(), write: (next) => review.write(next, "agent") }
    : {
        kind: at.kind,
        read: () => shared.read(),
        write: (next) => doc.transact(() => writeProject(doc, shared.read(), next), "agent"),
      };
  live = {
    doc,
    awareness,
    ws,
    room: at.room,
    presence(cellId, partIds, tool = "place") {
      const cell = shared.read().cells.find((c) => c.id === cellId);
      let pointer: { x: number; y: number } | null = null;
      const parts = cell?.parts.filter((p) => partIds.includes(p.id)) ?? [];
      if (parts.length) pointer = { x: Math.round(parts.reduce((s, p) => s + p.x, 0) / parts.length) + 30, y: Math.round(parts.reduce((s, p) => s + p.y, 0) / parts.length) + 30 };
      awareness.setLocalState({ ...(awareness.getLocalState() ?? {}), name, color, cell: cellId, pointer, selection: { parts: partIds.slice(0, 50), wires: [] }, tool });
    },
    ...(review ? { review, reviewNote: () => review.note(), reviewNotices: () => review.takeNotices() } : {}),
    close() {
      clearInterval(beat);
      review?.destroy();
      try {
        awarenessProtocol.removeAwarenessStates(awareness, [doc.clientID], "leave");
      } catch {}
      awareness.destroy();
      shared.destroy();
      if (at.e2ee) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = sendChain.finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 500);
        });
        void Promise.race([done, timeout]).finally(() => {
          try {
            ws.close();
          } catch {}
          doc.destroy();
        });
      } else {
        try {
          ws.close();
        } catch {}
        doc.destroy();
      }
    },
  };
  return { store, live };
}

/**
 * Looks for the app with this server's project open and, when it is there, switches to
 * editing it live. When the app goes away the server goes back to the folder.
 */
export async function ensureAppLink(server: McpServer): Promise<void> {
  const o = server.opts;
  if (!o.appLink || o.session || o.project || server.live) return;
  const now = Date.now();
  if (now - server.appLookedAt < 1000) return;
  server.appLookedAt = now;
  const app = findApp(o.projectDir);
  if (!app) return;
  const log = o.log ?? (() => {});
  try {
    const { store, live } = await connectApp(app, o.projectDir, o.name ?? DEFAULT_NAME, log);
    server.store = store;
    server.live = live;
    server.appProject = app.project;
    server.runtime.clear();
    server.savedLayouts?.clear();
    live.onClosed = () => {
      if (server.live !== live) return;
      const dir = o.projectDir ?? app.project;
      const snapshot = dir ? null : store.read();
      live.close();
      server.live = null;
      server.runtime.clear();
      server.savedLayouts?.clear();
      // Back to the folder, which the app has been saving: read it afresh.
      server.store = dir ? dirStore(dir, o.pdk ?? "sky130") : memoryStore(snapshot!);
      server.appLookedAt = Date.now();
      log(`working on ${dir ? `the folder ${resolve(dir)}` : "a copy in memory"} until the app has the project open again`);
    };
  } catch (e) {
    log(`app: ${(e as Error).message} Working on the folder instead.`);
  }
}

export const DEFAULT_NAME = "Latchworks AI";

/** A friendly name for the MCP client that started this server. */
export function agentNameOf(clientInfo: unknown): string | undefined {
  const info = (clientInfo ?? {}) as { name?: unknown; title?: unknown };
  const name = `${typeof info.title === "string" ? info.title : ""} ${typeof info.name === "string" ? info.name : ""}`;
  for (const [re, friendly] of [[/claude/i, "Claude"], [/codex/i, "Codex"], [/cursor/i, "Cursor"], [/antigravity|gemini/i, "Gemini"], [/copilot|vscode/i, "Copilot"]] as const) if (re.test(name)) return friendly;
  const plain = (typeof info.title === "string" && info.title.trim()) || (typeof info.name === "string" && info.name.trim());
  return plain ? plain.slice(0, 40) : undefined;
}
