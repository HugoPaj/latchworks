// The review dock at the right of the window: comments pinned to devices, nets and layout
// places; proposals from AI agents waiting for review; and the queue of simulation jobs.
// Open from Edit → Review and Simulate → Jobs; it stays open across workspaces.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { addComment, anchorText, deleteComment, editComment, orphaned, replyTo, setResolved, threads } from "../model/comments.ts";
import type { Comment, CommentAnchor } from "../../../core/model/types.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { review, useCollab, type Proposal, type RemoteProposal } from "../collab/session.ts";
import { actions, derived, pdkOf, useApp } from "../store.ts";
import { proposalLayoutDiffs } from "../model/layout-review.ts";
import { useCompareKind } from "./LayoutCompare.tsx";
import { Icon } from "./Icon.tsx";
import { Switch } from "./Switch.tsx";
import { closePopoutWindow, openPopoutWindow, PopoutPortal } from "./PopoutWindow.tsx";
import { useProposalView } from "./proposal-view.ts";
import { jobSeconds, ordered, queueSummary, type Job } from "../model/jobs.ts";
import { cancelAll, cancelJob, clearDone, removeJob, useJobs } from "../jobs-store.ts";
import { ContextMenu, menuPointFor, type MenuEntry } from "./ContextMenu.tsx";
import { copyText } from "./show-in.ts";
import { command } from "../shortcuts.ts";
import { runAll as runAllSpecs } from "../specs-run.ts";

/** Runs a job of this kind again, on the design as it is now. */
function rerunJob(job: Job) {
  if (job.kind === "simulate") command("simulate").run();
  else if (job.kind === "spec") void runAllSpecs();
  else if (job.kind === "signoff") void layoutActions.runSignoff("all");
}

function jobMenu(job: Job, openLog: () => void): MenuEntry[] {
  const active = job.status === "queued" || job.status === "running";
  const rerunnable = job.kind === "simulate" || job.kind === "spec" || job.kind === "signoff";
  return [
    active && { label: "Cancel", id: "cancel", onClick: () => cancelJob(job.id) },
    { label: "Rerun", id: "rerun", disabled: active || !rerunnable, disabledReason: active ? "It is still running" : "Start this one again from where it came from", onClick: () => rerunJob(job) },
    { type: "divider" },
    { label: "Open log", id: "log", disabled: !job.log && !job.message, disabledReason: "Nothing was written yet", onClick: openLog },
    { label: "Copy summary", id: "copy", onClick: () => void copyText([`${job.label}: ${STATUS_TEXT[job.status]}`, job.message, job.log ? `\n${job.log}` : ""].filter(Boolean).join("\n"), "Job summary copied") },
    { type: "divider" },
    { label: "Remove from list", id: "remove", danger: true, disabled: active, disabledReason: "Cancel it first", onClick: () => removeJob(job.id) },
  ];
}
import "./review.css";

export type DockTab = "comments" | "proposals" | "jobs";

export const useDock = create<{ tab: DockTab | null; scope: "cell" | "all"; showResolved: boolean }>(() => ({ tab: null, scope: "cell", showResolved: false }));

/** Opens the dock on a tab; the same tab again closes it. */
export function toggleDock(tab: DockTab) {
  useDock.setState((s) => ({ tab: s.tab === tab ? null : tab }));
}

const author = () => useCollab.getState().me.name || "You";

/**
 * What a new comment is pinned to: in a layout, the middle of the selected shapes (or of the
 * cell); in a schematic, the selected part, else the net of the selected wire. Null, with the
 * reason, when nothing suitable is selected.
 */
