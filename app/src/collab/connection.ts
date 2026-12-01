// The link to a relay: keeps one shared document and everyone's presence in step over a
// WebSocket, reconnects by itself, and merges whatever was done while offline.
//
// In E2EE mode (default), HKDF-SHA256 derives an authKey (sent in hello.key) and an AES-256-GCM
// encKey from the room secret so the relay never sees the room secret or plaintext Yjs updates.
// Plaintext mode (`e2ee: false`) is preserved for compatibility with older peers.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { decryptPayload, deriveRoomKeys, encryptPayload, frameAad, type RoomKeys } from "./crypto.ts";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_SNAPSHOT = 2;
const DEFAULT_COMPACT_FRAMES = 64;

export type LinkStatus = "connecting" | "connected" | "offline" | "refused";

const REASONS: Record<string, string> = {
  "wrong-key": "This link does not match the session. Ask for a fresh link.",
  "wrong-mode": "This session requires end-to-end encryption.",
  "bad-link": "This link is not a valid session link.",
  "room-full": "The session is full.",
  "server-full": "The relay cannot host more sessions right now.",
  "room-too-large": "The shared project is larger than this relay allows.",
  "too-fast": "The relay closed the connection because too much was sent at once.",
  "too-many-connections": "Too many connections from this computer.",
};

export interface ConnectionOptions {
  e2ee?: boolean;
  compactThresholdFrames?: number;
}

export class Connection {
  status: LinkStatus = "connecting";
  /** Why the relay refused, in plain words. */
  reason = "";
  /** True once the document has been exchanged with the relay at least once. */
  synced = false;
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private waiting: (() => void)[] = [];
  private url: string;
  private room: string;
  private key: string;
  private doc: Y.Doc;
  private awareness: awarenessProtocol.Awareness;
  private onChange: (status: LinkStatus) => void;
  private e2ee: boolean;
  private compactThresholdFrames: number;
  private keysPromise: Promise<RoomKeys> | null;
  private sendChain: Promise<void> = Promise.resolve();
  private recvChain: Promise<void> = Promise.resolve();
  private replayDone = false;
  /** Number of post-replay remote MESSAGE_SYNC frames decrypted and applied into `this.doc`. */
  private appliedRemote = 0;
  private framesSinceCompact = 0;
  private compacting = false;

