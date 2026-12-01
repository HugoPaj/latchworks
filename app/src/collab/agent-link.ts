// AI agents on this computer, editing the open project live.
//
// The desktop app listens on 127.0.0.1 (app/src-tauri/src/agent_link.rs) and advertises the
// port and a random key in a small file per running app (`~/.latchworks/live/<pid>.json`).
// An MCP server started with `--project <dir>` (tools/mcp-server.ts) finds that file, connects,
// and becomes a peer of the open project's shared document: its edits show up here as they
// happen, ours reach it, and the app keeps saving the project as usual. No relay is involved.
//
// The backend only checks the key and passes messages through. This hub does the rest, the
// way relay/server.js does for a room: Yjs sync and awareness, one shared document, many
// agents. It holds no app state, so tests drive it with plain Yjs documents.

import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { fieldChanges } from "../../../core/model/diff.ts";
import type { Part, Project } from "../../../core/model/types.ts";
import { eng } from "../../../core/format.ts";
import { SharedProject, writeProject } from "./shared.ts";

export { normalizePath, samePath } from "./paths.ts";

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

/** What an agent says when it connects (the backend has already checked its key). */
export interface AgentHello {
  /** Shown to the people in the project, from the MCP server's --name. */
  name?: string;
  /** The project folder the agent was started for, if any. */
  project?: string | null;
}

/** One connected agent. Its object is the Yjs origin of every edit it makes. */
export class AgentPeer {
  readonly conn: number;
  readonly name: string;
  /** Awareness client ids this connection speaks for (removed when it leaves). */
  readonly clients = new Set<number>();
  constructor(conn: number, name: string) {
    this.conn = conn;
    this.name = name;
  }
}

export interface HubTransport {
  send(conn: number, data: string | Uint8Array): void;
  close(conn: number, reason: string): void;
}

export class AgentHub {
  /** The document agents edit: the shared project, or a review copy of it (review.ts). */
  doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  private peers = new Map<number, AgentPeer>();
  private transport: HubTransport;
  private onPeers: () => void;

  constructor(doc: Y.Doc, awareness: awarenessProtocol.Awareness, transport: HubTransport, onPeers: () => void = () => {}) {
    this.doc = doc;
    this.awareness = awareness;
    this.transport = transport;
    this.onPeers = onPeers;
    doc.on("update", this.onUpdate);
    awareness.on("update", this.onAwareness);
  }

  /** The agents connected now. */
  list(): AgentPeer[] {
    return [...this.peers.values()];
  }

  /** Whether `origin` (of a Yjs transaction) is one of the agents. */
  isAgent(origin: unknown): origin is AgentPeer {
    return origin instanceof AgentPeer && this.peers.get(origin.conn) === origin;
  }

  /** Accept an agent: welcome it, send it the document and everyone's presence. */
  add(conn: number, hello: AgentHello): AgentPeer {
    const peer = new AgentPeer(conn, (hello.name ?? "").trim().slice(0, 60) || "AI agent");
    this.peers.set(conn, peer);
    this.transport.send(conn, JSON.stringify({ t: "ok", people: this.peers.size + 1 }));
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, this.doc);
    this.transport.send(conn, encoding.toUint8Array(enc));
    const states = [...this.awareness.getStates().keys()];
    if (states.length) this.transport.send(conn, awarenessMessage(this.awareness, states));
    this.onPeers();
    return peer;
  }

  /** A message from an agent: a Yjs sync or awareness message, or a keep-alive. */
  receive(conn: number, data: string | Uint8Array) {
    const peer = this.peers.get(conn);
    if (!peer || typeof data === "string") return;
    try {
      const dec = decoding.createDecoder(data);
      const type = decoding.readVarUint(dec);
      if (type === MESSAGE_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_SYNC);
        syncProtocol.readSyncMessage(dec, enc, this.doc, peer);
        if (encoding.length(enc) > 1) this.transport.send(conn, encoding.toUint8Array(enc));
      } else if (type === MESSAGE_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), peer);
      }
    } catch {
      this.transport.close(conn, "bad-message");
      this.remove(conn);
    }
  }

  /** The agent disconnected (or was sent away). */
  remove(conn: number) {
    const peer = this.peers.get(conn);
    if (!peer) return;
    this.peers.delete(conn);
    if (peer.clients.size) awarenessProtocol.removeAwarenessStates(this.awareness, [...peer.clients], null);
    this.onPeers();
  }

  /**
   * Gives the agents another document to edit (review mode on or off). Each agent is asked for
   * what the new document lacks and sent what it lacks, so both sides catch up.
   */
  setDoc(doc: Y.Doc) {
    if (doc === this.doc) return;
    this.doc.off("update", this.onUpdate);
    this.doc = doc;
    doc.on("update", this.onUpdate);
    for (const peer of this.peers.values()) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      this.transport.send(peer.conn, encoding.toUint8Array(enc));
    }
  }

  /** Send every agent away, e.g. when the project closes. */
  destroy(reason = "project-closed") {
    this.doc.off("update", this.onUpdate);
    this.awareness.off("update", this.onAwareness);
    for (const conn of [...this.peers.keys()]) {
      this.transport.close(conn, reason);
      this.remove(conn);
    }
  }

  private onUpdate = (update: Uint8Array, origin: unknown) => {
    if (!this.peers.size) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeUpdate(enc, update);
    const msg = encoding.toUint8Array(enc);
    for (const peer of this.peers.values()) if (peer !== origin) this.transport.send(peer.conn, msg);
  };

  private onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    const from = this.isAgent(origin) ? origin : null;
    if (from) {
      for (const id of added) from.clients.add(id);
      for (const id of removed) from.clients.delete(id);
    }
    if (!this.peers.size) return;
    const changed = added.concat(updated, removed);
    const msg = awarenessMessage(this.awareness, changed);
    for (const peer of this.peers.values()) if (peer !== from) this.transport.send(peer.conn, msg);
  };
}

