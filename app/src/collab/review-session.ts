// Review mode in a live session: agents that join through a relay propose instead of editing.
//
// Every peer of a relay room receives every other peer's Yjs updates, and with end-to-end
// encryption the relay cannot read or filter them, so the gate is cooperative: the review
// setting and the proposals travel in the shared document itself, beside the project.
//
//   reviewHolders    Y.Map  person key -> { name, at }: review is on for the whole session while
//                           any person holds it (each window holds it while its own switch is on)
//   reviewProposals  Y.Map  proposal id -> ProposalRecord, written only by the agent that made it
//   reviewDecisions  Y.Map  proposal id -> Decision, written only by people's windows
//   reviewApproved   Y.Map  client id -> clock: changes up to there were accepted by a person
//
// An agent (tools/mcp-session.ts) whose session has review on edits a fork of the document
// (`AgentReview`), not the shared one; the fork keeps receiving everyone's changes, and what the
// agent changed (the fork's own updates, encoded against the shared document) is published as a
// proposal. A person's window shows it like an agent's proposal on this computer and accepts it
// (`acceptProposal`: the update applied in one transaction, one undo step, merged the CRDT way)
// or rejects it (`rejectProposal`). The two sides never write the same key, so a decision and
// an agent's newer version of its proposal cannot overwrite each other.
//
// A peer that ignores the setting (an older MCP server) writes into the project directly; the
// windows see it (`agentWrites`: new content in the project from a client whose presence says it
// is an agent, not covered by `reviewApproved`) and offer to undo it.
//
// No DOM and no app state here: tests drive it with plain Yjs documents.

import * as Y from "yjs";
import type { Project } from "../../../core/model/types.ts";
import { describeEdit } from "./agent-link.ts";
import { SharedProject, writeProject } from "./shared.ts";

export const HOLDERS = "reviewHolders";
export const PROPOSALS = "reviewProposals";
export const DECISIONS = "reviewDecisions";
export const APPROVED = "reviewApproved";
const REVIEW_ROOTS = [HOLDERS, PROPOSALS, DECISIONS, APPROVED];
/** The roots that hold the design (shared.ts). */
const PROJECT_ROOTS = new Set(["project", "cells", "comments"]);

/** Origin of updates passed on from the shared document to an agent's fork. */
const FROM_MAIN = "review-from-main";
/** Origin of an agent's writes of its own proposal records. */
const PUBLISH = "review-publish";

/** Decisions older than this are dropped when a new one is written. */
const KEEP_DECISIONS_MS = 7 * 24 * 3600_000;
/** At most this many changed fields are listed in a proposal (for the overlap check). */
const MAX_CHANGES = 400;

/** One field the proposal changes: where, and its value before and after as JSON (null: absent). */
export interface FieldChange {
  path: string[];
  from: string | null;
  to: string | null;
}

export interface ProposalRecord {
  v: 1;
  id: string;
  /** The agent's name, as its presence shows it. */
  agent: string;
  /** The agent's client id in the session (its presence). */
  client: number;
  /** When the proposal was first made and last changed (ms). */
  at: number;
  updated: number;
  /** The agent's own one-line summary; windows show their own (`previewProposal`). */
  summary: string;
  /** The agent's changes: a Yjs update against the shared document. */
  update: Uint8Array;
  changes: FieldChange[];
  /** True when there were more changes than `changes` lists. */
  more?: boolean;
}

export interface Decision {
  status: "accepted" | "rejected";
  by: string;
  at: number;
}

export interface Holder {
  key: string;
  name: string;
  at: number;
}

// ---------- the setting ----------

/** The people holding review on in this session's document. */
export function reviewHolders(doc: Y.Doc): Holder[] {
  const out: Holder[] = [];
  for (const [key, v] of doc.getMap<unknown>(HOLDERS).entries()) {
    const r = v as { name?: unknown; at?: unknown } | null;
    out.push({ key, name: typeof r?.name === "string" && r.name ? r.name : "Someone", at: typeof r?.at === "number" ? r.at : 0 });
  }
  return out.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
}

/** True while anyone in the session holds review on. */
export function sessionReviewOn(doc: Y.Doc): boolean {
  return doc.getMap(HOLDERS).size > 0;
}

/**
 * Holds review on for this person, or lets it go. Letting go also drops the holds of people no
 * longer in the session (`present`: the person keys in it now), so someone who left with review
 * on does not keep it on for everyone; a person still here keeps theirs.
 */
