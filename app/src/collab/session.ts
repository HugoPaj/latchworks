// A live session: several people editing the same project at once.
//
// While a session runs, the project lives in a shared document (shared.ts). Every edit,
// one's own or someone else's, changes that document first and the editor then shows what
// the document holds, so there is a single path for local and remote changes. Simulation
// stays on each person's own machine; only the design and presence are shared.

import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { create } from "zustand";
import { backend, type AgentLinkBackend, type AgentLinkEvent } from "../bridge.ts";
import type { Project } from "../../../core/model/types.ts";
import { actions, adoptShared, onProjectTabSwitch, readPref, saveProjectNow, setOutsideChangeHandler, setSharedHooks, useApp, writePref } from "../store.ts";
import { AgentHub, describeEdit, mergeProjects, samePath } from "./agent-link.ts";
import { ReviewGate } from "./review.ts";
import { acceptProposal, agentWrites, APPROVED, DECISIONS, HOLDERS, pendingProposals, previewProposal, proposalById, PROPOSALS, rejectProposal, reviewHolders, sessionReviewOn, setReviewHold } from "./review-session.ts";
import { Connection, type LinkStatus } from "./connection.ts";
import { SharedProject, writeProject } from "./shared.ts";

export interface Peer {
  /** Unique per open window. */
  id: number;
  name: string;
  color: string;
  /** The schematic they have open. */
  cell: string;
  /** Pointer position on their sheet, in sheet coordinates. */
  pointer: { x: number; y: number } | null;
  selection: { parts: string[]; wires: string[] };
  /** What they are doing: "select", "wire", "probe" or "place". */
  tool: string;
  /** An AI agent (an MCP server) rather than a person. */
  agent: boolean;
}

/** One edit an agent made, as shown in the Live peers list. */
export interface AgentChange {
  name: string;
  color: string;
  text: string;
  at: number;
}

interface CollabState {
  /**
   * "off" when no session is running; "local" while only AI agents on this computer share the
   * project (no relay); otherwise the state of the link to the relay.
   */
  status: "off" | "local" | LinkStatus;
  /** The link to give to others. */
  link: string;
  /** Everyone else in the session. */
  peers: Peer[];
  me: { name: string; color: string };
  /** The person whose view is being followed. */
  following: number | null;
  /** True while waiting for someone else's project to arrive. */
  joining: boolean;
  /** AI agents on this computer connected to the open project (names). */
  agents: { conn: number; name: string }[];
  /** The latest edits made by agents, newest first. */
  agentChanges: AgentChange[];
  /** False in a build that cannot accept agents on this computer (a plain browser). */
  agentLink: boolean;
  /** Agents' edits wait for review (accept or reject) instead of changing the design directly. A preference. */
  review: boolean;
  /** Changes waiting for review: who made them and what they do. */
  proposal: Proposal | null;
  /** Review in the live session: on while anyone in it holds it on (review-session.ts); who does. */
  sessionReview: { on: boolean; holders: string[] };
  /** Proposals of agents that joined the live session through the relay, oldest first. */
  remote: RemoteProposal[];
  /** Changes an agent made in the session without review (an MCP server that ignores it). */
  direct: DirectEdit[];
}

export interface Proposal {
  /** "live": agents connected to the app; "folder": the project folder changed outside the app; "remote": an agent in the live session. */
  source: "live" | "folder" | "remote";
  agents: string[];
  summary: string;
}

export interface RemoteProposal extends Proposal {
  source: "remote";
  id: string;
  /** The version shown; accepting a newer one is refused (review-session.ts acceptProposal). */
  updated: number;
  /** Fields someone else changed since the agent did. */
  overlaps: string[];
  /** Why it cannot be accepted now, with what to do. */
  problem: string | null;
}

export interface DirectEdit {
  key: number;
  agent: string;
  summary: string;
  at: number;
}

