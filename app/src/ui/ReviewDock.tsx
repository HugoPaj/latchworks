// The review dock at the right of the window: comments pinned to devices, nets and layout
// places; proposals from AI agents waiting for review; and the queue of simulation jobs.
// Open from Edit → Review and Simulate → Jobs; it stays open across workspaces.

import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { addComment, anchorText, deleteComment, editComment, orphaned, replyTo, setResolved, threads } from "../model/comments.ts";
import type { Comment, CommentAnchor } from "../../../core/model/types.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { review, useCollab } from "../collab/session.ts";
import { actions, derived, pdkOf, useApp } from "../store.ts";
import { proposalLayoutDiffs } from "../model/layout-review.ts";
import { useCompareKind } from "./LayoutCompare.tsx";
import { Icon } from "./Icon.tsx";
import { useProposalView } from "./proposal-view.ts";
import { jobSeconds, ordered, queueSummary, type Job } from "../model/jobs.ts";
import { cancelAll, cancelJob, clearDone, useJobs } from "../jobs-store.ts";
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
            <span className="muted small">Ctrl+Enter posts it. Everyone in the project sees it.</span>
            <button className="ghost small" onClick={() => draft.setState({ anchor: null })}>Cancel</button>
            <button className="primary small" data-comment="post" disabled={!text.trim()} onClick={post}>Comment</button>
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
        <label className="small"><input type="checkbox" checked={showResolved} onChange={(e) => useDock.setState({ showResolved: e.target.checked })} /> Resolved</label>
      </div>
      {shown.length ? shown.map((t) => <Thread key={t.comment.id} comment={t.comment} replies={t.replies} lost={orphanedIds.has(t.comment.id)} />) : <p className="muted small">{open ? "No open comments here. Choose All to see the others." : "No comments yet. Select a part, a wire or a layout shape and add one; they are saved with the project and shared in a live session."}</p>}
    </div>
  );
}

/** Opens the Compare view on the waiting proposal: the design now against the design with it. */
export function reviewProposal() {
  if (!useCollab.getState().proposal) return actions.toast("No AI proposal is waiting.");
  useProposalView.setState({ on: true });
  useApp.setState({ modal: "compare" });
}

/** Opens Compare on a cell's layout diff in the waiting proposal. */
export function inspectLayoutDiff(cellId: string) {
  if (useApp.getState().cellId !== cellId) actions.openCell(cellId);
  useCompareKind.setState({ kind: "layout" });
  reviewProposal();
}

/** The layout diff of each cell the waiting proposal changes the layout of, with a button to inspect it. */
function ProposalLayoutDiffs() {
  const proposal = useCollab((s) => s.proposal);
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const diffs = useMemo(() => {
    const pair = proposal ? review.projects() : null;
    if (!pair) return [];
    try {
      return proposalLayoutDiffs(pair.base, pair.proposed, pdkOf(pair.proposed, pdks));
    } catch {
      return [];
    }
  }, [proposal, project, pdks]);
  return (
    <>
      {diffs.map((d) => (
        <div key={d.cellId} className="rv-layout-diff" data-review="layout-diff">
          <span>Layout of <b>{d.cellName}</b>: {d.diff.summary}</span>
          <div className="rv-row">
            <button className="ghost small" data-review="inspect-layout" onClick={() => inspectLayoutDiff(d.cellId)}>Inspect layout diff</button>
          </div>
        </div>
      ))}
    </>
  );
}