export function setReviewHold(doc: Y.Doc, key: string, name: string, on: boolean, present?: Set<string>, now = Date.now()) {
  const holders = doc.getMap<unknown>(HOLDERS);
  doc.transact(() => {
    if (on) {
      const was = holders.get(key) as { name?: unknown } | undefined;
      if (was?.name !== name) holders.set(key, { name, at: now });
      return;
    }
    if (holders.has(key)) holders.delete(key);
    if (present) for (const k of [...holders.keys()]) if (!present.has(k)) holders.delete(k);
  });
}

// ---------- proposals as the windows see them ----------

function asRecord(id: string, v: unknown): ProposalRecord | null {
  const r = v as Partial<ProposalRecord> | null;
  if (!r || typeof r !== "object" || !(r.update instanceof Uint8Array)) return null;
  return {
    v: 1,
    id,
    agent: typeof r.agent === "string" && r.agent ? r.agent.slice(0, 60) : "AI agent",
    client: typeof r.client === "number" ? r.client : 0,
    at: typeof r.at === "number" ? r.at : 0,
    updated: typeof r.updated === "number" ? r.updated : 0,
    summary: typeof r.summary === "string" ? r.summary.slice(0, 400) : "",
    update: r.update,
    changes: Array.isArray(r.changes) ? r.changes.filter((c) => c && Array.isArray(c.path) && c.path.every((s) => typeof s === "string")).slice(0, MAX_CHANGES) : [],
    ...(r.more ? { more: true } : {}),
  };
}

export function decisionOf(doc: Y.Doc, id: string): Decision | null {
  const d = doc.getMap<unknown>(DECISIONS).get(id) as Partial<Decision> | undefined;
  if (!d || (d.status !== "accepted" && d.status !== "rejected")) return null;
  return { status: d.status, by: typeof d.by === "string" ? d.by : "Someone", at: typeof d.at === "number" ? d.at : 0 };
}

/** The proposals waiting for a decision, oldest first. */
export function pendingProposals(doc: Y.Doc): ProposalRecord[] {
  const out: ProposalRecord[] = [];
  for (const [id, v] of doc.getMap<unknown>(PROPOSALS).entries()) {
    if (decisionOf(doc, id)) continue;
    const r = asRecord(id, v);
    if (r) out.push(r);
  }
  return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

export function proposalById(doc: Y.Doc, id: string): ProposalRecord | null {
  return asRecord(id, doc.getMap<unknown>(PROPOSALS).get(id));
}

export interface ProposalPreview {
  base: Project;
  proposed: Project;
  /** What the proposal does to the design as it is now. */
  summary: string;
  /** Fields someone else changed since the agent made its change, or that it no longer sets. */
  overlaps: string[];
  /** Why it cannot be accepted now (with what to do); null when it can. */
  problem: string | null;
}

/** The name of the top-level type `t` lives in. */
function rootOf(t: unknown): string | null {
  while (t instanceof Y.AbstractType && t._item) t = t._item.parent;
  return t instanceof Y.AbstractType ? Y.findRootTypeKey(t) : null;
}

/**
 * The design now and with the proposal applied, on a scratch copy of `doc`. `base` is the design
 * as the window reads it (so each cell keeps the testbench this person shows).
 */
export function previewProposal(doc: Y.Doc, rec: ProposalRecord, base?: Project): ProposalPreview {
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    let touchesReview = false;
    scratch.on("afterTransaction", (tr: Y.Transaction) => {
      for (const t of tr.changed.keys()) if (REVIEW_ROOTS.includes(rootOf(t) ?? "")) touchesReview = true;
    });
    let problem: string | null = null;
    try {
      Y.applyUpdate(scratch, rec.update);
    } catch {
      problem = "This proposal cannot be read. Reject it and ask the agent to make the change again.";
    }
    if (!problem && (scratch.store.pendingStructs || scratch.store.pendingDs)) problem = "This proposal builds on changes that have not reached this window yet. Wait a moment, then try again.";
    if (!problem && touchesReview) problem = "This proposal also changes the review settings. Reject it.";
    const now = base ?? readOnce(doc);
    const view = new SharedProject(scratch);
    view.remember(now);
    const proposed = view.read();
    view.destroy();
    return { base: now, proposed, summary: describeEdit(now, proposed), overlaps: overlapsOf(rec, now, proposed), problem };
  } finally {
    scratch.destroy();
  }
}

function readOnce(doc: Y.Doc): Project {
  const v = new SharedProject(doc);
  const p = v.read();
  v.destroy();
  return p;
}

export type AcceptResult = { ok: true; summary: string; overlaps: string[] } | { ok: false; problem: string };