/** Distinct in both themes, and distinct from the selection and wire colours. */
const COLORS = ["#d6336c", "#7048e8", "#1c7ed6", "#0ca678", "#e8590c", "#c2255c", "#5f3dc4", "#2b8a3e"];

const stored = (key: string, fallback: string): string => {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {}
};

export const useCollab = create<CollabState>(() => ({
  status: "off",
  link: "",
  peers: [],
  me: { name: stored("latchworks.collab.name", ""), color: COLORS[0] },
  following: null,
  joining: false,
  agents: [],
  agentChanges: [],
  agentLink: false,
  review: readPref("agentReview") === "1",
  proposal: null,
  sessionReview: { on: false, holders: [] },
  remote: [],
  direct: [],
}));

/** The relay offered in the Share dialog: the last one used, else the configured one, else a local one while developing. */
export function defaultRelay(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | boolean | undefined> }).env ?? {};
  return stored("latchworks.collab.relay", String(env.VITE_LATCHWORKS_RELAY ?? (env.DEV ? "ws://localhost:5245" : "")));
}

function token(length: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

/** "ws://host:port#room.key" -> its three parts, or null when it is not a session link. */
export function parseLink(link: string): { relay: string; room: string; key: string } | null {
  const m = /^\s*(wss?:\/\/[^#\s]+)#([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{16,200})\s*$/.exec(link);
  return m ? { relay: m[1], room: m[2], key: m[3] } : null;
}

const LOCAL = "local";
const LOCAL_LAYOUT = "local-layout";

interface Live {
  doc: Y.Doc;
  shared: SharedProject;
  awareness: Awareness;
  /** The relay; null while only agents on this computer share the project. */
  connection: Connection | null;
  /** AI agents on this computer; created when the first one connects. */
  hub: AgentHub | null;
  undo: Y.UndoManager;
  /** Review mode: the copy agents edit until their changes are accepted (review.ts). */
  gate: ReviewGate | null;
  stop: (() => void)[];
  /** True once the editor shows this document; before that, changes to it must not touch the open project. */
  shown: boolean;
}
let live: Live | null = null;

function can(): { undo: boolean; redo: boolean } {
  return { undo: !!live && live.undo.undoStack.length > 0, redo: !!live && live.undo.redoStack.length > 0 };
}

function readPeers() {
  if (!live) return;
  const peers: Peer[] = [];
  live.awareness.getStates().forEach((state, id) => {
    if (id === live!.doc.clientID || !state || typeof state.name !== "string") return;
    const sel = (state.selection ?? {}) as Partial<Peer["selection"]>;
    peers.push({
      id,
      name: state.name || "Guest",
      color: typeof state.color === "string" ? state.color : COLORS[id % COLORS.length],
      cell: String(state.cell ?? ""),
      pointer: state.pointer && typeof state.pointer.x === "number" ? { x: state.pointer.x, y: state.pointer.y } : null,
      selection: { parts: Array.isArray(sel.parts) ? sel.parts : [], wires: Array.isArray(sel.wires) ? sel.wires : [] },
      tool: String(state.tool ?? "select"),
      agent: state.agent === true,
    });
  });
  peers.sort((a, b) => a.id - b.id);
  // Two people must not share a colour: the one who came later (higher id) picks a free one.
  const mine = useCollab.getState().me.color;
  if (peers.some((p) => p.color === mine && p.id < live!.doc.clientID)) {
    const free = COLORS.find((c) => !peers.some((p) => p.color === c)) ?? mine;
    if (free !== mine) {
      useCollab.setState((s) => ({ me: { ...s.me, color: free } }));
      live.awareness.setLocalStateField("color", free);
    }
  }
  const following = useCollab.getState().following;
  useCollab.setState({ peers, following: following !== null && peers.some((p) => p.id === following) ? following : null });
  follow();
}

/** Keep the followed person's schematic open and their pointer in view. */
function follow() {
  const { following, peers } = useCollab.getState();
  const peer = peers.find((p) => p.id === following);
  if (!peer) return;
  const app = useApp.getState();
  if (peer.cell && peer.cell !== app.cellId && app.project?.cells.some((c) => c.id === peer.cell)) actions.openCell(peer.cell);
  else if (peer.pointer && peer.cell === app.cellId) useApp.setState((s) => ({ viewRequest: { n: s.viewRequest.n + 1, pan: peer.pointer! } }));
}

function begin(relay: string | null, room: string, key: string, name: string, initial: Project | null): Live {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  if (initial) shared.remember(initial);
  if (initial) doc.transact(() => writeProject(doc, null, initial), "start");
  const awareness = new Awareness(doc);
  const color = COLORS[doc.clientID % COLORS.length];
  const app = useApp.getState();
  awareness.setLocalState({ name: name || "Guest", color, cell: app.cellId, pointer: null, selection: app.selection, tool: app.tool.type, person: personKey(), ...(useCollab.getState().review ? { review: true } : {}) });
  const undo = new Y.UndoManager([doc.getMap("project"), doc.getMap("cells"), doc.getMap("comments")], { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
  const connection = relay ? new Connection(relay, room, key, doc, awareness, (status) => useCollab.setState({ status })) : null;
  const stop: (() => void)[] = [];
  const l: Live = { doc, shared, awareness, connection, hub: null, undo, gate: null, stop, shown: false };

  // Any change to the document, from anyone, becomes the project on screen.
  let shown: Project | null = initial;
  const onDoc = (tr: Y.Transaction) => {
    if (live?.doc !== doc || !live.shown || !shared.ready() || !useApp.getState().project) return;
    const next = shared.read();
    const prevShown = shown ?? useApp.getState().project;
    if (l.hub?.isAgent(tr.origin) && prevShown && next !== prevShown) noteAgentChange(l, tr.origin.name, prevShown, next);
    if (l.connection && tr.origin === l.connection && prevShown && next !== prevShown) noteDirectEdit(l, tr, prevShown, next);
    // What a waiting proposal would do depends on the design it lands on.
    if (next !== prevShown && useCollab.getState().remote.length) onReview();
    shown = next;
    adoptShared(next, can());
  };
  doc.on("afterTransaction", onDoc);
  const onStack = () => live?.doc === doc && useApp.setState({ sharedUndo: can() });
  undo.on("stack-item-added", onStack);
  undo.on("stack-item-popped", onStack);
  awareness.on("change", readPeers);
  // The session's review setting and proposals (review-session.ts), read once the transaction's
  // observers have all run.
  let refreshing = false;
  const onReview = () => {
    if (refreshing) return;
    refreshing = true;
    queueMicrotask(() => {
      refreshing = false;
      if (live === l && l.shown) refreshReview(l);
    });
  };
  for (const root of [HOLDERS, PROPOSALS, DECISIONS, APPROVED]) {
    doc.getMap(root).observe(onReview);
    stop.push(() => doc.getMap(root).unobserve(onReview));
  }

  // Tell the others what we are looking at.
  stop.push(
    useApp.subscribe((s, prev) => {
      if (s.cellId !== prev.cellId) awareness.setLocalStateField("cell", s.cellId);
      if (s.selection !== prev.selection) awareness.setLocalStateField("selection", s.selection);
      if (s.tool.type !== prev.tool.type) awareness.setLocalStateField("tool", s.tool.type);
      if (prev.project && !s.project && live?.shown) teardown();
    }),
  );

  store("latchworks.collab.name", name);
  if (relay) store("latchworks.collab.relay", relay);
  useCollab.setState({ status: connection ? connection.status : "local", link: relay ? `${relay}#${room}.${key}` : "", peers: [], me: { name: name || "Guest", color }, following: null });
  return l;
}

function hook(l: Live) {
  live = l;
  l.shown = true;
  if (useCollab.getState().review) setReviewHold(l.doc, personKey(), useCollab.getState().me.name, true);
  queueMicrotask(() => live === l && refreshReview(l));
  setSharedHooks({
    apply(prev, next, coalesce, trackUndo = true) {
      // A zero capture time gives one undo step per edit; a long one folds this edit into the last.
      l.undo.captureTimeout = coalesce ? 60_000 : 0;
      // Which testbench is shown is this person's own: kept here, not written to the document.
      l.shared.remember(next);
      l.gate?.remember(next);
      // Layout edits manage their own undo stack (layout-store.ts); using a separate origin keeps
      // them synced to peers without pushing onto or getting reverted by the schematic UndoManager.
      l.doc.transact(() => writeProject(l.doc, prev, next), trackUndo ? LOCAL : LOCAL_LAYOUT);
      l.undo.captureTimeout = 0;
    },
    undo() {
      l.undo.undo();
    },
    redo() {
      l.undo.redo();
    },
  });
}

export const collab = {
  /** Share the open project. Returns the link to give to others. */
  start(relay: string, name: string): string {
    const project = useApp.getState().project;
    if (!project) throw new Error("Open a project first.");
    relay = relay.trim().replace(/\/+$/, "");
    if (!/^wss?:\/\/[^#\s]+$/.test(relay)) throw new Error("The relay address should look like ws://192.168.1.20:5245 or wss://relay.your-lab.org.");
    if (live?.connection) collab.leave();
    // Agents on this computer are already sharing the document: open it to the relay too.
    if (live && !live.connection) {
      const l = live;
      const room = token(16);
      const key = token(32);
      l.connection = new Connection(relay, room, key, l.doc, l.awareness, (status) => useCollab.setState({ status }));
      if (useCollab.getState().review) setReviewHold(l.doc, personKey(), myName(), true);
      refreshReview(l);
      store("latchworks.collab.relay", relay);
      if (name.trim()) collab.setName(name.trim());
      useCollab.setState({ status: l.connection.status, link: `${relay}#${room}.${key}` });
      return useCollab.getState().link;
    }
    if (live) teardown();
    hook(begin(relay, token(16), token(32), name.trim(), project));
    return useCollab.getState().link;
  },

  /** Join someone's session and open their project. */
  async join(link: string, name: string): Promise<void> {
    const parts = parseLink(link);
    if (!parts) throw new Error("That is not a session link. It looks like ws://host:5245#room.key.");
    if (live) teardown();
    const l = begin(parts.relay, parts.room, parts.key, name.trim(), null);
    live = l;
    useCollab.setState({ joining: true });
    try {
      await l.connection!.whenSynced(12_000);
      if (!l.shared.ready()) throw new Error("That session has ended, or the link is wrong.");
      await actions.openShared(l.shared.read());
    } catch (e) {
      teardown();
      throw e;
    }
    useCollab.setState({ joining: false });
    hook(l);
    l.awareness.setLocalStateField("cell", useApp.getState().cellId);
    l.undo.clear();
    readPeers();
  },

  leave,

  follow(id: number | null) {
    useCollab.setState({ following: id });
    follow();
  },

  setName(name: string) {
    store("latchworks.collab.name", name);
    useCollab.setState((s) => ({ me: { ...s.me, name: name || "Guest" } }));
    live?.awareness.setLocalStateField("name", name || "Guest");
  },
};

// A live session's hooks act on the project on screen: another project tab ends it first. Agents
// on this computer reconnect when their project is shown again (the MCP server keeps looking).
onProjectTabSwitch(() => {
  if (!live?.shown) return;
  const shared = !!live.connection;
  teardown();
  actions.toast(shared ? "The live session ended because another project tab is shown. Share the project again from its tab to continue." : "AI agents were disconnected from this project while another tab is shown; they reconnect when it is shown again.");
});

/** Leave the remote relay session. Local AI agent connections stay active; if none exist, tears down the whole session. */
function leave() {
  const l = live;
  if (!l) return;
  clearPendingPointer();
  if (l.hub && l.hub.list().length > 0) {
    releaseReviewHold(l);
    l.connection?.destroy();
    l.connection = null;
    directEdits.clear();
    useCollab.setState({ status: "local", link: "", following: null, joining: false, remote: [], direct: [], sessionReview: { on: false, holders: [] } });
    readPeers();
    refreshReview(l);
    return;
  }
  teardown();
}

/** Lets go of this person's review hold before leaving, so the session does not stay held by someone gone. */
function releaseReviewHold(l: Live) {
  if (l.connection && useCollab.getState().review) setReviewHold(l.doc, personKey(), myName(), false);
}

/** Stop sharing completely, including local AI agent connections. The project stays open as it is. */
function teardown() {
  const l = live;
  if (!l) return;
  live = null;
  clearPendingPointer();
  releaseReviewHold(l);
  for (const f of l.stop) f();
  setSharedHooks(null);
  l.hub?.destroy();
  l.gate?.destroy();
  if (useCollab.getState().proposal?.source === "live") useCollab.setState({ proposal: null });
  useCollab.setState({ sessionReview: { on: false, holders: [] }, remote: [], direct: [] });
  directEdits.clear();
  l.connection?.destroy();
  l.undo.destroy();
  l.shared.destroy();
  l.awareness.destroy();
  l.doc.destroy();
  useCollab.setState({ status: "off", link: "", peers: [], following: null, joining: false, agents: [] });
}

let lastPointer = 0;
let pending: ReturnType<typeof setTimeout> | null = null;
let latest: { x: number; y: number } | null = null;

function clearPendingPointer() {
  if (pending) {
    clearTimeout(pending);
    pending = null;
  }
  latest = null;
  lastPointer = 0;
}

/** Called by the sheet as the pointer moves over it (null when it leaves). */
export function reportPointer(at: { x: number; y: number } | null) {
  if (!live) return;
  latest = at && { x: Math.round(at.x * 10) / 10, y: Math.round(at.y * 10) / 10 };
  const send = () => {
    pending = null;
    lastPointer = Date.now();
    live?.awareness.setLocalStateField("pointer", latest);
  };
  const wait = 50 - (Date.now() - lastPointer);
  if (wait <= 0) send();
  else pending ??= setTimeout(send, wait);
}

// ---------- AI agents on this computer ----------

let agentLink: AgentLinkBackend | null = null;

/**
 * Lets MCP servers on this computer attach to the open project (agent-link.ts). Called once
 * when the app starts; does nothing in a build without a backend for it.
 */
export async function startAgentLink() {
  if (agentLink) return;
  const b = await backend();
  const link = b.agentLink?.() ?? null;
  if (!link) return;
  agentLink = link;
  await link.listen(onAgentEvent, (dir) => void actions.reloadFromDisk(dir));
  useCollab.setState({ agentLink: true });
  // Advertise the open project, and follow it as projects open and close.
  let advertised: string | null | undefined;
  const advertise = () => {
    const s = useApp.getState();
    const dir = s.project && s.dir ? s.dir : null;
    if (dir !== advertised) {
      advertised = dir;
      void link.project(dir);
    }
  };
  useApp.subscribe(advertise);
  advertise();
}

function onAgentEvent(e: AgentLinkEvent) {
  const link = agentLink!;
  if (e.kind === "open") {
    const { project, dir } = useApp.getState();
    if (!project || !dir) return link.close(e.conn, "no-project");
    if (e.project && !samePath(e.project, dir)) return link.close(e.conn, "other-project");
    // A live session gives the agent a shared document; start one just for this computer.
    if (!live) hook(begin(null, "", "", useCollab.getState().me.name === "Guest" ? "" : useCollab.getState().me.name, project));
    const l = live!;
    const reviewed = useCollab.getState().review || sessionReviewOn(l.doc);
    if (reviewed) openGate(l);
    l.hub ??= new AgentHub(l.gate?.staging ?? l.doc, l.awareness, { send: (c, d) => link.send(c, d), close: (c, r) => link.close(c, r) }, () => {
      useCollab.setState({ agents: l.hub!.list().map((p) => ({ conn: p.conn, name: p.name })) });
    });
    const peer = l.hub.add(e.conn, { name: e.name ?? undefined, project: e.project });
    // Agents on this computer work for the person at it: Ctrl+Z takes their edits back too.
    l.undo.trackedOrigins.add(peer);
    actions.toast(reviewed ? `${peer.name} connected. Its edits wait for your review (Review → Agent proposals).` : `${peer.name} connected. Its edits appear here as it makes them; Ctrl+Z undoes them.`);
  } else if (e.kind === "bin") live?.hub?.receive(e.conn, e.data);
  else if (e.kind === "close") {
    const peer = live?.hub?.list().find((p) => p.conn === e.conn);
    live?.hub?.remove(e.conn);
    if (peer) {
      live?.undo.trackedOrigins.delete(peer);
      actions.toast(`${peer.name} disconnected.`);
    }
  }
}

function noteAgentChange(l: Live, name: string, prev: Project, next: Project) {
  const text = describeEdit(prev, next);
  const agentId = [...l.awareness.getStates().entries()].find(([id, st]) => id !== l.doc.clientID && st?.name === name)?.[0];
  const color = useCollab.getState().peers.find((p) => p.id === agentId)?.color ?? COLORS[1];
  useCollab.setState((s) => ({ agentChanges: [{ name, color, text, at: Date.now() }, ...s.agentChanges].slice(0, 20) }));
  actions.toast(`${name}: ${text}`);
}

// ---------- review mode: agents propose, the user accepts or rejects ----------

/** Folder changes held for review, with the project they were made against. */
let folderProposal: { ours: Project; next: Project } | null = null;

function openGate(l: Live) {
  if (l.gate) return;
  const gate = new ReviewGate(l.doc);
  const shown = useApp.getState().project;
  if (shown) gate.remember(shown);
  l.gate = gate;
  gate.onChange(() => {
    if (live !== l || l.gate !== gate) return;
    if (!gate.pending()) {
      if (useCollab.getState().proposal?.source === "live") useCollab.setState({ proposal: null });
      return;
    }
    const agents = gate.agents();
    const summary = describeEdit(gate.base(), gate.proposed());
    const had = useCollab.getState().proposal;
    useCollab.setState({ proposal: { source: "live", agents, summary } });
    if (!had) actions.toast(`${agents.join(", ")} proposes: ${summary}. Review it, then accept or reject.`);
  });
  l.hub?.setDoc(gate.staging);
}

function closeGate(l: Live): boolean {
  if (!l.gate) return true;
  if (l.gate.pending()) return false;
  l.hub?.setDoc(l.doc);
  l.gate.destroy();
  l.gate = null;
  return true;
}

setOutsideChangeHandler((change) => {
  if (!useCollab.getState().review) return false;
  // A change on top of one already waiting extends it.
  const ours = folderProposal?.ours ?? change.ours;
  folderProposal = { ours, next: change.next };
  useCollab.setState({ proposal: { source: "folder", agents: ["The project folder"], summary: describeEdit(ours, change.next) } });
  actions.toast(`The project folder changed outside the app: ${describeEdit(ours, change.next)}. Review it, then accept or reject.`);
  return true;
});

/** This person's key in the session's review setting: the same across sessions and windows of this browser. */
let person = "";
function personKey(): string {
  if (person) return person;
  person = stored("latchworks.collab.person", "");
  if (!/^[A-Za-z0-9]{16,40}$/.test(person)) store("latchworks.collab.person", (person = token(20)));
  return person;
}

/** The person keys of everyone in the session now. */
function presentPeople(l: Live): Set<string> {
  const out = new Set<string>([personKey()]);
  l.awareness.getStates().forEach((st) => typeof st?.person === "string" && out.add(st.person));
  return out;
}

const myName = () => useCollab.getState().me.name || "Someone";

/** Reads the session's review setting and the relay agents' proposals into the collab state. */
function refreshReview(l: Live) {
  // Out of a relay session (only agents on this computer), the session's holds and the relay
  // agents' proposals left in the document are not this window's to act on.
  const inSession = !!l.connection;
  const holders = inSession ? reviewHolders(l.doc) : [];
  const mine = personKey();
  const on = holders.length > 0;
  const base = inSession ? useApp.getState().project : null;
  const had = new Set(useCollab.getState().remote.map((r) => r.id));
  const remote: RemoteProposal[] = base
    ? pendingProposals(l.doc).map((rec) => {
        const pre = previewProposal(l.doc, rec, base);
        return { source: "remote", id: rec.id, updated: rec.updated, agents: [rec.agent], summary: pre.summary, overlaps: pre.overlaps, problem: pre.problem };
      })
    : [];
  useCollab.setState({ sessionReview: { on, holders: holders.map((h) => (h.key === mine ? "you" : h.name)) }, remote });
  for (const r of remote) if (!had.has(r.id)) actions.toast(`${r.agents[0]} proposes: ${r.summary}. Review it, then accept or reject.`);
  // Agents on this computer are held too while the session reviews.
  if (on && l.hub) openGate(l);
  else if (!on && !useCollab.getState().review && l.gate && !l.gate.pending()) closeGate(l);
}

/** Changes agents in the session made without review: what to put back to undo each. */
const directEdits = new Map<number, { before: Project; after: Project }>();
let directKey = 0;

function noteDirectEdit(l: Live, tr: Y.Transaction, before: Project, after: Project) {
  if (!sessionReviewOn(l.doc)) return;
  const agents = new Map<number, string>();
  l.awareness.getStates().forEach((st, id) => id !== l.doc.clientID && st?.agent === true && agents.set(id, typeof st.name === "string" && st.name ? st.name : "AI agent"));
  if (!agents.size) return;
  const who = agentWrites(tr, new Set(agents.keys()));
  if (!who.length) return;
  const agent = [...new Set(who.map((c) => agents.get(c)!))].join(", ");
  const key = ++directKey;
  const summary = describeEdit(before, after);
  directEdits.set(key, { before, after });
  useCollab.setState((s) => ({ direct: [{ key, agent, summary, at: Date.now() }, ...s.direct].slice(0, 20) }));
  for (const k of [...directEdits.keys()]) if (!useCollab.getState().direct.some((d) => d.key === k)) directEdits.delete(k);
  actions.toast(`${agent} edited without review: ${summary}. Undo it under Agent proposals.`);
}

export const review = {
  /** Turns review mode on or off (a preference kept for next time). Off is refused while a proposal waits. */
  set(on: boolean) {
    const s = useCollab.getState();
    if (on === s.review) return;
    const waiting = "Accept or reject the waiting proposals first, then turn review off.";
    if (!on && (s.proposal || s.remote.length)) return actions.toast(waiting);
    if (live && !on) {
      // Others in the session who hold review on keep it on; people who left let go with us.
      setReviewHold(live.doc, personKey(), myName(), false, presentPeople(live));
      if (!sessionReviewOn(live.doc) && !closeGate(live)) return actions.toast(waiting);
    }
    if (live && on) {
      setReviewHold(live.doc, personKey(), myName(), true);
      if (live.hub) openGate(live);
    }
    writePref("agentReview", on ? "1" : "");
    useCollab.setState({ review: on });
    live?.awareness.setLocalStateField("review", on || undefined);
    const shared = !!live?.connection;
    const others = live && !on && sessionReviewOn(live.doc);
    actions.toast(
      on
        ? `Review on: AI agents' edits${shared ? " in this session" : ""} now wait for you to accept or reject them.`
        : others
          ? "Review off for you; others in the session still have it on."
          : "Review off: AI agents' edits apply directly again (Ctrl+Z undoes them).",
    );
  },

  /** The design now and with the proposal (the agent's on this computer or the folder's, or the relay agent's `id`), for the Compare view. */
  projects(id?: string): { base: Project; proposed: Project } | null {
    if (id) {
      const rec = live && proposalById(live.doc, id);
      const now = useApp.getState().project;
      if (!rec || !now) return null;
      const pre = previewProposal(live!.doc, rec, now);
      return { base: pre.base, proposed: pre.proposed };
    }
    const p = useCollab.getState().proposal;
    if (!p) return null;
    if (p.source === "live" && live?.gate) return { base: live.gate.base(), proposed: live.gate.proposed() };
    const now = useApp.getState().project;
    if (p.source === "folder" && folderProposal && now) return { base: now, proposed: mergeProjects(folderProposal.ours, now, folderProposal.next) };
    return null;
  },

  /** Applies the proposal: one undo step. False when it was refused (gone, or changed since shown). */
  accept(id?: string): boolean {
    if (id) {
      const shown = useCollab.getState().remote.find((r) => r.id === id);
      if (!live || !shown) return (actions.toast("That proposal is gone. The agent may have withdrawn it."), false);
      const res = acceptProposal(live.doc, id, myName(), LOCAL, { expected: shown.updated, base: useApp.getState().project ?? undefined });
      if (!res.ok) return (actions.toast(res.problem), false);
      const overlap = res.overlaps.length ? ` ${res.overlaps.slice(0, 3).join(", ")}${res.overlaps.length > 3 ? " and more" : ""} also changed meanwhile; check ${res.overlaps.length === 1 ? "it" : "them"}.` : "";
      actions.toast(`Accepted: ${res.summary}.${overlap} Ctrl+Z takes it back.`);
      return true;
    }
    const p = useCollab.getState().proposal;
    if (!p) return false;
    if (p.source === "live" && live?.gate) live.gate.accept(LOCAL);
    else if (p.source === "folder" && folderProposal) {
      const held = folderProposal;
      folderProposal = null;
      actions.editProject((now) => mergeProjects(held.ours, now, held.next));
    }
    useCollab.setState({ proposal: null });
    actions.toast(`Accepted: ${p.summary}. Ctrl+Z takes it back.`);
    return true;
  },

  /** Drops the proposal; agents see their changes taken back, and the folder is written back as it was. */
  reject(id?: string) {
    if (id) {
      const shown = useCollab.getState().remote.find((r) => r.id === id);
      if (!live || !shown || !rejectProposal(live.doc, id, myName())) return actions.toast("That proposal is gone. The agent may have withdrawn it.");
      return actions.toast(`Rejected: ${shown.summary}. ${shown.agents[0]} sees its changes taken back.`);
    }
    const p = useCollab.getState().proposal;
    if (!p) return;
    if (p.source === "live" && live?.gate) live.gate.reject();
    else if (p.source === "folder") {
      folderProposal = null;
      void saveProjectNow();
    }
    useCollab.setState({ proposal: null });
    actions.toast(`Rejected: ${p.summary}.${p.source === "folder" ? " The project folder was written back as it is here." : " The agent sees its changes taken back."}`);
  },

  /** Takes back an agent's change made without review, keeping what others did since: one undo step. */
  undoDirect(key: number) {
    const held = directEdits.get(key);
    directEdits.delete(key);
    useCollab.setState((s) => ({ direct: s.direct.filter((d) => d.key !== key) }));
    if (!held) return;
    actions.editProject((now) => mergeProjects(held.after, now, held.before));
    actions.toast("Undone. Ctrl+Z brings it back.");
  },

  /** Keeps an agent's change made without review. */
  keepDirect(key: number) {
    directEdits.delete(key);
    useCollab.setState((s) => ({ direct: s.direct.filter((d) => d.key !== key) }));
  },
};

// A project closed: nothing waits any more.
useApp.subscribe((s, prev) => {
  if (s.dir !== prev.dir || (!s.project && prev.project)) {
    folderProposal = null;
    if (useCollab.getState().proposal?.source === "folder") useCollab.setState({ proposal: null });
  }
});
