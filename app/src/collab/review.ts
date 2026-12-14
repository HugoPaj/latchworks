// Review mode for AI agents: their edits arrive as a proposal that the user accepts or rejects,
// instead of changing the design directly.
//
// Agents on this computer share the project through a Yjs document (agent-link.ts). With review
// on, they are given a staging copy of it instead of the document the window shows. Everything
// that happens in the real document (the user's edits, other people's in a live session) is
// passed on to the staging copy at once, so agents always work on the current design; what the
// agents do stays in the staging copy until the user accepts it, which merges exactly their
// changes into the real document (one undo step). Rejecting writes the current design back over
// the staging copy, so the agents see their changes taken back.
//
// No DOM and no app state here: tests drive it with plain Yjs documents.

import * as Y from "yjs";
import type { Project } from "../../../core/model/types.ts";
import { approveUpdate } from "./review-session.ts";
import { SharedProject, writeProject } from "./shared.ts";

/** Origin of updates passed on from the real document to the staging copy. */
const FROM_MAIN = "review-from-main";
/** Origin of the write-back that takes a rejected proposal back. */
const REJECT = "review-reject";

export class ReviewGate {
  readonly main: Y.Doc;
  readonly staging: Y.Doc;
  private stagingView: SharedProject;
  private mainView: SharedProject;
  /** Names of the agents whose changes are waiting, in the order they first changed something. */
  private waiting: string[] = [];
  private listeners = new Set<() => void>();

  constructor(main: Y.Doc) {
    this.main = main;
    this.staging = new Y.Doc();
    Y.applyUpdate(this.staging, Y.encodeStateAsUpdate(main), FROM_MAIN);
    this.stagingView = new SharedProject(this.staging);
    this.mainView = new SharedProject(main);
    main.on("update", this.forward);
    this.staging.on("afterTransaction", this.onStaging);
  }

  /** Called whenever a proposal appears, grows or is settled. */
  onChange(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** True while agents have changes the user has not accepted or rejected. */
  pending(): boolean {
    return this.waiting.length > 0;
  }

  /** The agents with changes waiting. */
  agents(): string[] {
    return [...this.waiting];
  }

  /** Shows each cell with the testbench `project` shows (the user's own choice). */
  remember(project: Project) {
    this.mainView.remember(project);
    this.stagingView.remember(project);
  }

  /** The design as it is (what the window shows). */
  base(): Project {
    return this.mainView.read();
  }

  /** The design with the agents' changes. */
  proposed(): Project {
    return this.stagingView.read();
  }

  /** Merges the agents' changes into the real document under `origin` (the window's own, so one Ctrl+Z takes them back). */
  accept(origin: unknown) {
    const missing = Y.encodeStateAsUpdate(this.staging, Y.encodeStateVector(this.main));
    this.waiting = [];
    // Marked as accepted first, so the other windows of a live session do not take the agents'
    // changes for edits made without review (review-session.ts, agentWrites).
    this.main.transact(() => approveUpdate(this.main, missing));
    Y.applyUpdate(this.main, missing, origin);
    this.emit();
  }

  /** Takes the agents' changes back in the staging copy; the agents receive that too. */
  reject() {
    const proposed = this.proposed();
    const base = this.base();
    this.waiting = [];
    this.staging.transact(() => writeProject(this.staging, proposed, base), REJECT);
    this.emit();
  }

  destroy() {
    this.main.off("update", this.forward);
    this.staging.off("afterTransaction", this.onStaging);
    this.stagingView.destroy();
    this.mainView.destroy();
    this.staging.destroy();
    this.listeners.clear();
  }

  private forward = (update: Uint8Array) => {
    Y.applyUpdate(this.staging, update, FROM_MAIN);
  };

  private onStaging = (tr: Y.Transaction) => {
    if (tr.origin === FROM_MAIN || tr.origin === REJECT || !tr.changed.size) return;
    const name = agentName(tr.origin);
    if (!this.waiting.includes(name)) this.waiting.push(name);
    this.emit();
  };

  private emit() {
    for (const f of this.listeners) f();
  }
}

/** The name an agent's transactions carry (an AgentPeer), or a generic one. */
function agentName(origin: unknown): string {
  return typeof origin === "object" && origin !== null && typeof (origin as { name?: unknown }).name === "string" ? (origin as { name: string }).name : "AI agent";
}