export function anchorHere(): { anchor: CommentAnchor } | { why: string } {
  const s = useApp.getState();
  const d = derived(s);
  if (!d) return { why: "Open a schematic first." };
  if (s.workspace === "layout") {
    const l = useLayout.getState();
    const cell = l.layouts[d.cell.id];
    if (!cell) return { why: "Generate the layout first (Layout → Generate), then select a shape to comment on." };
    const shapes = cell.shapes.filter((x) => l.selected.includes(x.id));
    const box = shapes.length ? shapes.reduce<{ x1: number; y1: number; x2: number; y2: number }>((b, x) => ({ x1: Math.min(b.x1, x.x1), y1: Math.min(b.y1, x.y1), x2: Math.max(b.x2, x.x2), y2: Math.max(b.y2, x.y2) }), { x1: shapes[0].x1, y1: shapes[0].y1, x2: shapes[0].x2, y2: shapes[0].y2 }) : cell.bbox;
    return { anchor: { kind: "layout", cell: d.cell.id, x: Math.round((box.x1 + box.x2) / 2), y: Math.round((box.y1 + box.y2) / 2), ...(shapes.length ? { layer: shapes[0].layer } : {}) } };
  }
  const part = s.selection.parts[0];
  if (part) return { anchor: { kind: "part", cell: d.cell.id, part } };
  const wire = s.selection.wires[0];
  const net = wire ? d.conn.byWire.get(wire) : null;
  if (net) return { anchor: { kind: "net", cell: d.cell.id, net: net.name } };
  return { why: "Select a part or a wire in the schematic (or a shape in the layout), then add the comment." };
}

/** Command: open the comments with a new comment on the selection. */
export function startComment() {
  const a = anchorHere();
  if ("why" in a) {
    useDock.setState({ tab: "comments" });
    return actions.toast(a.why);
  }
  useDock.setState({ tab: "comments" });
  draft.setState({ anchor: a.anchor });
}

const draft = create<{ anchor: CommentAnchor | null }>(() => ({ anchor: null }));

function apply(fn: () => void) {
  try {
    fn();
  } catch (e) {
    actions.toast((e as Error).message);
  }
}

export function postComment(anchor: CommentAnchor, text: string) {
  apply(() => actions.editProject((p) => addComment(p, anchor, author(), text).project));
}

/** Shows what a comment is pinned to: opens its schematic and selects the part or net, or the layout around the place. */
export function goTo(c: Comment) {
  const s = useApp.getState();
  if (!s.project?.cells.some((x) => x.id === c.anchor.cell)) return actions.toast("The schematic this comment was on has been deleted. Resolve or delete the comment.");
  if (s.cellId !== c.anchor.cell) actions.openCell(c.anchor.cell);
  const a = c.anchor;
  if (a.kind === "layout") {
    actions.setWorkspace("layout");
    const r = 2000;
    layoutActions.zoomTo({ x1: a.x - r, y1: a.y - r, x2: a.x + r, y2: a.y + r });
    return;
  }
  if (s.workspace !== "schematic") actions.setWorkspace("schematic");
  const d = derived();
  if (!d) return;
  if (a.kind === "part") {
    const part = d.cell.parts.find((p) => p.id === a.part);
    if (!part) return actions.toast("That part has been deleted. Resolve or delete the comment.");
    actions.select([part.id]);
    actions.zoomTo({ x: part.x, y: part.y });
  } else {
    const net = d.conn.byName.get(a.net);
    const wires = d.cell.wires.filter((w) => d.conn.byWire.get(w.id) === net);
    if (!wires.length) return actions.toast(`Net ${a.net.toUpperCase()} is no longer drawn. Resolve or delete the comment.`);
    actions.select([], wires.map((w) => w.id));
    actions.zoomTo({ x: (wires[0].x1 + wires[0].x2) / 2, y: (wires[0].y1 + wires[0].y2) / 2 });
  }
}

const ago = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
};

function Thread(props: { comment: Comment; replies: Comment[]; lost: boolean }) {
  const project = useApp((s) => s.project)!;
  const { comment: c, replies, lost } = props;
  const [reply, setReply] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <div className={`rv-thread${c.resolved ? " resolved" : ""}`} data-comment={c.id}>
      <button className={`rv-anchor link${lost ? " lost" : ""}`} title="Show it" onClick={() => goTo(c)}>
        <Icon name={c.anchor.kind === "layout" ? "chip" : c.anchor.kind === "net" ? "wire" : "select"} size={12} /> {anchorText(project, c.anchor)}
      </button>
      {[c, ...replies].map((m) => (
        <div key={m.id} className="rv-msg">
          <div className="rv-meta"><b>{m.author}</b> <span className="muted">{ago(m.at)}</span></div>
          {editing === m.id ? (
            <textarea autoFocus defaultValue={m.text} aria-label="Edit comment" onBlur={(e) => (apply(() => actions.editProject((p) => editComment(p, m.id, e.target.value))), setEditing(null))} onKeyDown={(e) => e.key === "Escape" && setEditing(null)} />
          ) : (
            <p onDoubleClick={() => setEditing(m.id)}>{m.text}</p>
          )}
        </div>
      ))}
      <div className="rv-reply">
        <input placeholder="Reply" aria-label="Reply" value={reply} onChange={(e) => setReply(e.target.value)} onKeyDown={(e) => e.key === "Enter" && reply.trim() && (apply(() => actions.editProject((p) => replyTo(p, c.id, author(), reply).project)), setReply(""))} />
        <button className="ghost small" data-comment-action="resolve" onClick={() => actions.editProject((p) => setResolved(p, c.id, !c.resolved))}>{c.resolved ? "Reopen" : "Resolve"}</button>
        <button className="icon small" title="Delete the comment and its replies" onClick={() => actions.editProject((p) => deleteComment(p, c.id))}><Icon name="trash" size={11} /></button>
      </div>
    </div>
  );
}

