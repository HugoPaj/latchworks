// MCP tools for working on the project as a whole: experiments (fork, compare, promote), the
// difference between versions, review comments and the versions the project is pinned to.

import { findCell, summariseDiff } from "../core/agent-ops.ts";
import { addComment, anchorText, replyTo, setResolved, threads } from "../app/src/model/comments.ts";
import { diffCells } from "../core/model/diff.ts";
import type { Env } from "../core/model/symbols.ts";
import type { Comment, CommentAnchor, Project } from "../core/model/types.ts";
import { type ToolDef, defTool, ToolError, pdkOf, sig, num, target, cellArg, simulateCell, measureByName, resolveInputFile, projectFolderOf } from "./mcp-core.ts";

/** A plug-in action's results as a reply: refused (an error the agent reads) when any failed. */
function pluginReply(rs: PluginResult[]) {
  const bad = rs.find((r) => !r.ok);
  if (bad) throw new ToolError(`${bad.message}${bad.fix ? ` ${bad.fix}` : ""}`);
  return { json: rs.length === 1 ? rs[0] : { ok: true, results: rs } };
}
import { importXschemInto, readXschemFiles } from "./xschem-import.ts";
import { frozenPins, pinProblems } from "../core/version-pins.ts";
import { runningVersions } from "../core/versions-node.ts";
import { addMarketplace, installPlugin, pluginsReport, removeMarketplace, removePlugin, updatePlugins } from "../core/plugins-node.ts";
import { checkPlugin } from "../core/plugin-check-node.ts";
import type { PluginResult } from "../core/plugins.ts";
import { pcellsReport } from "../core/pcell-node.ts";

/** Spec metrics at the nominal condition (for experiment comparison). */
async function nominalMetrics(project: Project, cellName: string | undefined): Promise<Record<string, number | null>> {
  const cell = cellArg(project, cellName);
  if (!cell.specs?.measurements.length) return {};
  const env: Env = { pdk: pdkOf(project.pdk.id), project };
  const r = await simulateCell(cell, env);
  return measureByName(cell, env, r.plots).values;
}