function awarenessMessage(awareness: awarenessProtocol.Awareness, ids: number[]): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, ids));
  return encoding.toUint8Array(enc);
}

/**
 * Three-way merge of a project changed in two places since `base`: here (`ours`) and on
 * disk (`theirs`, e.g. by an agent working on the folder). Changes to different cells, parts,
 * wires or fields all survive; when both sides changed the same field, the disk wins.
 */
export function mergeProjects(base: Project, ours: Project, theirs: Project): Project {
  const a = new Y.Doc();
  a.transact(() => writeProject(a, null, base));
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  a.transact(() => writeProject(a, base, ours));
  // Written after ours, by a client that wins ties: the disk takes same-field conflicts.
  b.clientID = Math.max(a.clientID, b.clientID) + 1;
  b.transact(() => writeProject(b, base, theirs));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  // Each cell shows the testbench it showed here (that choice is not part of the files).
  const view = new SharedProject(a);
  view.remember(ours);
  const out = view.read();
  a.destroy();
  b.destroy();
  return out;
}

const VALUE_FIELDS = new Set(["value", "dc", "ac"]);

function showValue(field: string, v: string): string {
  const n = Number(v);
  if (!VALUE_FIELDS.has(field.split(".").pop() ?? "") && !field.startsWith("params.")) return v;
  return Number.isFinite(n) && v.trim() !== "" ? eng(n, "", 4).replace(" ", "") : v;
}

/** "CC value 1.5p → 2p; added R3" — what an edit did, in a line. */
export function describeEdit(prev: Project, next: Project): string {
  const out: string[] = [];
  const partLine = (q: Part, p: Part) => {
    const f = fieldChanges(q, p).filter((c) => !["x", "y", "id"].includes(c.field));
    if (f.length) return `${p.name} ${f.map((c) => `${c.field} ${showValue(c.field, c.from)} → ${showValue(c.field, c.to)}`).join(", ")}`;
    return q.x !== p.x || q.y !== p.y || q.rot !== p.rot ? `moved ${p.name}` : "";
  };
  for (const c of next.cells) {
    const o = prev.cells.find((x) => x.id === c.id);
    if (!o) {
      out.push(`added cell ${c.name}`);
      continue;
    }
    if (o === c) continue;
    const old = new Map(o.parts.map((p) => [p.id, p]));
    for (const p of c.parts) {
      const q = old.get(p.id);
      old.delete(p.id);
      if (!q) out.push(`added ${p.name}`);
      else if (q !== p) {
        const line = partLine(q, p);
        if (line) out.push(line);
      }
    }
    for (const q of old.values()) out.push(`removed ${q.name}`);
    const wires = c.wires.length - o.wires.length;
    if (out.length === 0 && c.wires !== o.wires) out.push(wires ? `${wires > 0 ? "added" : "removed"} ${Math.abs(wires)} wire${Math.abs(wires) === 1 ? "" : "s"} in ${c.name}` : `rewired ${c.name}`);
    if (o.sim !== c.sim && JSON.stringify(o.sim) !== JSON.stringify(c.sim)) out.push(`changed the analyses of ${c.name}`);
  }
  for (const o of prev.cells) if (!next.cells.some((c) => c.id === o.id)) out.push(`removed cell ${o.name}`);
  for (const f of fieldChanges({ name: prev.name, corner: prev.corner, params: prev.params }, { name: next.name, corner: next.corner, params: next.params })) out.push(`${f.field} ${f.from} → ${f.to}`);
  if (!out.length) return "changed the project";
  return out.length > 4 ? `${out.slice(0, 4).join("; ")} and ${out.length - 4} more` : out.join("; ");
}