  constructor(
    url: string,
    room: string,
    key: string,
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
    onChange: (status: LinkStatus) => void,
    options?: ConnectionOptions,
  ) {
    this.url = url;
    this.room = room;
    this.key = key;
    this.doc = doc;
    this.awareness = awareness;
    this.onChange = onChange;
    this.e2ee = options?.e2ee ?? true;
    this.compactThresholdFrames = Math.max(2, options?.compactThresholdFrames ?? DEFAULT_COMPACT_FRAMES);
    this.keysPromise = this.e2ee ? deriveRoomKeys(room, key) : null;
    doc.on("update", this.onUpdate);
    awareness.on("update", this.onAwareness);
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.wake);
      window.addEventListener("offline", this.drop);
    }
    this.open();
  }

  /** Resolves when the document has been received, or rejects with a readable reason. */
  whenSynced(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(this.reason || "Could not reach the relay. Check the address and your connection.")), timeoutMs);
      const check = () => {
        if (this.synced) (clearTimeout(t), resolve());
        else if (this.status === "refused") (clearTimeout(t), reject(new Error(this.reason)));
        else this.waiting.push(check);
      };
      check();
    });
  }

  destroy() {
    const ws = this.ws;
    // Emit awareness removal BEFORE detaching onAwareness so E2EE peers receive the encrypted leave frame.
    if (ws && this.status === "connected") {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "leave");
    }
    this.closed = true;
    this.doc.off("update", this.onUpdate);
    this.awareness.off("update", this.onAwareness);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.wake);
      window.removeEventListener("offline", this.drop);
    }
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearInterval(this.beat);
    this.ws = null;
    if (ws) {
      if (this.e2ee) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = this.sendChain.finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 500);
        });
        void Promise.race([done, timeout]).finally(() => {
          try {
            ws.close();
          } catch {}
        });
      } else {
        ws.close();
      }
    }
  }

  private set(status: LinkStatus) {
    this.status = status;
    const w = this.waiting;
    this.waiting = [];
    for (const f of w) f();
    this.onChange(status);
  }

  private wake = () => {
    if (this.status === "offline" && !this.closed) {
      if (this.timer) clearTimeout(this.timer);
      this.open();
    }
  };
  private drop = () => this.ws?.close();

  private open() {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.reason = "That relay address is not valid. It should start with ws:// or wss://.";
      return this.set("refused");
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.replayDone = false;
    this.appliedRemote = 0;
    this.framesSinceCompact = 0;
    this.compacting = false;
    this.sendChain = Promise.resolve();
    this.recvChain = Promise.resolve();
    let accepted = false;
    let replayDoc: Y.Doc | null = null;

    ws.onopen = () => {
      if (!this.e2ee) {
        ws.send(JSON.stringify({ t: "hello", v: 1, room: this.room, key: this.key }));
        return;
      }
      void this.keysPromise!.then(
        ({ authKey }) => {
          if (ws === this.ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ t: "hello", v: 1, room: this.room, key: authKey, e2ee: true }));
          }
        },
        () => {
          if (ws !== this.ws) return;
          this.reason = "End-to-end encryption is unavailable in this browser context.";
          this.closed = true;
          this.set("refused");
          ws.close();
        },
      );
    };

    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      if (typeof e.data === "string") {
        let msg: { t?: string; reason?: string; e2ee?: boolean; seq?: number; frames?: number } = {};
        try {
          msg = JSON.parse(e.data);
        } catch {}
        if (msg.t === "ok") {
          if (this.e2ee && msg.e2ee !== true) {
            this.reason = REASONS["wrong-mode"];
            this.closed = true;
            this.set("refused");
            ws.close();
            return;
          }
          accepted = true;
          this.retry = 0;
          if (this.e2ee) {
            replayDoc = new Y.Doc();
            this.replayDone = false;
            this.set("connected");
          } else {
            this.send(MESSAGE_SYNC, (enc) => syncProtocol.writeSyncStep1(enc, this.doc));
            // The relay forgot our presence when the last connection closed, and marked that
            // with a newer clock than ours. Stepping our clock twice makes it current again.
            const me = this.awareness.getLocalState();
            if (me !== null) {
              this.awareness.setLocalState(me);
              this.awareness.setLocalState(me);
              this.sendAwareness([this.doc.clientID]);
            }
            this.set("connected");
          }
        } else if (msg.t === "synced" && this.e2ee) {
          const replayedFrames = typeof msg.frames === "number" ? msg.frames : 0;
          this.recvChain = this.recvChain
            .then(() => {
              if (ws !== this.ws) return;
              this.appliedRemote = 0;
              this.framesSinceCompact = replayedFrames;
              const diff = replayDoc ? Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(replayDoc)) : Y.encodeStateAsUpdate(this.doc);
              replayDoc?.destroy();
              replayDoc = null;
              this.replayDone = true;
              if (diff.byteLength > 2 || (diff.byteLength === 2 && (diff[0] !== 0 || diff[1] !== 0))) {
                this.enqueueEncrypted(ws, MESSAGE_SYNC, diff);
                this.framesSinceCompact++;
              }
              const me = this.awareness.getLocalState();
              if (me !== null) {
                this.awareness.setLocalState(me);
                this.awareness.setLocalState(me);
                this.enqueueEncrypted(ws, MESSAGE_AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
              }
              if (!this.synced) {
                this.synced = true;
                this.set(this.status);
              }
              this.maybeCompact();
            })
            .catch(() => {});
        } else if (msg.t === "error") {
          this.reason = REASONS[msg.reason ?? ""] ?? "The relay refused the connection.";
          // A wrong key, wrong mode, or bad link will not get better by trying again.
          if (msg.reason === "wrong-key" || msg.reason === "bad-link" || msg.reason === "room-too-large" || msg.reason === "wrong-mode") {
            this.closed = true;
            this.set("refused");
          }
        }
        return;
      }

      if (this.e2ee) {
        const raw = new Uint8Array(e.data as ArrayBuffer);
        if (raw.byteLength < 2) return;
        const type = raw[0];
        const packet = raw.subarray(1);
        this.recvChain = this.recvChain
          .then(async () => {
            if (ws !== this.ws) return;
            const { encKey } = await this.keysPromise!;
            const plain = await decryptPayload(encKey, packet, frameAad(this.room, type));
            if (ws !== this.ws) return;
            if (type === MESSAGE_SYNC || type === MESSAGE_SNAPSHOT) {
              if (replayDoc) Y.applyUpdate(replayDoc, plain, this);
              Y.applyUpdate(this.doc, plain, this);
              if (type === MESSAGE_SYNC && this.replayDone) {
                this.appliedRemote++;
                this.framesSinceCompact++;
                this.maybeCompact();
              }
            } else if (type === MESSAGE_AWARENESS) {
              awarenessProtocol.applyAwarenessUpdate(this.awareness, plain, this);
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
        const kind = syncProtocol.readSyncMessage(dec, enc, this.doc, this);
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (kind === syncProtocol.messageYjsSyncStep2 && !this.synced) {
          this.synced = true;
          this.set(this.status);
        }
      } else if (type === MESSAGE_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), this);
      }
    };

    ws.onclose = () => {
      if (ws !== this.ws) return;
      replayDoc?.destroy();
      replayDoc = null;
      this.ws = null;
      // Everyone else disappears until we are back.
      // Forgotten outright (not marked as left), so their unchanged state is accepted again.
      const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
      for (const id of others) {
        this.awareness.states.delete(id);
        this.awareness.meta.delete(id);
      }
      if (others.length) this.awareness.emit("change", [{ added: [], updated: [], removed: others }, this]);
      if (this.closed) return;
      if (!accepted && this.status === "refused") return;
      this.set("offline");
      const wait = Math.min(15_000, 500 * 2 ** this.retry++) * (0.8 + Math.random() * 0.4);
      this.timer = setTimeout(() => this.open(), wait);
    };
    ws.onerror = () => {};
    if (!this.beat) {
      // Keeps idle connections open through proxies that drop silent ones.
      this.beat = setInterval(() => this.ws?.readyState === 1 && this.ws.send('{"t":"ping"}'), 25_000);
    }
    if (this.status !== "connecting" && this.status !== "offline") this.set("connecting");
  }

  /** Compacts the relay's E2EE frame history into a single encrypted full-state snapshot. */
  compact(): Promise<void> {
    if (!this.e2ee || !this.replayDone || this.status !== "connected" || !this.ws || this.ws.readyState !== 1) {
      return Promise.resolve();
    }
    const targetWs = this.ws;
    const appliedRemote = this.appliedRemote;
    const snapshot = Y.encodeStateAsUpdate(this.doc);
    this.framesSinceCompact = 0;
    this.compacting = true;
    const run = this.sendChain
      .then(async () => {
        if ((targetWs !== this.ws && !this.closed) || targetWs.readyState !== 1) return;
        const { encKey } = await this.keysPromise!;
        const packet = await encryptPayload(encKey, snapshot, frameAad(this.room, MESSAGE_SNAPSHOT));
        if ((targetWs !== this.ws && !this.closed) || targetWs.readyState !== 1) return;
        const out = new Uint8Array(1 + 4 + packet.byteLength);
        out[0] = MESSAGE_SNAPSHOT;
        out[1] = (appliedRemote >>> 24) & 0xff;
        out[2] = (appliedRemote >>> 16) & 0xff;
        out[3] = (appliedRemote >>> 8) & 0xff;
        out[4] = appliedRemote & 0xff;
        out.set(packet, 5);
        targetWs.send(out);
      })
      .catch(() => {})
      .finally(() => {
        this.compacting = false;
      });
    this.sendChain = run;
    return run;
  }

  private maybeCompact() {
    if (this.e2ee && !this.compacting && this.replayDone && this.status === "connected" && this.framesSinceCompact >= this.compactThresholdFrames) {
      void this.compact();
    }
  }

  private enqueueEncrypted(targetWs: WebSocket, type: number, payload: Uint8Array) {
    this.sendChain = this.sendChain
      .then(async () => {
        if ((targetWs !== this.ws && !this.closed) || targetWs.readyState !== 1) return;
        const { encKey } = await this.keysPromise!;
        const packet = await encryptPayload(encKey, payload, frameAad(this.room, type));
        if ((targetWs !== this.ws && !this.closed) || targetWs.readyState !== 1) return;
        const out = new Uint8Array(1 + packet.byteLength);
        out[0] = type;
        out.set(packet, 1);
        targetWs.send(out);
      })
      .catch(() => {});
  }

  private send(type: number, write: (enc: encoding.Encoder) => void) {
    if (this.ws?.readyState !== 1) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, type);
    write(enc);
    this.ws.send(encoding.toUint8Array(enc));
  }

  private sendAwareness(ids: number[]) {
    if (this.e2ee) {
      if (this.ws?.readyState !== 1 || !this.replayDone) return;
      this.enqueueEncrypted(this.ws, MESSAGE_AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids));
      return;
    }
    this.send(MESSAGE_AWARENESS, (enc) => encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids)));
  }

  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this || this.status !== "connected") return;
    if (this.e2ee) {
      if (!this.replayDone || this.ws?.readyState !== 1) return;
      this.enqueueEncrypted(this.ws, MESSAGE_SYNC, update);
      this.framesSinceCompact++;
      this.maybeCompact();
      return;
    }
    this.send(MESSAGE_SYNC, (enc) => syncProtocol.writeUpdate(enc, update));
  };

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === this) return;
    const mine = added.concat(updated, removed).filter((id) => id === this.doc.clientID);
    if (mine.length && this.status === "connected") this.sendAwareness(mine);
  };
}