function CommentsPane() {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const { scope, showResolved } = useDock();
  const anchor = draft((s) => s.anchor);
  const [text, setText] = useState("");
  const orphanedIds = useMemo(() => new Set(project ? orphaned(project).map((x) => x.id) : []), [project]);
  if (!project) return null;
  const all = threads(project.comments ?? []);
  const shown = all.filter((t) => (scope === "all" || t.comment.anchor.cell === cellId) && (showResolved || !t.comment.resolved));
  const open = all.filter((t) => !t.comment.resolved).length;
  const post = () => {
    if (!anchor) return;
    postComment(anchor, text);
    if (text.trim()) {
      setText("");
      draft.setState({ anchor: null });
    }
  };
  return (
    <div className="rv-pane" data-review="comments">
      {anchor ? (
        <div className="rv-new">
          <div className="muted small">On {anchorText(project, anchor)}</div>
          <textarea autoFocus aria-label="New comment" data-comment="new" placeholder="What should be looked at?" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => {
            // Ctrl+Enter posts here; it is not also Simulate (shortcuts.ts lets it through while typing).
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.preventDefault(), e.stopPropagation(), post());
            else if (e.key === "Escape") draft.setState({ anchor: null });
          }} />
          <div className="rv-row">
            <span className="spacer" />
            <button className="ghost small" onClick={() => draft.setState({ anchor: null })}>Cancel</button>
            <button className="primary small" data-comment="post" title="Ctrl+Enter. Everyone in the project sees it." disabled={!text.trim()} onClick={post}>Comment</button>
          </div>
        </div>
      ) : (
        <button className="ghost small rv-add" data-comment="add" onClick={startComment}><Icon name="plus" size={11} /> Comment on the selection</button>
      )}
      <div className="rv-row">
        <div className="seg">
          <button className={scope === "cell" ? "on" : ""} onClick={() => useDock.setState({ scope: "cell" })}>This schematic</button>
          <button className={scope === "all" ? "on" : ""} onClick={() => useDock.setState({ scope: "all" })}>All</button>
        </div>
        <span className="spacer" />
        <Switch label="Resolved" title="Show resolved comments" checked={showResolved} onChange={(on) => useDock.setState({ showResolved: on })} />
      </div>
      {shown.length ? shown.map((t) => <Thread key={t.comment.id} comment={t.comment} replies={t.replies} lost={orphanedIds.has(t.comment.id)} />) : <p className="muted small">{open ? "No open comments on this cell." : "No comments yet."}</p>}
    </div>
  );
}

/**
 * Opens the Compare view on a waiting proposal: the design now against the design with it. `id`
 * names a proposal of an agent in the live session; without it, the one from this computer, else
 * the first in the session.
 */
export function reviewProposal(id?: string) {
  const { proposal, remote } = useCollab.getState();
  const pick = id ?? (proposal ? undefined : remote[0]?.id);
  if (pick ? !remote.some((r) => r.id === pick) : !proposal) return actions.toast("No AI proposal is waiting.");
  useProposalView.setState({ on: true, id: pick ?? null });
  useApp.setState({ modal: "compare" });
}

/** Opens Compare on a cell's layout diff in a waiting proposal. */
export function inspectLayoutDiff(cellId: string, id?: string) {
  if (useApp.getState().cellId !== cellId) actions.openCell(cellId);
  useCompareKind.setState({ kind: "layout" });
  reviewProposal(id);
}

