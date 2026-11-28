// The link to a relay: keeps one shared document and everyone's presence in step over a
// WebSocket, reconnects by itself, and merges whatever was done while offline.
//
// Wire format (see relay/server.js): a JSON "hello" with the room and its key, answered by
// "ok" or "error"; after that, binary Yjs sync (0) and awareness (1) messages.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import type * as Y from "yjs";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

export type LinkStatus = "connecting" | "connected" | "offline" | "refused";

const REASONS: Record<string, string> = {
  "wrong-key": "This link does not match the session. Ask for a fresh link.",
  "bad-link": "This link is not a valid session link.",
  "room-full": "The session is full.",
  "server-full": "The relay cannot host more sessions right now.",
  "room-too-large": "The shared project is larger than this relay allows.",
  "too-fast": "The relay closed the connection because too much was sent at once.",
};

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

  constructor(url: string, room: string, key: string, doc: Y.Doc, awareness: awarenessProtocol.Awareness, onChange: (status: LinkStatus) => void) {
    this.url = url;
    this.room = room;
    this.key = key;
    this.doc = doc;
    this.awareness = awareness;
    this.onChange = onChange;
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
    this.closed = true;
    this.doc.off("update", this.onUpdate);
    this.awareness.off("update", this.onAwareness);
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.wake);
      window.removeEventListener("offline", this.drop);
    }
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearInterval(this.beat);
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], "leave");
    this.ws?.close();
    this.ws = null;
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
    let accepted = false;
    ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: 1, room: this.room, key: this.key }));
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      if (typeof e.data === "string") {
        let msg: { t?: string; reason?: string } = {};
        try {
          msg = JSON.parse(e.data);
        } catch {}
        if (msg.t === "ok") {
          accepted = true;
          this.retry = 0;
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
        } else if (msg.t === "error") {
          this.reason = REASONS[msg.reason ?? ""] ?? "The relay refused the connection.";
          // A wrong key or a bad link will not get better by trying again.
          if (msg.reason === "wrong-key" || msg.reason === "bad-link" || msg.reason === "room-too-large") {
            this.closed = true;
            this.set("refused");
          }
        }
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

  private send(type: number, write: (enc: encoding.Encoder) => void) {
    if (this.ws?.readyState !== 1) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, type);
    write(enc);
    this.ws.send(encoding.toUint8Array(enc));
  }

  private sendAwareness(ids: number[]) {
    this.send(MESSAGE_AWARENESS, (enc) => encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, ids)));
  }

  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== this && this.status === "connected") this.send(MESSAGE_SYNC, (enc) => syncProtocol.writeUpdate(enc, update));
  };

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === this) return;
    const mine = added.concat(updated, removed).filter((id) => id === this.doc.clientID);
    if (mine.length && this.status === "connected") this.sendAwareness(mine);
  };
}