/**
 * Applies a proposal to the shared document under `origin` (the window's own, so one Ctrl+Z takes
 * it back), marks the agent's changes as approved and records the decision. `expected` is the version the person looked at (`ProposalRecord.updated`): a
 * proposal changed since is refused. Concurrent edits merge the CRDT way: where someone changed
 * the same field since, `overlaps` names it.
 */
export function acceptProposal(doc: Y.Doc, id: string, by: string, origin: unknown, opts: { expected?: number; base?: Project; now?: number } = {}): AcceptResult {
  const rec = proposalById(doc, id);
  if (!rec) return { ok: false, problem: "That proposal is gone. The agent may have withdrawn it." };
  if (decisionOf(doc, id)) return { ok: false, problem: "That proposal was already decided." };
  if (opts.expected !== undefined && rec.updated !== opts.expected) return { ok: false, problem: "The agent changed this proposal while you looked at it. Review it again, then accept." };
  const pre = previewProposal(doc, rec, opts.base);
  if (pre.problem) return { ok: false, problem: pre.problem };
  const at = opts.now ?? Date.now();
  // Three transactions in this order, never one: applying an update marks its transaction as
  // remote, and our own writes in it would make Yjs think another peer uses our client id. The
  // approval goes first, so no window takes the agent's changes for unreviewed ones.
  doc.transact(() => approveUpdate(doc, rec.update));
  Y.applyUpdate(doc, rec.update, origin);
  doc.transact(() => decide(doc, id, { status: "accepted", by, at }));
  const after = readOnce(doc);
  return { ok: true, summary: pre.summary, overlaps: overlapsOf(rec, pre.base, after) };
}

/** Drops a proposal: the agent sees the decision and takes its changes back. */
export function rejectProposal(doc: Y.Doc, id: string, by: string, now = Date.now()): boolean {
  if (!doc.getMap(PROPOSALS).has(id) || decisionOf(doc, id)) return false;
  doc.transact(() => decide(doc, id, { status: "rejected", by, at: now }));
  return true;
}

function decide(doc: Y.Doc, id: string, d: Decision) {
  const decisions = doc.getMap<unknown>(DECISIONS);
  decisions.set(id, d);
  // The update is applied or dropped: nobody needs its bytes any more.
  doc.getMap(PROPOSALS).delete(id);
  for (const [k, v] of [...decisions.entries()]) if (typeof (v as Decision)?.at === "number" && (v as Decision).at < d.at - KEEP_DECISIONS_MS) decisions.delete(k);
}

/** Marks the changes in `update` as accepted by a person (before applying it, in a transaction of its own). */
export function approveUpdate(doc: Y.Doc, update: Uint8Array) {
  const approved = doc.getMap<number>(APPROVED);
  const { to } = Y.parseUpdateMeta(update);
  for (const [client, clock] of to) {
    const key = String(client);
    if ((approved.get(key) ?? 0) < clock) approved.set(key, clock);
  }
}

/**
 * The clients among `agents` that wrote new content into the design in this transaction without
 * a person accepting it (their presence says they are agents; `reviewApproved` does not cover it).
 * Deleting only, without writing anything, is not seen: Yjs does not record who deleted.
 */
export function agentWrites(tr: Y.Transaction, agents: Set<number>): number[] {
  const out: number[] = [];
  const approved = tr.doc.getMap<number>(APPROVED);
  for (const [client, end] of tr.afterState) {
    if (!agents.has(client)) continue;
    const start = tr.beforeState.get(client) ?? 0;
    if (end <= start) continue;
    const ok = approved.get(String(client)) ?? 0;
    const structs = tr.doc.store.clients.get(client) ?? [];
    let hit = false;
    for (let i = Y.findIndexSS(structs, start); i < structs.length && !hit; i++) {
      const s = structs[i];
      if (s.id.clock >= end) break;
      if (!(s instanceof Y.Item) || s.id.clock + s.length <= ok) continue;
      if (PROJECT_ROOTS.has(rootOf(s.parent) ?? "")) hit = true;
    }
    if (hit) out.push(client);
  }
  return out;
}

// ---------- field changes and overlaps ----------

type Json = unknown;
const isRec = (v: unknown): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const isItems = (v: unknown): v is { id: string }[] => Array.isArray(v) && v.length > 0 && v.every((x) => isRec(x) && typeof x.id === "string");
const leaf = (v: Json): string | null => (v === undefined ? null : JSON.stringify(v));