export const projectTools: ToolDef[] = [
  defTool("import_xschem", (server, a) => {
    // xschem schematics into the project, as cli import-xschem does: from files in the project
    // folder (the symbols and included netlists found beside them or in lib folders inside it),
    // or given as text (an agent on another computer).
    const t = target(server, a);
    const sources = a.sources && typeof a.sources === "object" ? (a.sources as Record<string, unknown>) : {};
    const paths = Array.isArray(a.paths) ? (a.paths as unknown[]) : [];
    if (!paths.length && !Object.keys(sources).length) throw new ToolError("Give the .sch files to import: paths (files or folders in the project folder), or sources ({\"amp.sch\": \"<its text>\"}, with the .sym files it uses).");
    for (const [name, text] of Object.entries(sources)) {
      if (typeof text !== "string") throw new ToolError(`sources["${name}"] must be the file's text.`);
      if (!/^[\w.+-]+(\/[\w.+-]+)*\.(sch|sym|spice|spi|cir|sp|cdl)$/i.test(name) || name.split("/").includes("..")) throw new ToolError(`sources["${name}"]: name each file as a relative path ending in .sch, .sym or a netlist's extension, like "amp.sch" or "lib/nfet.sym".`);
    }
    const inside = (p: string) => {
      try {
        resolveInputFile(server, p);
        return true;
      } catch {
        return false;
      }
    };
    let files: Record<string, string> = {};
    try {
      const give = "give the files' text as sources";
      if (paths.length) files = readXschemFiles(paths.map((p) => resolveInputFile(server, p, give, "Each of paths")), (Array.isArray(a.lib) ? (a.lib as unknown[]) : []).map((d) => resolveInputFile(server, d, give, "Each of lib")), inside);
      files = { ...files, ...(sources as Record<string, string>) };
      const res = importXschemInto(t.project, t.pdk, files);
      t.save(res.project);
      return { json: { cells: res.cells.map((c) => ({ name: c.name, parts: c.parts.filter((p) => p.kind !== "label" && p.kind !== "gnd").length })), ...(res.libraries.length ? { libraries: res.libraries } : {}), ...(res.warnings.length ? { warnings: res.warnings } : {}), note: "The cells are in the project: describe_circuit or render_view_svg to look at them, set_analyses and set_specs to test them." } };
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError((e as Error).message);
    }
  }),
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
  defTool("pin_versions", async (server, a) => {
    // cli pins: show the pins and what differs here, freeze them to what is installed, or clear them.
    const t = target(server, a);
    const action = a.action ?? "show";
    let p = t.project;
    if (action === "freeze") {
      const running = await runningVersions(p, t.pdk, { everything: true });
      p = { ...p, pdk: { id: p.pdk.id, version: t.pdk.version }, pins: frozenPins(running, new Date().toISOString()) };
      t.save(p);
    } else if (action === "clear") {
      const { pins: _gone, ...rest } = p;
      p = rest;
      t.save(p);
    } else if (action !== "show") throw new ToolError("action must be show, freeze or clear.");
    const problems = action === "show" && p.pins ? pinProblems(p, await runningVersions(p, t.pdk)) : [];
    return { json: { pdk: p.pdk, pins: p.pins ?? null, problems, ...(action === "show" && !p.pins ? { note: "Nothing is pinned. Freeze (action freeze) before a tapeout so the work can be reproduced." } : {}) } };
  }),
  defTool("pcells", async (server, a) => {
    // cli pcells: the runtime, the package's PCell devices and the project folder's cells.
    const t = target(server, a);
    const dir = projectFolderOf(server);
    const r = pcellsReport(t.pdk, dir);
    return { json: { pdk: t.pdk.id, ...r, ...(dir ? {} : { note: "No project folder: start the server with --project <dir> to list the cells in pcells/." }) } };
  }),
  defTool("plugins", async (server, a) => {
    // cli plugins and cli plugin check: plug-ins are this computer's, not the project's.
    const action = a.action ?? "list";
    const need = (k: "id" | "marketplace" | "source" | "dir") => {
      if (typeof a[k] !== "string" || !a[k].trim()) throw new ToolError(`action ${action} needs ${k}.`);
      return a[k].trim() as string;
    };
    switch (action) {
      case "list": {
        const r = await pluginsReport({ refresh: !a.offline });
        const market = typeof a.marketplace === "string" ? a.marketplace : null;
        if (market && !r.marketplaces.some((m) => m.name === market)) throw new ToolError(`There is no marketplace ${market}. Marketplaces: ${r.marketplaces.map((m) => m.name).join(", ") || "none"}.`);
        return { json: { ...r, marketplaces: r.marketplaces.filter((m) => !market || m.name === market) } };
      }
      case "install":
        return pluginReply([await installPlugin(need("id"), typeof a.marketplace === "string" ? { marketplace: a.marketplace } : {})]);
      case "update":
        return pluginReply(await updatePlugins(typeof a.id === "string" && a.id ? a.id : undefined, typeof a.marketplace === "string" ? { marketplace: a.marketplace } : {}));
      case "remove":
        return pluginReply([removePlugin(need("id"))]);
      case "add_marketplace": {
        const src = need("source");
        // A git address as given; a folder only inside the project, as every file an agent names.
        const where = /^(https:\/\/|ssh:\/\/|git@)/.test(src) ? src : resolveInputFile(server, src, "give a git address", "source");
        return pluginReply([await addMarketplace(where)]);
      }
      case "remove_marketplace":
        return pluginReply([removeMarketplace(need("marketplace"))]);
      case "check": {
        const dir = resolveInputFile(server, need("dir"), "copy the plug-in into the project", "dir");
        const r = checkPlugin(dir);
        return { json: r };
      }
      default:
        throw new ToolError("action must be list, install, update, remove, add_marketplace, remove_marketplace or check.");
    }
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
