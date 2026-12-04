// Latchworks relay, as a module: passes live edits between the people working on the same
// project. server.js runs it from the command line; the Latchworks MCP executable runs it for
// the app's "Host a relay on this computer" button (`latchworks mcp --relay`).
//
// A room is one shared project. The first person to open a room sets its key; everyone
// else must present the same key. In E2EE mode (`hello.e2ee === true`), the relay stores and
// replays opaque encrypted update frames and broadcasts encrypted awareness frames without
// inspecting or decrypting Yjs state. Plaintext mode is preserved when `hello.e2ee` is
// absent or false. It never logs room keys or design data.
//
// Licence: Apache-2.0.

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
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
const MESSAGE_SNAPSHOT = 2;
const E2EE_PACKET_VERSION = 1;
const E2EE_MIN_PACKET_BYTES = 1 + 12 + 16; // version + 96-bit IV + 128-bit GCM tag
const E2EE_MIN_SYNC_CIPHERTEXT = 1;
const E2EE_MIN_SNAPSHOT_CIPHERTEXT = 2; // smallest valid Yjs update is 2 bytes ([0, 0])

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
  /** Largest combined document bytes across all rooms held in memory. */
  maxTotalBytes: 512 * 1024 * 1024,
  maxPeople: 32,
  maxRooms: 2000,
  /** Maximum concurrent WebSocket connections across the relay. */
  maxConnections: 1024,
  /** Maximum concurrent WebSocket connections from a single IP address. */
  maxConnectionsPerIp: 32,
  /** Largest awareness message payload, in bytes. */
  maxAwareness: 64 * 1024,
  /** Maximum awareness client IDs controlled by a single connection. */
  maxAwarenessClients: 16,
  /** Sustained messages per second per connection, with a burst of ten times that. */
  rate: 120,
  /** Minutes an empty room is kept in memory. */
  idleMinutes: 60,
  /**
   * Behind a reverse proxy (nginx, Caddy, a load balancer) every connection comes from the
   * proxy's address, so the per-address limit would count everyone as one. With this on, the
   * client's address is read from X-Forwarded-For instead. Leave it off when people connect to
   * the relay directly: anyone can send that header.
   */
  trustProxy: false,
};

/**
 * The address a connection counts against for the per-address limit: the socket's peer, or with
 * `trustProxy` the last address in X-Forwarded-For (the one the trusted proxy added; earlier
 * entries come from the client and could be anything).
 */
export function clientAddress(req, trustProxy = false) {
  const socketIp = req?.socket?.remoteAddress || "unknown";
  if (!trustProxy) return socketIp;
  const header = req?.headers?.["x-forwarded-for"];
  const value = Array.isArray(header) ? header.join(",") : header;
  if (!value) return socketIp;
  const hops = String(value).split(",").map((h) => h.trim()).filter(Boolean);
  return hops.at(-1) || socketIp;
}

function awarenessExceedsLimit(update, controlled, maxClients) {
  const dec = decoding.createDecoder(update);
  const len = decoding.readVarUint(dec);
  if (len > maxClients * 4) return true;
  const next = new Set(controlled);
  for (let i = 0; i < len; i++) {
    const clientId = decoding.readVarUint(dec);
    decoding.readVarUint(dec); // clock
    const stateJson = decoding.readVarString(dec);
    if (stateJson === "null") next.delete(clientId);
    else next.add(clientId);
  }
  return next.size > maxClients;
}

/**
 * Starts a relay. Resolves once it listens, with the port it got (pass port 0 for any free
 * one) and a function that saves every room and stops it.
 */
