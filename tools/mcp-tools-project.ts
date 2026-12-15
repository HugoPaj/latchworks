// MCP tools for working on the project as a whole: experiments (fork, compare, promote), the
// difference between versions, and review comments.

import { findCell, summariseDiff } from "../core/agent-ops.ts";
import { addComment, anchorText, replyTo, setResolved, threads } from "../app/src/model/comments.ts";
import { diffCells } from "../core/model/diff.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Comment, CommentAnchor, Project } from "../core/model/types.ts";
import { type ToolDef, defTool, ToolError, pdkOf, sig, num, target, cellArg, simulateCell, measureByName } from "./mcp-core.ts";

/** Spec metrics at the nominal condition (for experiment comparison). */
async function nominalMetrics(project: Project, cellName: string | undefined): Promise<Record<string, number | null>> {
  const cell = cellArg(project, cellName);
  if (!cell.specs?.measurements.length) return {};
  const env: Env = { pdk: pdkOf(project.pdk.id), project };
  const r = await simulateCell(cell, env);
  return measureByName(cell, env, r.plots).values;
}

export const projectTools: ToolDef[] = [
  defTool("experiment", async (server, a) => {
    const em = server.experiments;
    switch (a.action) {
      case "fork": {
        if (!a.name) throw new ToolError("fork needs a name.");
        const src = a.from ? em.get(a.from).project : server.store.read();
        const e = em.fork(a.name, src, a.note, a.from ?? "live");
        return { json: { forked: e.name, parent: e.parent, cells: e.project.cells.map((c) => c.name), hint: `Pass experiment: "${e.name}" to patch_schematic, run_sim, optimize_circuit... then compare and promote.` } };
      }
      case "list":
        return { json: { experiments: em.list() } };
      case "compare": {
        if (!a.name) throw new ToolError("compare needs a name.");
        const live = server.store.read();
        // No cell named: the one the experiment changed (the first that differs), else the first.
        const branchProject = em.get(a.name).project;
        const changed = a.cell === undefined ? branchProject.cells.find((c) => JSON.stringify(c) !== JSON.stringify(findCell(live, c.name)))?.name : undefined;
        const cell = findCell(branchProject, a.cell ?? changed) ?? findCell(live, a.cell ?? changed);
        const hasSpecs = !!cell?.specs?.measurements.length;
        let ma: Record<string, number | null> | undefined;
        let mb: Record<string, number | null> | undefined;
        if (a.simulate ?? hasSpecs) {
          ma = await nominalMetrics(live, cell?.name);
          mb = await nominalMetrics(em.get(a.name).project, cell?.name);
          em.setMetrics(a.name, mb);
        }
        const c = em.compare(live, a.name, cell?.name, ma, mb);
        // Design variables (project and cell) that differ: a tuned variable moves no part, so the part diff alone misses it.
        const branch = em.get(a.name).project;
        const varsOf = (p: Project) => ({ ...(p.params ?? {}), ...(findCell(p, cell?.name)?.params ?? {}) });
        const va = varsOf(live), vb = varsOf(branch);
        const variables = [...new Set([...Object.keys(va), ...Object.keys(vb)])].filter((k) => va[k] !== vb[k]).map((k) => ({ name: k, a: va[k] ?? null, b: vb[k] ?? null }));
        return { json: { ...c, ...(variables.length ? { variables } : {}), metrics: c.metrics.map((m) => ({ ...m, a: sig(m.a), b: sig(m.b), delta: sig(m.delta), pct: sig(m.pct, 3) })) } };
      }
      case "promote": {
        if (!a.name) throw new ToolError("promote needs a name.");
        const p = em.promote(a.name);
        server.store.write(p);
        for (const k of [...server.runtime.keys()]) if (k.startsWith("live:")) server.runtime.delete(k);
        return { json: { promoted: a.name, cells: p.cells.map((c) => c.name), pdk: p.pdk.id, store: server.store.kind } };
      }
      case "drop":
        if (!a.name) throw new ToolError("drop needs a name.");
        return { json: { dropped: em.drop(a.name) } };
      default:
        throw new ToolError("action must be fork, list, compare, promote or drop.");
    }
  }),
  defTool("diff_versions", (server, a) => {
    const pa = a.experimentA ? server.experiments.get(a.experimentA).project : server.store.read();
    const pb = a.experimentB ? server.experiments.get(a.experimentB).project : server.store.read();
    const ca = cellArg(pa, a.cellA);
    const cb = cellArg(pb, a.cellB ?? ca.name);
    const d = diffCells(ca, cb, { pdk: pdkOf(pa.pdk.id), project: pa }, { pdk: pdkOf(pb.pdk.id), project: pb });
    const s = summariseDiff(d, ca, cb);
    return { json: { a: `${a.experimentA ?? "live"}:${ca.name}`, b: `${a.experimentB ?? "live"}:${cb.name}`, ...s, rewired: d.pins.slice(0, 20).map((p) => `${p.label}: ${p.from ?? "—"} → ${p.to ?? "—"}`) } };
  }),
  defTool("review_comments", (server, a) => {
    const t = target(server, a);
    const author = server.opts.name || "AI agent";
    const p = t.project;
    const view = (c: Comment) => ({ id: c.id, on: anchorText(p, c.anchor), author: c.author, at: c.at, text: c.text, ...(c.resolved ? { resolved: true } : {}), ...(c.replyTo ? { replyTo: c.replyTo } : {}) });
    switch (a.action) {
      case "list": {
        const cell = a.cell ? cellArg(p, a.cell) : null;
        const roots = threads(p.comments ?? []).filter((th) => (!cell || th.comment.anchor.cell === cell.id) && (a.all || !th.comment.resolved));
        return { json: { threads: roots.map((th) => ({ ...view(th.comment), replies: th.replies.map(view) })), count: roots.length } };
      }
      case "add": {
        const cell = cellArg(p, a.cell);
        let anchor: CommentAnchor;
        if (a.part) {
          const part = cell.parts.find((x) => x.name.toLowerCase() === String(a.part).toLowerCase());
          if (!part) throw new ToolError(`No part "${a.part}" in ${cell.name}. Parts: ${cell.parts.map((x) => x.name).filter(Boolean).join(", ")}.`);
          anchor = { kind: "part", cell: cell.id, part: part.id };
        } else if (a.net) anchor = { kind: "net", cell: cell.id, net: String(a.net).toLowerCase() };
        else if (a.x !== undefined && a.y !== undefined) anchor = { kind: "layout", cell: cell.id, x: num(a.x, "x"), y: num(a.y, "y") };
        else throw new ToolError("Say what the comment is on: part, net, or layout x and y (nm).");
        const out = addComment(p, anchor, author, String(a.text ?? ""));
        t.save(out.project);
        return { json: { added: view(out.comment) } };
      }
      case "reply": {
        const out = replyTo(p, String(a.id ?? ""), author, String(a.text ?? ""));
        t.save(out.project);
        return { json: { added: view(out.comment) } };
      }
      case "resolve":
      case "reopen": {
        if (!a.id) throw new ToolError(`action=${a.action} needs the comment's id. List them with action=list.`);
        if (!(p.comments ?? []).some((c) => c.id === a.id)) throw new ToolError(`No comment "${a.id}". List them with action=list.`);
        t.save(setResolved(p, String(a.id), a.action === "resolve"));
        return { text: `Comment ${a.id} ${a.action === "resolve" ? "resolved" : "reopened"}.` };
      }
      default:
        throw new ToolError("action must be list, add, reply, resolve or reopen.");
    }
  }),
];