/** The layout diff of each cell a waiting proposal changes the layout of, with a button to inspect it. */
function ProposalLayoutDiffs({ proposal, id }: { proposal: Proposal; id?: string }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const diffs = useMemo(() => {
    const pair = review.projects(id);
    if (!pair) return [];
    try {
      return proposalLayoutDiffs(pair.base, pair.proposed, pdkOf(pair.proposed, pdks));
    } catch {
      return [];
    }
  }, [proposal, id, project, pdks]);
  return (
    <>
      {diffs.map((d) => (
        <div key={d.cellId} className="rv-layout-diff" data-review="layout-diff">
          <span>Layout of <b>{d.cellName}</b>: {d.diff.summary}</span>
          <div className="rv-row">
            <button className="ghost small" data-review="inspect-layout" onClick={() => inspectLayoutDiff(d.cellId, id)}>Inspect layout diff</button>
          </div>
        </div>
      ))}
    </>
  );
}

/** One waiting proposal: who, what, and Compare / Reject / Accept. `remote` for an agent in the live session. */
function ProposalCard({ proposal, remote }: { proposal: Proposal; remote?: RemoteProposal }) {
  const id = remote?.id;
  return (
    <div className="rv-thread" data-review="proposal" data-proposal={id ?? proposal.source}>
      <div className="rv-meta"><b>{proposal.agents.join(", ")}</b> <span className="muted">proposes</span></div>
      <p>{proposal.summary}</p>
      {remote?.overlaps.length ? <p className="small" data-review="overlaps" title="Someone changed these since the agent did. Accepting merges both; the last writer's value stays.">Also changed meanwhile: {remote.overlaps.slice(0, 4).join(", ")}{remote.overlaps.length > 4 ? ` and ${remote.overlaps.length - 4} more` : ""}</p> : null}
      {remote?.problem ? <p className="small form-error" data-review="problem">{remote.problem}</p> : null}
      <ProposalLayoutDiffs proposal={proposal} id={id} />
      <div className="rv-row">
        <button className="ghost small" data-review="compare" onClick={() => reviewProposal(id)}>Review in Compare</button>
        <span className="spacer" />
        <button className="ghost small danger" data-review="reject" onClick={() => review.reject(id)}>Reject</button>
        <button className="primary small" data-review="accept" disabled={!!remote?.problem} title={remote?.problem ?? undefined} onClick={() => review.accept(id)}>Accept</button>
      </div>
    </div>
  );
}

function ProposalsPane() {
  const on = useCollab((s) => s.review);
  const proposal = useCollab((s) => s.proposal);
  const remote = useCollab((s) => s.remote);
  const direct = useCollab((s) => s.direct);
  const session = useCollab((s) => s.sessionReview);
  const shared = useCollab((s) => !!s.link);
  const agents = useCollab((s) => s.agents);
  const changes = useCollab((s) => s.agentChanges);
  return (
    <div className="rv-pane" data-review="proposals">
      <Switch label="Review AI edits before they apply" title={on ? "Agent edits wait here for approval." : "Agent edits apply at once (Ctrl+Z undoes them)."} data-review="mode" checked={on} onChange={(v) => review.set(v)} />
      {shared && (
        <div className="kv" data-review="session" title="In a live session, every agent's edits wait for review while anyone in it has review on. Only people can accept.">
          <span>Live session</span>
          <b>{session.on ? `Review on (${session.holders.join(", ")})` : "Review off"}</b>
        </div>
      )}
      {proposal && <ProposalCard proposal={proposal} />}
      {remote.map((r) => <ProposalCard key={r.id} proposal={r} remote={r} />)}
      {!proposal && !remote.length && <p className="muted small">{on || session.on ? "No pending proposals." : "Review is off."}</p>}
      {direct.length > 0 && (
        <>
          <h4>Edited without review</h4>
          {direct.map((d) => (
            <div key={d.key} className="rv-thread" data-review="direct">
              <div className="rv-meta"><b>{d.agent}</b> <span className="muted">changed</span></div>
              <p>{d.summary}</p>
              <div className="rv-row">
                <span className="spacer" />
                <button className="ghost small" data-review="keep-direct" onClick={() => review.keepDirect(d.key)}>Keep</button>
                <button className="primary small" data-review="undo-direct" title="Take this change back, keeping what others did since" onClick={() => review.undoDirect(d.key)}>Undo</button>
              </div>
            </div>
          ))}
        </>
      )}
      {agents.length ? <div className="kv"><span>Connected</span><b>{agents.map((a) => a.name).join(", ")}</b></div> : <p className="muted small">No agent connected. Connect one with File → Connect an AI agent.</p>}
      {changes.length > 0 && (
        <>
          <h4>Applied agent edits</h4>
          {changes.slice(0, 8).map((c, i) => <p key={i} className="small"><b style={{ color: c.color }}>{c.name}</b> {c.text}</p>)}
        </>
      )}
    </div>
  );
}

