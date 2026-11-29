// Latchworks relay, as a module: passes live edits between the people working on the same
// project. server.js runs it from the command line; the Latchworks MCP executable runs it for
// the app's "Host a relay on this computer" button (`latchworks mcp --relay`).
//
// A room is one shared project. The first person to open a room sets its key; everyone
// else must present the same key. The relay keeps each room's merged document so that
// people who join later, or reconnect after being offline, catch up.
//
// It speaks the Yjs sync and awareness protocols over WebSocket (binary frames), after a
// one-line JSON handshake (text frames). It never logs room keys or design data.
//
// Licence: Apache-2.0.

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

/** Defaults of every setting; the command line and LATCHWORKS_RELAY_* override them in server.js. */
export const DEFAULTS = {
  port: 5245,
  host: "127.0.0.1",
  /** Folder to keep rooms in across restarts. Without it rooms live in memory only. */
  data: "",
  /** Largest single message, in bytes. */
  maxMessage: 8 * 1024 * 1024,
  /** Largest stored document per room, in bytes. */
  maxDocument: 64 * 1024 * 1024,
  maxPeople: 32,
  maxRooms: 2000,
  /** Sustained messages per second per connection, with a burst of ten times that. */
  rate: 120,
  /** Minutes an empty room is kept in memory. */
  idleMinutes: 60,
};

/**
 * Starts a relay. Resolves once it listens, with the port it got (pass port 0 for any free
 * one) and a function that saves every room and stops it.
 */