/** Every field that differs between two designs, keyed the way the shared document keys them. */
export function fieldChanges(a: Project, b: Project, limit = MAX_CHANGES): { changes: FieldChange[]; more: boolean } {
  const out: FieldChange[] = [];
  let more = false;
  const walk = (x: Json, y: Json, path: string[]) => {
    if (x === y) return;
    if (out.length >= limit) return void (more = true);
    if (isRec(x) && isRec(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], [...path, k]);
      return;
    }
    if ((isItems(x) || x === undefined) && (isItems(y) || y === undefined) && (isItems(x) || isItems(y))) {
      const byId = (l: Json) => new Map((Array.isArray(l) ? (l as { id: string }[]) : []).map((i) => [i.id, i as Json]));
      const mx = byId(x);
      const my = byId(y);
      for (const id of new Set([...mx.keys(), ...my.keys()])) walk(mx.get(id), my.get(id), [...path, `#${id}`]);
      return;
    }
    const lx = leaf(x);
    const ly = leaf(y);
    if (lx !== ly) out.push({ path, from: lx, to: ly });
  };
  walk(a, b, []);
  return { changes: out, more };
}

function valueAt(p: Project, path: string[]): string | null {
  let v: Json = p;
  for (const seg of path) {
    if (v === undefined || v === null) return null;
    if (seg.startsWith("#") && Array.isArray(v)) v = (v as { id?: string }[]).find((i) => isRec(i) && i.id === seg.slice(1));
    else if (isRec(v)) v = v[seg];
    else return null;
  }
  return leaf(v);
}