/** A line over every workspace while a proposal waits. */
export function ProposalBanner() {
  const local = useCollab((s) => s.proposal);
  const first = useCollab((s) => s.remote[0]);
  const more = useCollab((s) => s.remote.length + (s.proposal ? 1 : 0) - 1);
  const tab = useDock((s) => s.tab);
  const proposal = local ?? first;
  if (!proposal || tab === "proposals") return null;
  const id = local ? undefined : first?.id;
  return (
    <div className="rv-banner" role="status" data-review="banner">
      <span><b>{proposal.agents.join(", ")}</b> proposes: {proposal.summary}{more > 0 ? ` (${more} more waiting)` : ""}</span>
      <button className="ghost small" onClick={() => reviewProposal(id)}>Review</button>
      <button className="ghost small" onClick={() => review.reject(id)}>Reject</button>
      <button className="primary small" disabled={!local && !!first?.problem} title={!local ? first?.problem ?? undefined : undefined} onClick={() => review.accept(id)}>Accept</button>
    </div>
  );
}

const STATUS_TEXT: Record<Job["status"], string> = { queued: "waiting", running: "running", done: "done", failed: "failed", cancelled: "cancelled" };

function JobRow({ job, now }: { job: Job; now: number }) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const secs = jobSeconds(job, now);
  const active = job.status === "queued" || job.status === "running";
  return (
    <div
      className={`rv-job ${job.status}`}
      data-job={job.id}
      data-job-status={job.status}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget));
      }}
    >
      <div className="rv-job-line">
        <span className={`rv-status ${job.status}`}>{STATUS_TEXT[job.status]}</span>
        <b title={job.label}>{job.label}</b>
        {secs !== null && <span className="muted small">{secs < 60 ? `${secs.toFixed(1)} s` : `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, "0")}`}</span>}
        {active && <button className="ghost small" data-job-action="cancel" title={job.status === "queued" ? "Do not run it" : "Stop it"} onClick={() => cancelJob(job.id)}>Cancel</button>}
        {!active && (job.log || job.message) && <button className={`ghost small${open ? " on" : ""}`} data-job-action="log" aria-pressed={open} onClick={() => setOpen(!open)}>Log</button>}
      </div>
      {job.status === "running" && job.progress && (
        <>
          <div className={`wave-progress${job.progress.fraction === null ? " unknown" : ""}`}><div style={job.progress.fraction === null ? undefined : { width: `${100 * job.progress.fraction}%` }} /></div>
          <span className="muted small">{job.progress.text}</span>
        </>
      )}
      {job.message && <span className={`small${job.status === "failed" ? " form-error" : " muted"}`}>{job.message}</span>}
      {open && <pre data-job="log">{job.log || "The simulator wrote nothing."}</pre>}
      {menu && <ContextMenu x={menu.x} y={menu.y} label="Job" data={{ "data-jobs": "ctx-menu" }} items={jobMenu(job, () => setOpen(true))} onClose={() => setMenu(null)} />}
    </div>
  );
}

function JobsPane() {
  const jobs = useJobs((s) => s.jobs);
  const [now, setNow] = useState(Date.now());
  const busy = jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [busy]);
  const list = ordered(jobs);
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running").length;
  return (
    <div className="rv-pane" data-review="jobs">
      <div className="rv-row">
        <span className="small" data-jobs="summary"><b>{queueSummary(jobs)}</b></span>
        <button className="ghost small" disabled={!active} onClick={cancelAll}>Cancel all</button>
        <button className="ghost small" disabled={jobs.length === active} onClick={clearDone}>Clear finished</button>
      </div>
      {list.length ? list.slice(0, 300).map((j) => <JobRow key={j.id} job={j} now={now} />) : <p className="muted small">No jobs yet.</p>}
    </div>
  );
}