export function startRelay(options = {}) {
  const config = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const ROOM_ID = /^[A-Za-z0-9_-]{8,64}$/;
  const hashKey = (key) => createHash("sha256").update(`latchworks-relay:${key}`).digest();

  /** @type {Map<string, Room>} */
  const rooms = new Map();

  class Room {
    constructor(id, keyHash) {
      this.id = id;
      this.keyHash = keyHash;
      this.doc = new Y.Doc();
      this.awareness = new awarenessProtocol.Awareness(this.doc);
      this.awareness.setLocalState(null);
      /** @type {Map<import("ws").WebSocket, Set<number>>} connection -> awareness ids it controls */
      this.conns = new Map();
      this.bytes = 0;
      this.emptySince = Date.now();
      this.saveTimer = null;

      this.doc.on("update", (update, origin) => {
        this.bytes += update.byteLength;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_SYNC);
        syncProtocol.writeUpdate(enc, update);
        this.broadcast(encoding.toUint8Array(enc), origin);
        this.scheduleSave();
      });
      this.awareness.on("update", ({ added, updated, removed }, origin) => {
        const changed = added.concat(updated, removed);
        const controlled = this.conns.get(origin);
        if (controlled) {
          for (const id of added) controlled.add(id);
          for (const id of removed) controlled.delete(id);
        }
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
        this.broadcast(encoding.toUint8Array(enc), null);
      });
    }

    broadcast(message, except) {
      for (const ws of this.conns.keys()) if (ws !== except && ws.readyState === 1) ws.send(message);
    }

    scheduleSave() {
      if (!config.data || this.saveTimer) return;
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        this.save();
      }, 2000);
    }

    save() {
      if (!config.data) return;
      try {
        const state = Y.encodeStateAsUpdate(this.doc);
        this.bytes = state.byteLength;
        const file = join(config.data, `${this.id}.room`);
        const header = Buffer.from(JSON.stringify({ format: "latchworks.room/0", key: this.keyHash.toString("hex") }) + "\n");
        writeFileSync(`${file}.tmp`, Buffer.concat([header, state]));
        renameSync(`${file}.tmp`, file);
      } catch (e) {
        console.error(`could not save a room: ${e.message}`);
      }
    }

    static load(id) {
      if (!config.data) return null;
      const file = join(config.data, `${id}.room`);
      if (!existsSync(file)) return null;
      try {
        const raw = readFileSync(file);
        const nl = raw.indexOf(10);
        const header = JSON.parse(raw.subarray(0, nl).toString());
        const room = new Room(id, Buffer.from(header.key, "hex"));
        Y.applyUpdate(room.doc, raw.subarray(nl + 1), "load");
        room.bytes = raw.byteLength - nl - 1;
        return room;
      } catch (e) {
        console.error(`could not read a saved room: ${e.message}`);
        return null;
      }
    }
  }

  function refuse(ws, reason) {
    try {
      ws.send(JSON.stringify({ t: "error", reason }));
    } catch {}
    ws.close(4401, reason);
  }

  function join_(ws, hello) {
    const id = String(hello.room ?? "");
    const key = String(hello.key ?? "");
    if (!ROOM_ID.test(id) || key.length < 16 || key.length > 200) return refuse(ws, "bad-link"), null;
    let room = rooms.get(id) ?? Room.load(id);
    const hash = hashKey(key);
    if (room) {
      if (!timingSafeEqual(room.keyHash, hash)) return refuse(ws, "wrong-key"), null;
      if (room.conns.size >= config.maxPeople) return refuse(ws, "room-full"), null;
    } else {
      if (rooms.size >= config.maxRooms) return refuse(ws, "server-full"), null;
      room = new Room(id, hash);
    }
    rooms.set(id, room);
    room.conns.set(ws, new Set());
    ws.send(JSON.stringify({ t: "ok", people: room.conns.size }));

    // Sync step 1, then everyone's presence.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, room.doc);
    ws.send(encoding.toUint8Array(enc));
    const states = room.awareness.getStates();
    if (states.size > 0) {
      const a = encoding.createEncoder();
      encoding.writeVarUint(a, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(room.awareness, [...states.keys()]));
      ws.send(encoding.toUint8Array(a));
    }
    return room;
  }

  function leave(ws, room) {
    const controlled = room.conns.get(ws);
    room.conns.delete(ws);
    if (controlled?.size) awarenessProtocol.removeAwarenessStates(room.awareness, [...controlled], null);
    if (room.conns.size === 0) {
      room.emptySince = Date.now();
      if (room.saveTimer) {
        clearTimeout(room.saveTimer);
        room.saveTimer = null;
      }
      room.save();
    }
  }

  function onMessage(ws, room, data) {
    const dec = decoding.createDecoder(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const type = decoding.readVarUint(dec);
    if (type === MESSAGE_SYNC) {
      if (room.bytes > config.maxDocument) return refuse(ws, "room-too-large");
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.readSyncMessage(dec, enc, room.doc, ws);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
    } else if (type === MESSAGE_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(room.awareness, decoding.readVarUint8Array(dec), ws);
    }
  }

  const http = createServer((req, res) => {
    // A plain page so that a browser, a load balancer or a health check gets an answer.
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(`Latchworks relay\nrooms open: ${rooms.size}\n`);
  });
  const wss = new WebSocketServer({ server: http, maxPayload: config.maxMessage });

  wss.on("connection", (ws) => {
    /** @type {Room | null} */
    let room = null;
    let tokens = config.rate * 10;
    let last = Date.now();
    ws.isAlive = true;
    ws.on("pong", () => (ws.isAlive = true));
    const hurry = setTimeout(() => !room && refuse(ws, "no-hello"), 10_000);

    ws.on("message", (data, isBinary) => {
      const now = Date.now();
      tokens = Math.min(config.rate * 10, tokens + ((now - last) / 1000) * config.rate);
      last = now;
      if (--tokens < 0) return refuse(ws, "too-fast");
      try {
        if (!room) {
          if (isBinary) return refuse(ws, "no-hello");
          const hello = JSON.parse(data.toString());
          if (hello.t !== "hello") return refuse(ws, "no-hello");
          room = join_(ws, hello);
          return;
        }
        if (!isBinary) return; // "ping" keep-alives from clients
        onMessage(ws, room, data);
      } catch {
        refuse(ws, "bad-message");
      }
    });
    ws.on("close", () => {
      clearTimeout(hurry);
      if (room) leave(ws, room);
    });
    ws.on("error", () => {});
  });

  // Drop dead connections, and rooms nobody has used for a while.
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    // The running size counts every update; measure the real document before refusing anyone.
    for (const room of rooms.values()) if (room.bytes > config.maxDocument / 2) room.bytes = Y.encodeStateAsUpdate(room.doc).byteLength;
    const cutoff = Date.now() - config.idleMinutes * 60_000;
    for (const [id, room] of rooms) {
      if (room.conns.size === 0 && room.emptySince < cutoff) {
        room.doc.destroy();
        rooms.delete(id);
      }
    }
  }, 20_000);

  if (config.data) mkdirSync(config.data, { recursive: true });
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(config.port, config.host, () => {
      const port = http.address().port;
      const close = () =>
        new Promise((done) => {
          clearInterval(sweep);
          for (const room of rooms.values()) room.save();
          for (const ws of wss.clients) ws.close(1001, "restarting");
          http.close(() => done());
          setTimeout(done, 1000).unref();
        });
      resolve({ port, host: config.host, url: `ws://${config.host}:${port}`, data: config.data, close });
    });
  });
}