export function startRelay(options = {}) {
  const config = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
  const ROOM_ID = /^[A-Za-z0-9_-]{8,64}$/;
  const hashKey = (key) => createHash("sha256").update(`latchworks-relay:${key}`).digest();
  const measureThreshold = Math.min(1024 * 1024, Math.max(1024, Math.floor(config.maxDocument / 8)));

  /** @type {Map<string, Room>} */
  const rooms = new Map();
  let totalBytes = 0;
  let totalConnections = 0;
  /** @type {Map<string, number>} */
  const connectionsByIp = new Map();
  let closing = false;

  function adjustBytes(room, nextBytes) {
    totalBytes += nextBytes - room.bytes;
    room.bytes = nextBytes;
  }

  class Room {
    constructor(id, keyHash, e2ee = false) {
      this.id = id;
      this.keyHash = keyHash;
      this.e2ee = e2ee;
      /** @type {Map<import("ws").WebSocket, Set<number>>} connection -> awareness ids it controls */
      this.conns = new Map();
      this.bytes = 0;
      this.bytesSinceMeasure = 0;
      this.emptySince = Date.now();
      this.saveTimer = null;
      this.saving = false;
      this.saveAgain = false;
      /** @type {Promise<void> | null} */
      this.savePromise = null;
      this.dirty = false;
      this.destroyed = false;

      if (e2ee) {
        this.doc = null;
        this.awareness = null;
        /** @type {{ seq: number, sender: import("ws").WebSocket | null, buf: Buffer }[]} opaque [type, ...encryptedPacket] frames */
        this.frames = [];
        this.seq = 0;
        /** @type {Map<import("ws").WebSocket, Buffer>} latest opaque awareness frame per peer */
        this.e2eeAwareness = new Map();
        /** @type {Map<import("ws").WebSocket, { baseSeq: number, baseCount: number, broadcastSeqs: number[], capped: boolean }>} */
        this.e2eeState = new Map();
      } else {
        this.frames = null;
        this.e2eeAwareness = null;
        this.e2eeState = null;
        this.doc = new Y.Doc();
        this.awareness = new awarenessProtocol.Awareness(this.doc);
        this.awareness.setLocalState(null);

        this.doc.on("update", (update, origin) => {
          if (origin === "load" || this.destroyed) return;
          adjustBytes(this, this.bytes + update.byteLength);
          this.bytesSinceMeasure += update.byteLength;
          this.dirty = true;
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MESSAGE_SYNC);
          syncProtocol.writeUpdate(enc, update);
          this.broadcast(encoding.toUint8Array(enc), origin);
          this.scheduleSave();
        });
        this.awareness.on("update", ({ added, updated, removed }, origin) => {
          if (this.destroyed) return;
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
    }

    broadcast(message, except, seq = 0) {
      const slow = [];
      for (const ws of this.conns.keys()) {
        if (ws === except || ws.readyState !== 1) continue;
        if (ws.bufferedAmount > config.maxMessage) {
          slow.push(ws);
          continue;
        }
        ws.send(message);
        if (seq > 0 && this.e2eeState) {
          const st = this.e2eeState.get(ws);
          if (st) {
            if (st.broadcastSeqs.length < 10_000) st.broadcastSeqs.push(seq);
            else st.capped = true;
          }
        }
      }
      for (const ws of slow) {
        leave(ws, this);
        try {
          ws.terminate();
        } catch {}
      }
    }

    scheduleSave() {
      if (!config.data || this.saveTimer || this.destroyed || closing) return;
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        void this.save();
      }, 2000);
    }

    serialize() {
      if (this.e2ee) {
        const header = Buffer.from(JSON.stringify({ format: "latchworks.room/1", e2ee: true, key: this.keyHash.toString("hex") }) + "\n");
        const parts = [header];
        let payloadBytes = 0;
        for (const { buf: frame } of this.frames) {
          const len = Buffer.allocUnsafe(4);
          len.writeUInt32BE(frame.byteLength, 0);
          parts.push(len, frame);
          payloadBytes += frame.byteLength - 1;
        }
        return { buf: Buffer.concat(parts), bytes: payloadBytes };
      }
      const state = Y.encodeStateAsUpdate(this.doc);
      const header = Buffer.from(JSON.stringify({ format: "latchworks.room/0", key: this.keyHash.toString("hex") }) + "\n");
      return { buf: Buffer.concat([header, state]), bytes: state.byteLength };
    }

    save() {
      if (!config.data || this.destroyed || closing) return Promise.resolve();
      if (this.saving) {
        this.saveAgain = true;
        return this.savePromise ?? Promise.resolve();
      }
      this.saving = true;
      const run = async () => {
        try {
          while (!this.destroyed && !closing) {
            this.saveAgain = false;
            this.dirty = false;
            const { buf, bytes } = this.serialize();
            if (!this.e2ee) {
              adjustBytes(this, bytes);
              this.bytesSinceMeasure = 0;
            }
            const file = join(config.data, `${this.id}.room`);
            const tmp = `${file}.tmp`;
            await writeFile(tmp, buf);
            if (closing || this.destroyed) {
              await unlink(tmp).catch(() => {});
              break;
            }
            await rename(tmp, file);
            if (!this.saveAgain) break;
          }
        } catch (e) {
          console.error(`could not save a room: ${e.message}`);
        } finally {
          this.saving = false;
          this.savePromise = null;
        }
      };
      this.savePromise = run();
      return this.savePromise;
    }

    saveSync() {
      if (!config.data || this.destroyed) return;
      try {
        const { buf, bytes } = this.serialize();
        if (!this.e2ee) {
          adjustBytes(this, bytes);
          this.bytesSinceMeasure = 0;
        }
        const file = join(config.data, `${this.id}.room`);
        const tmp = `${file}.sync.tmp`;
        writeFileSync(tmp, buf);
        renameSync(tmp, file);
        this.dirty = false;
      } catch (e) {
        console.error(`could not save a room: ${e.message}`);
      }
    }

    static load(id) {
      if (!config.data) return { room: null };
      const file = join(config.data, `${id}.room`);
      if (!existsSync(file)) return { room: null };
      try {
        const raw = readFileSync(file);
        const nl = raw.indexOf(10);
        if (nl <= 0) return { room: null };
        const header = JSON.parse(raw.subarray(0, nl).toString());
        const keyHash = Buffer.from(header.key, "hex");
        const body = raw.subarray(nl + 1);
        if (header.e2ee === true) {
          const frames = [];
          let offset = 0;
          let payloadBytes = 0;
          while (offset < body.byteLength) {
            if (offset + 4 > body.byteLength) throw new Error("truncated frame length");
            const len = body.readUInt32BE(offset);
            offset += 4;
            if (len < 1 + E2EE_MIN_PACKET_BYTES || offset + len > body.byteLength) throw new Error("corrupt frame");
            const frame = Buffer.from(body.subarray(offset, offset + len));
            if (frame[0] !== MESSAGE_SYNC && frame[0] !== MESSAGE_SNAPSHOT) throw new Error("invalid frame type");
            frames.push(frame);
            payloadBytes += len - 1;
            offset += len;
          }
          if (payloadBytes > config.maxDocument) return { room: null, error: "room-too-large" };
          if (totalBytes + payloadBytes > config.maxTotalBytes) return { room: null, error: "server-full" };
          const room = new Room(id, keyHash, true);
          room.frames = frames.map((buf, i) => ({ seq: i + 1, sender: null, buf }));
          room.seq = frames.length;
          adjustBytes(room, payloadBytes);
          return { room };
        }
        if (body.byteLength > config.maxDocument) return { room: null, error: "room-too-large" };
        if (totalBytes + body.byteLength > config.maxTotalBytes) return { room: null, error: "server-full" };
        const room = new Room(id, keyHash, false);
        Y.applyUpdate(room.doc, body, "load");
        adjustBytes(room, body.byteLength);
        room.bytesSinceMeasure = 0;
        room.dirty = false;
        return { room };
      } catch (e) {
        console.error(`could not read a saved room: ${e.message}`);
        return { room: null };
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
    const isE2ee = hello.e2ee === true;
    if (!ROOM_ID.test(id) || key.length < 16 || key.length > 200) return refuse(ws, "bad-link"), null;

    let room = rooms.get(id);
    if (!room) {
      if (rooms.size >= config.maxRooms) return refuse(ws, "server-full"), null;
      const loaded = Room.load(id);
      if (loaded.error) return refuse(ws, loaded.error), null;
      room = loaded.room;
    }

    const hash = hashKey(key);
    if (room) {
      if (!timingSafeEqual(room.keyHash, hash)) return refuse(ws, "wrong-key"), null;
      if (room.e2ee !== isE2ee) return refuse(ws, "wrong-mode"), null;
      if (room.conns.size >= config.maxPeople) return refuse(ws, "room-full"), null;
    } else {
      room = new Room(id, hash, isE2ee);
    }

    rooms.set(id, room);
    room.conns.set(ws, new Set());
    ws.send(JSON.stringify({ t: "ok", people: room.conns.size, ...(room.e2ee ? { e2ee: true } : {}) }));

    if (room.e2ee) {
      room.e2eeState.set(ws, { baseSeq: room.seq, baseCount: 0, broadcastSeqs: [], capped: false });
      for (const { buf } of room.frames) ws.send(buf);
      ws.send(JSON.stringify({ t: "synced", seq: room.seq, frames: room.frames.length }));
      for (const [peerWs, frame] of room.e2eeAwareness) {
        if (peerWs !== ws) ws.send(frame);
      }
      return room;
    }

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
    if (!room.conns.has(ws)) return;
    const controlled = room.conns.get(ws);
    room.conns.delete(ws);
    if (room.e2ee) {
      room.e2eeAwareness.delete(ws);
      room.e2eeState.delete(ws);
    } else if (controlled?.size && !room.destroyed) {
      awarenessProtocol.removeAwarenessStates(room.awareness, [...controlled], null);
    }
    if (room.conns.size === 0 && !room.destroyed && !closing) {
      room.emptySince = Date.now();
      if (room.saveTimer) {
        clearTimeout(room.saveTimer);
        room.saveTimer = null;
      }
      void room.save();
    }
  }

  function onMessage(ws, room, data) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (bytes.byteLength === 0) return refuse(ws, "bad-message");

    if (room.e2ee) {
      const type = bytes[0];
      const payload = bytes.subarray(1);
      if (type === MESSAGE_SYNC) {
        if (payload.byteLength < E2EE_MIN_PACKET_BYTES + E2EE_MIN_SYNC_CIPHERTEXT || payload[0] !== E2EE_PACKET_VERSION) {
          return refuse(ws, "bad-message");
        }
        if (room.bytes + data.byteLength > config.maxDocument) return refuse(ws, "room-too-large");
        if (totalBytes + data.byteLength > config.maxTotalBytes) return refuse(ws, "server-full");
        const copy = Buffer.from(bytes);
        const seq = ++room.seq;
        room.frames.push({ seq, sender: ws, buf: copy });
        adjustBytes(room, room.bytes + payload.byteLength);
        room.dirty = true;
        room.broadcast(copy, ws, seq);
        room.scheduleSave();
      } else if (type === MESSAGE_SNAPSHOT) {
        if (payload.byteLength < 4 + E2EE_MIN_PACKET_BYTES + E2EE_MIN_SNAPSHOT_CIPHERTEXT) return refuse(ws, "bad-message");
        const appliedRemote = (payload[0] << 24 | payload[1] << 16 | payload[2] << 8 | payload[3]) >>> 0;
        const packet = payload.subarray(4);
        if (packet[0] !== E2EE_PACKET_VERSION) return refuse(ws, "bad-message");
        const st = room.e2eeState.get(ws);
        if (!st) return refuse(ws, "bad-message");
        // appliedRemote must be monotonically non-decreasing for a connection.
        if (appliedRemote < st.baseCount) return refuse(ws, "bad-message");
        let trueAckedSeq = st.baseSeq;
        let consume = 0;
        if (appliedRemote > st.baseCount) {
          const rel = appliedRemote - st.baseCount;
          if (rel <= st.broadcastSeqs.length) {
            trueAckedSeq = st.broadcastSeqs[rel - 1];
            consume = rel;
          } else if (st.capped && st.broadcastSeqs.length > 0) {
            trueAckedSeq = st.broadcastSeqs[st.broadcastSeqs.length - 1];
          } else {
            return refuse(ws, "bad-message");
          }
        }
        let maxOwnSeq = 0;
        for (const f of room.frames) {
          if (f.sender === ws && f.seq > maxOwnSeq) maxOwnSeq = f.seq;
        }
        const snapSeq = Math.max(trueAckedSeq, maxOwnSeq);
        const kept = room.frames.filter((f) => f.seq > trueAckedSeq && f.sender !== ws);
        // Ignore stale or redundant snapshots that supersede no frames or trail an existing snapshot.
        // A snapshot may be far smaller than the frames it replaces (deleted content is collected),
        // so its size is not held against theirs.
        if (kept.length === room.frames.length) return;
        if (kept.some((f) => f.buf[0] === MESSAGE_SNAPSHOT && f.seq >= snapSeq)) return;
        if (room.frames.length === 1 && room.frames[0].buf[0] === MESSAGE_SNAPSHOT && snapSeq <= room.frames[0].seq) return;
        let nextBytes = packet.byteLength;
        for (const f of kept) nextBytes += f.buf.byteLength - 1;
        if (nextBytes > config.maxDocument) return refuse(ws, "room-too-large");
        if (totalBytes - room.bytes + nextBytes > config.maxTotalBytes) return refuse(ws, "server-full");
        // Commit peer ack progress only after all validations succeed.
        if (consume > 0) {
          st.broadcastSeqs.splice(0, consume);
          st.baseCount += consume;
          st.baseSeq = trueAckedSeq;
        }
        const snapshotBuf = Buffer.allocUnsafe(1 + packet.byteLength);
        snapshotBuf[0] = MESSAGE_SNAPSHOT;
        snapshotBuf.set(packet, 1);
        room.frames = [{ seq: snapSeq, sender: ws, buf: snapshotBuf }, ...kept];
        adjustBytes(room, nextBytes);
        room.dirty = true;
        room.scheduleSave();
      } else if (type === MESSAGE_AWARENESS) {
        if (data.byteLength > config.maxAwareness) return refuse(ws, "bad-message");
        if (payload.byteLength < E2EE_MIN_PACKET_BYTES + E2EE_MIN_SYNC_CIPHERTEXT || payload[0] !== E2EE_PACKET_VERSION) {
          return refuse(ws, "bad-message");
        }
        const copy = Buffer.from(bytes);
        room.e2eeAwareness.set(ws, copy);
        room.broadcast(copy, ws);
      } else {
        return refuse(ws, "bad-message");
      }
      return;
    }

    const dec = decoding.createDecoder(bytes);
    const type = decoding.readVarUint(dec);
    if (type === MESSAGE_SYNC) {
      const peek = decoding.createDecoder(bytes);
      decoding.readVarUint(peek);
      const syncType = decoding.readVarUint(peek);
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        if (room.bytes > config.maxDocument) return refuse(ws, "room-too-large");
      } else {
        if (room.bytes + data.byteLength > config.maxDocument) return refuse(ws, "room-too-large");
        if (totalBytes + data.byteLength > config.maxTotalBytes) return refuse(ws, "server-full");
      }
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.readSyncMessage(dec, enc, room.doc, ws);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
    } else if (type === MESSAGE_AWARENESS) {
      if (data.byteLength > config.maxAwareness) return refuse(ws, "bad-message");
      const update = decoding.readVarUint8Array(dec);
      if (awarenessExceedsLimit(update, room.conns.get(ws), config.maxAwarenessClients)) {
        return refuse(ws, "bad-message");
      }
      awarenessProtocol.applyAwarenessUpdate(room.awareness, update, ws);
    }
  }

  const http = createServer((req, res) => {
    // A plain page so that a browser, a load balancer or a health check gets an answer.
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(`Latchworks relay\nrooms open: ${rooms.size}\n`);
  });
  const wss = new WebSocketServer({ server: http, maxPayload: config.maxMessage });

  wss.on("connection", (ws, req) => {
    const ip = clientAddress(req, config.trustProxy);
    if (totalConnections >= config.maxConnections) {
      refuse(ws, "server-full");
      return;
    }
    const ipCount = connectionsByIp.get(ip) ?? 0;
    if (ipCount >= config.maxConnectionsPerIp) {
      refuse(ws, "too-many-connections");
      return;
    }
    totalConnections++;
    connectionsByIp.set(ip, ipCount + 1);
    let released = false;
    const releaseConn = () => {
      if (released) return;
      released = true;
      totalConnections = Math.max(0, totalConnections - 1);
      const cur = (connectionsByIp.get(ip) ?? 1) - 1;
      if (cur <= 0) connectionsByIp.delete(ip);
      else connectionsByIp.set(ip, cur);
    };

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
      releaseConn();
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
    // Only re-measure plaintext rooms that crossed half maxDocument AND grew past the threshold since last measure.
    for (const room of rooms.values()) {
      if (!room.e2ee && room.bytes > config.maxDocument / 2 && room.bytesSinceMeasure >= measureThreshold) {
        adjustBytes(room, Y.encodeStateAsUpdate(room.doc).byteLength);
        room.bytesSinceMeasure = 0;
      }
    }
    const cutoff = Date.now() - config.idleMinutes * 60_000;
    for (const [id, room] of rooms) {
      if (room.conns.size === 0 && room.emptySince < cutoff) {
        if (room.saveTimer) {
          clearTimeout(room.saveTimer);
          room.saveTimer = null;
        }
        room.destroyed = true;
        adjustBytes(room, 0);
        room.awareness?.destroy();
        room.doc?.destroy();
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
          closing = true;
          clearInterval(sweep);
          for (const room of rooms.values()) {
            if (room.saveTimer) {
              clearTimeout(room.saveTimer);
              room.saveTimer = null;
            }
            if (room.dirty || room.saving) room.saveSync();
            room.destroyed = true;
            room.awareness?.destroy();
            room.doc?.destroy();
          }
          rooms.clear();
          totalBytes = 0;
          for (const ws of wss.clients) ws.close(1001, "restarting");
          http.close(() => done());
          setTimeout(done, 1000).unref();
        });
      resolve({ port, host: config.host, url: `ws://${config.host}:${port}`, data: config.data, close });
    });
  });
}