/** "R1 value", "amp: sim.tran": a field change in words. */
export function changeLabel(p: Project, path: string[]): string {
  const cellAt = path[0] === "cells" ? p.cells.find((c) => `#${c.id}` === path[1]) : undefined;
  if (cellAt && (path[2] === "parts" || path[2] === "wires") && path[3]) {
    const item = (cellAt[path[2]] as { id: string; name?: string }[]).find((i) => `#${i.id}` === path[3]);
    const what = item?.name ?? (path[2] === "wires" ? "a wire" : path[3].slice(1));
    return path.length > 4 ? `${what} ${path.slice(4).join(".")}` : what;
  }
  if (cellAt) return `${cellAt.name}: ${path.slice(2).map((s) => s.replace(/^#/, "")).join(".")}`;
  return path.map((s) => s.replace(/^#/, "")).join(".");
}

/**
 * The fields of a proposal where it and someone else disagree: changed by someone else since the
 * agent's fork (`base` holds neither the agent's old nor its new value), or not set to the
 * agent's value once applied (a concurrent write won).
 */
function overlapsOf(rec: ProposalRecord, base: Project, after: Project): string[] {
  const out = new Set<string>();
  for (const c of rec.changes) {
    const now = valueAt(base, c.path);
    const then = valueAt(after, c.path);
    if ((now !== c.from && now !== c.to) || then !== c.to) out.add(changeLabel(base.cells.length ? base : after, c.path));
  }
  return [...out];
}

// ---------- the agent's side ----------

export interface AgentReviewOptions {
  /** The agent's name (its presence's). */
  name: () => string;
  now?: () => number;
  newId?: () => string;
  /** Called with each decision people make on this agent's proposals, in words. */
  onNotice?: (text: string) => void;
}

const randomId = () => `p-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
const sameProject = (a: Project, b: Project) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * An agent's way into a live session's document: straight in while review is off, through a fork
 * published as a proposal while it is on (or while one of its proposals waits).
 */
export class AgentReview {
  readonly main: Y.Doc;
  private mainView: SharedProject;
  private fork: Y.Doc | null = null;
  private forkView: SharedProject | null = null;
  private id: string | null = null;
  /** The summary last published: the window deletes the record with its decision, so the notice reads it here. */
  private lastSummary = "";
  private notices: string[] = [];
  private opts: Required<Omit<AgentReviewOptions, "onNotice">> & Pick<AgentReviewOptions, "onNotice">;

  constructor(main: Y.Doc, opts: AgentReviewOptions) {
    this.main = main;
    this.mainView = new SharedProject(main);
    this.opts = { now: () => Date.now(), newId: randomId, ...opts };
  }

  /** True while the agent's edits go to its fork: review is on, or a proposal of its waits. */
  held(): boolean {
    return !!this.fork || sessionReviewOn(this.main);
  }

  /** The id of the proposal waiting now, if any. */
  pendingId(): string | null {
    return this.fork && this.id && this.main.getMap(PROPOSALS).has(this.id) ? this.id : null;
  }

  /** The design as the agent sees it: the session's, with its waiting proposal. */
  read(): Project {
    return (this.forkView ?? this.mainView).read();
  }

  write(next: Project, origin: unknown = "agent") {
    if (!this.held()) {
      const prev = this.mainView.read();
      this.main.transact(() => writeProject(this.main, prev, next), origin);
      return;
    }
    this.openFork();
    const prev = this.forkView!.read();
    this.fork!.transact(() => writeProject(this.fork!, prev, next), origin);
    this.publish();
  }

  /** What the agent's last edit is waiting for, in words for its tool reply; null when nothing waits. */
  note(): string | null {
    const id = this.pendingId();
    if (!id) return null;
    const rec = proposalById(this.main, id);
    const people = reviewHolders(this.main).map((h) => h.name);
    return `Waiting for review: ${rec?.summary ?? "your change"}. ${people.length ? `${people.join(", ")} review${people.length === 1 ? "s" : ""}` : "A person in the session reviews"} AI edits in this session, so the change is a proposal (${id}) the others see only once a person accepts it. Your next reads include it. Tell them what you changed and why.`;
  }

  /** The decisions people made since the last call, in words. */
  takeNotices(): string[] {
    return this.notices.splice(0);
  }

  destroy() {
    this.dropFork();
    this.mainView.destroy();
  }

  private openFork() {
    if (this.fork) return;
    const fork = new Y.Doc();
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(this.main), FROM_MAIN);
    this.fork = fork;
    this.forkView = new SharedProject(fork);
    this.id = this.opts.newId();
    this.main.on("update", this.forward);
  }

  private dropFork() {
    if (!this.fork) return;
    this.main.off("update", this.forward);
    this.forkView?.destroy();
    this.fork.destroy();
    this.fork = null;
    this.forkView = null;
    this.id = null;
    this.lastSummary = "";
  }

  // After the update is in the fork too, so both views are current when a decision is handled
  // (plain observers run before the views' deep ones, and before the update reaches the fork).
  private forward = (update: Uint8Array) => {
    if (!this.fork) return;
    Y.applyUpdate(this.fork, update, FROM_MAIN);
    this.onDecision();
  };

  /** Writes (or withdraws) the proposal: everything in the fork the shared document lacks. */
  private publish() {
    if (!this.fork || !this.forkView || !this.id) return;
    const base = this.mainView.read();
    const proposed = this.forkView.read();
    const proposals = this.main.getMap<unknown>(PROPOSALS);
    const id = this.id;
    if (sameProject(base, proposed)) {
      // The agent took its own change back: nothing waits.
      if (proposals.has(id)) this.main.transact(() => proposals.delete(id), PUBLISH);
      this.dropFork();
      return;
    }
    const { changes, more } = fieldChanges(base, proposed);
    const was = proposalById(this.main, id);
    const now = this.opts.now();
    const rec: ProposalRecord = {
      v: 1,
      id,
      agent: this.opts.name(),
      client: this.main.clientID,
      at: was?.at ?? now,
      updated: Math.max(now, (was?.updated ?? 0) + 1),
      summary: describeEdit(base, proposed),
      update: Y.encodeStateAsUpdate(this.fork, Y.encodeStateVector(this.main)),
      changes,
      ...(more ? { more: true } : {}),
    };
    this.lastSummary = rec.summary;
    this.main.transact(() => proposals.set(id, rec), PUBLISH);
  }

  private onDecision() {
    const id = this.id;
    if (!id || !this.fork) return;
    const d = decisionOf(this.main, id);
    if (!d) return;
    const summary = (proposalById(this.main, id)?.summary ?? this.lastSummary).trim() || "your change";
    // The record's bytes are not needed once decided (the window drops them too).
    if (this.main.getMap(PROPOSALS).has(id)) this.main.transact(() => this.main.getMap(PROPOSALS).delete(id), PUBLISH);
    if (d.status === "rejected") {
      this.dropFork();
      this.notice(`${d.by} rejected your proposal (${summary}); it was taken back. Ask them what they want instead before trying again.`);
      return;
    }
    this.notice(`${d.by} accepted your proposal (${summary}); it is now part of the shared design.`);
    // Edits made after the version that was accepted wait as a proposal of their own.
    const left = !sameProject(this.mainView.read(), this.forkView!.read());
    if (left) {
      this.id = this.opts.newId();
      this.publish();
      this.notice(`Your later changes wait for review as proposal ${this.id}.`);
    } else this.dropFork();
  }

  private notice(text: string) {
    this.notices.push(text);
    this.opts.onNotice?.(text);
  }
}