function ProposalsPane() {
  const on = useCollab((s) => s.review);
  const proposal = useCollab((s) => s.proposal);
  const agents = useCollab((s) => s.agents);
  const changes = useCollab((s) => s.agentChanges);
  return (
    <div className="rv-pane" data-review="proposals">
      <label className="rv-row">
        <input type="checkbox" data-review="mode" checked={on} onChange={(e) => review.set(e.target.checked)} />
        <span><b>Review AI edits before they apply</b><br /><span className="muted small">Off: agents' edits change the design at once and Ctrl+Z undoes them. On: they wait here until you accept or reject them.</span></span>
      </label>
      {proposal ? (
        <div className="rv-thread" data-review="proposal">
          <div className="rv-meta"><b>{proposal.agents.join(", ")}</b> <span className="muted">proposes</span></div>
          <p>{proposal.summary}</p>
          <ProposalLayoutDiffs />
          <div className="rv-row">
            <button className="ghost small" data-review="compare" onClick={reviewProposal}>Review in Compare</button>
            <span className="spacer" />
            <button className="ghost small danger" data-review="reject" onClick={() => review.reject()}>Reject</button>
            <button className="primary small" data-review="accept" onClick={() => review.accept()}>Accept</button>
          </div>
        </div>
      ) : (
        <p className="muted small">{on ? "Nothing waiting. When an agent changes the design, its changes appear here." : "Review is off."}</p>
      )}
      <p className="muted small">{agents.length ? `Connected: ${agents.map((a) => a.name).join(", ")}.` : "No agent is connected to this window. Export → Together → AI Agent connects one."} Agents on this computer and changes to the project folder are reviewed; a peer joining through a relay edits like a person.</p>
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
  const proposal = useCollab((s) => s.proposal);
  const tab = useDock((s) => s.tab);
  if (!proposal || tab === "proposals") return null;
  return (
    <div className="rv-banner" role="status" data-review="banner">
      <span><b>{proposal.agents.join(", ")}</b> proposes: {proposal.summary}</span>
      <button className="ghost small" onClick={reviewProposal}>Review</button>
      <button className="ghost small" onClick={() => review.reject()}>Reject</button>
      <button className="primary small" onClick={() => review.accept()}>Accept</button>
    </div>
  );
}

const STATUS_TEXT: Record<Job["status"], string> = { queued: "waiting", running: "running", done: "done", failed: "failed", cancelled: "cancelled" };

function JobRow({ job, now }: { job: Job; now: number }) {
  const [open, setOpen] = useState(false);
  const secs = jobSeconds(job, now);
  const active = job.status === "queued" || job.status === "running";
  return (
    <div className={`rv-job ${job.status}`} data-job={job.id} data-job-status={job.status}>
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
      {list.length ? list.slice(0, 300).map((j) => <JobRow key={j.id} job={j} now={now} />) : <p className="muted small">No simulations yet. Simulate (F5) or Run Specs: every run shows here with its progress, a Cancel and its log. Spec runs go 4 at a time.</p>}
    </div>
  );
}

const TITLES: Record<DockTab, string> = { comments: "Comments", proposals: "Agent proposals", jobs: "Jobs" };

/** Extra tabs filled in by other modules (agent proposals, the job queue). */
const panes: Partial<Record<DockTab, () => React.ReactNode>> = { comments: () => <CommentsPane />, proposals: () => <ProposalsPane />, jobs: () => <JobsPane /> };

export function ReviewDock() {
  const tab = useDock((s) => s.tab);
  const project = useApp((s) => s.project);
  const open = (project?.comments ?? []).filter((c) => !c.resolved && !c.replyTo).length;
  if (!tab || !project) return null;
  return (
    <aside className="rv-dock card" aria-label={TITLES[tab]} data-review="dock">
      <div className="rv-head">
        <div className="seg" role="tablist">
          {(Object.keys(TITLES) as DockTab[]).map((t) => (
            <button key={t} role="tab" aria-selected={t === tab} className={t === tab ? "on" : ""} data-review-tab={t} onClick={() => useDock.setState({ tab: t })}>
              {TITLES[t]}{t === "comments" && open ? ` (${open})` : ""}
            </button>
          ))}
        </div>
        <button className="x" aria-label="Close" onClick={() => useDock.setState({ tab: null })}>×</button>
      </div>
      <div className="rv-body">{panes[tab]?.() ?? null}</div>
    </aside>
  );
}

// Leaving the Compare view ends proposal review there.
useApp.subscribe((s, prev) => {
  if (prev.modal === "compare" && s.modal !== "compare" && useProposalView.getState().on) useProposalView.setState({ on: false });
});