const TITLES: Record<DockTab, string> = { comments: "Comments", proposals: "Agent proposals", jobs: "Jobs" };

/** Extra tabs filled in by other modules (agent proposals, the job queue). */
const panes: Partial<Record<DockTab, () => React.ReactNode>> = { comments: () => <CommentsPane />, proposals: () => <ProposalsPane />, jobs: () => <JobsPane /> };

const DOCK_KEY = "latchworks.reviewDock";
const DOCK_MIN_W = 280;
const DOCK_MAX_W = 680;
const DOCK_MIN_H = 220;

interface DockGeom { x: number; y: number; w: number; h: number }
type ResizeDir = "w" | "e" | "s" | "se" | "sw";

const dockMaxH = () => Math.max(DOCK_MIN_H, window.innerHeight - 40);

function clampGeom(g: DockGeom): DockGeom {
  const w = Math.max(DOCK_MIN_W, Math.min(DOCK_MAX_W, Math.min(g.w, Math.max(DOCK_MIN_W, window.innerWidth - 16))));
  const h = Math.max(DOCK_MIN_H, Math.min(dockMaxH(), g.h));
  const x = Math.max(8, Math.min(Math.max(8, window.innerWidth - w - 8), g.x));
  const y = Math.max(8, Math.min(Math.max(8, window.innerHeight - h - 8), g.y));
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

function defaultGeom(): DockGeom {
  return clampGeom({
    x: window.innerWidth - 374,
    y: 148,
    w: 360,
    h: Math.min(540, window.innerHeight - 170),
  });
}

function loadGeom(): DockGeom {
  try {
    const raw = localStorage.getItem(DOCK_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<DockGeom>;
      if (typeof p.x === "number" && Number.isFinite(p.x) && typeof p.y === "number" && Number.isFinite(p.y) && typeof p.w === "number" && Number.isFinite(p.w) && typeof p.h === "number" && Number.isFinite(p.h)) {
        return clampGeom({ x: p.x, y: p.y, w: p.w, h: p.h });
      }
    }
  } catch { /* ignore storage errors */ }
  return defaultGeom();
}

export function ReviewDock() {
  const tab = useDock((s) => s.tab);
  const project = useApp((s) => s.project);
  const open = (project?.comments ?? []).filter((c) => !c.resolved && !c.replyTo).length;
  const [geom, setGeom] = useState<DockGeom>(loadGeom);
  const [mode, setMode] = useState<"drag" | "resize" | null>(null);
  const [popoutWin, setPopoutWin] = useState<Window | null>(null);
  const popoutRef = useRef<Window | null>(null);
  popoutRef.current = popoutWin;
  const gesture = useRef<{ kind: "drag"; startX: number; startY: number; orig: DockGeom } | { kind: "resize"; dir: ResizeDir; startX: number; startY: number; orig: DockGeom } | null>(null);

  useEffect(() => () => closePopoutWindow(popoutRef.current), []);
  useEffect(() => {
    if (!tab && popoutRef.current) {
      closePopoutWindow(popoutRef.current);
      setPopoutWin(null);
    }
  }, [tab]);

  const handlePopoutClose = useCallback(() => {
    setPopoutWin(null);
    useDock.setState({ tab: null });
  }, []);

  const handlePopoutDock = useCallback(() => {
    setPopoutWin(null);
  }, []);

  const popOut = () => {
    if (!tab) return;
    const w = openPopoutWindow({
      name: "lw-review-dock",
      title: TITLES[tab],
      width: Math.max(380, geom.w),
      height: Math.max(460, geom.h),
    });
    if (!w) {
      actions.toast("Allow pop-ups to open this panel in a separate window.");
      return;
    }
    setPopoutWin(w);
  };

  useEffect(() => {
    try { localStorage.setItem(DOCK_KEY, JSON.stringify(geom)); } catch { /* ignore */ }
  }, [geom]);

  useEffect(() => {
    const onResize = () => setGeom((g) => clampGeom(g));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (!tab || !project) return null;

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, input, .seg")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { kind: "drag", startX: e.clientX, startY: e.clientY, orig: geom };
    setMode("drag");
  };

  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.kind !== "drag") return;
    setGeom(clampGeom({ ...g.orig, x: g.orig.x + (e.clientX - g.startX), y: g.orig.y + (e.clientY - g.startY) }));
  };

  const endGesture = () => {
    gesture.current = null;
    setMode(null);
  };

  const resetGeom = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, input, .seg")) return;
    setGeom(defaultGeom());
  };

  const startResize = (dir: ResizeDir) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture.current = { kind: "resize", dir, startX: e.clientX, startY: e.clientY, orig: geom };
    setMode("resize");
  };

  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.kind !== "resize") return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    let { x, y, w, h } = g.orig;
    if (g.dir === "w" || g.dir === "sw") {
      const maxW = Math.min(DOCK_MAX_W, g.orig.x + g.orig.w - 8);
      w = Math.max(DOCK_MIN_W, Math.min(maxW, g.orig.w - dx));
      x = g.orig.x + (g.orig.w - w);
    } else if (g.dir === "e" || g.dir === "se") {
      const maxW = Math.min(DOCK_MAX_W, window.innerWidth - 8 - g.orig.x);
      w = Math.max(DOCK_MIN_W, Math.min(maxW, g.orig.w + dx));
    }
    if (g.dir === "s" || g.dir === "se" || g.dir === "sw") {
      const maxH = Math.min(dockMaxH(), window.innerHeight - 8 - g.orig.y);
      h = Math.max(DOCK_MIN_H, Math.min(maxH, g.orig.h + dy));
    }
    setGeom({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  };

  const tabsRow = (
    <div className="seg" role="tablist">
      {(Object.keys(TITLES) as DockTab[]).map((t) => (
        <button key={t} role="tab" aria-selected={t === tab} className={t === tab ? "on" : ""} data-review-tab={t} onClick={() => useDock.setState({ tab: t })}>
          {TITLES[t]}{t === "comments" && open ? ` (${open})` : ""}
        </button>
      ))}
    </div>
  );

  if (popoutWin) {
    return (
      <PopoutPortal win={popoutWin} title={TITLES[tab]} onDock={handlePopoutDock} onClose={handlePopoutClose}>
        <div className="rv-popout-tabs">{tabsRow}</div>
        <div className="rv-body">{panes[tab]?.() ?? null}</div>
      </PopoutPortal>
    );
  }

  return (
    <aside
      className={`rv-dock card${mode === "drag" ? " dragging" : mode === "resize" ? " resizing" : ""}`}
      aria-label={TITLES[tab]}
      data-review="dock"
      style={{ left: geom.x, top: geom.y, width: geom.w, height: geom.h }}
    >
      <div className="rv-head" onPointerDown={startDrag} onPointerMove={onDragMove} onPointerUp={endGesture} onPointerCancel={endGesture} onDoubleClick={resetGeom} title="Drag to move, double-click to reset">
        <span className="rv-grip" aria-hidden="true">
          <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor">
            <circle cx="2" cy="2.5" r="1.1" /><circle cx="6" cy="2.5" r="1.1" />
            <circle cx="2" cy="7" r="1.1" /><circle cx="6" cy="7" r="1.1" />
            <circle cx="2" cy="11.5" r="1.1" /><circle cx="6" cy="11.5" r="1.1" />
          </svg>
        </span>
        {tabsRow}
        <button className="icon small" title="Open in separate window" aria-label="Open in separate window" onClick={popOut}>
          <Icon name="popout" size={13} />
        </button>
        <button className="x" aria-label="Close" onClick={() => useDock.setState({ tab: null })}>×</button>
      </div>
      <div className="rv-body">{panes[tab]?.() ?? null}</div>
      {(["w", "e", "s", "se", "sw"] as const).map((dir) => (
        <div key={dir} className={`rv-resize rv-resize-${dir}`} onPointerDown={startResize(dir)} onPointerMove={onResizeMove} onPointerUp={endGesture} onPointerCancel={endGesture} />
      ))}
    </aside>
  );
}

// Leaving the Compare view ends proposal review there.
useApp.subscribe((s, prev) => {
  if (prev.modal === "compare" && s.modal !== "compare" && useProposalView.getState().on) useProposalView.setState({ on: false, id: null });
});
