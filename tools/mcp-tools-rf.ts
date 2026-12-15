// MCP tools for RF layout and EM extraction: `rf_layout` draws a spiral inductor, transformer,
// CPW or microstrip line or MOM capacitor (core/rf-cell.ts over core/layout-rf.ts) as a cell's
// layout or beside it, or puts a GSG probe frame around the layout (core/pad-ring-rf.ts);
// `em_extract` extracts a cell's layout (the RLCK model of core/pex-rf.ts, FastHenry or openEMS
// through core/em-job.ts) and can put the result into a schematic: the physical R, L, C, K model
// (FastHenry-fitted when FastHenry ran; its resistors make thermal noise) as an imported
// subcircuit block, or the S-parameter fit as an `sparam` block.

import { coreForWrapper, wrapperName } from "../core/layout-core.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { patchProject, type PatchOp } from "../core/agent-ops.ts";
import { buildEmJob, emTouchstoneToCellModel, parseFastHenryImpedance, EM_SOLVERS, type EmSolver } from "../core/em-extract.ts";
import { calibrateRfToFastHenry, EM_TOOL_INFO, emReportJson, readEmRun } from "../core/em-job.ts";
import { placementBeside, placeSubcell } from "../core/layout-hierarchy.ts";
import { runDrc, type LayoutCell } from "../core/layout.ts";
import { generateRfProbeFrame, type RfProbeFrameOptions } from "../core/pad-ring-rf.ts";
import { extractRfParasitics, rfImpedanceSweep, type RfParasitics } from "../core/pex-rf.ts";
import { emToolLaunch, runEmJob } from "../core/physical-tools.ts";
import { buildRfCell, emModelIntoCell, rfModelIntoProject, rfRequestFromArgs, type RfCellRequest } from "../core/rf-cell.ts";
import type { Project } from "../core/model/types.ts";
import { safeExportPath } from "./cli.ts";
import { cellArg, defTool, optNum, replaceCell, resolveOutDir, runtimeOf, sig, target, ToolError, type McpServer, type ToolDef } from "./mcp-core.ts";

/** The device options from the tool's flat arguments. */
export function rfRequestOf(a: Record<string, any>): RfCellRequest {
  try {
    return rfRequestFromArgs(a, (v, k) => optNum(v, k));
  } catch (e) {
    throw e instanceof ToolError ? e : new ToolError((e as Error).message);
  }
}

/** The cell's working layout: this server's session layout, else the saved one. */
function workingLayout(server: McpServer, key: string, saved: LayoutCell | undefined): LayoutCell | undefined {
  return runtimeOf(server, key).layout ?? saved;
}

const sizeUm = (l: LayoutCell) => [sig((l.bbox.x2 - l.bbox.x1) / 1000), sig((l.bbox.y2 - l.bbox.y1) / 1000)];

export const rfTools: ToolDef[] = [
  defTool("rf_layout", (server, a) => {
    const t = target(server, a);
    const action = a.action ?? "device";
    // A cell named that does not exist yet is made (an RF device is often a cell of its own).
    let project: Project = t.project;
    if (a.cell && !project.cells.some((c) => c.name === a.cell || c.id === a.cell)) {
      const r = patchProject(project, a.cell, [], t.pdk, { allowErrors: true, createIfMissing: true });
      project = r.project;
    }
    const cell = cellArg(project, a.cell);
    const key = t.key(cell.name);
    const here = workingLayout(server, key, cell.layout);
    let layout: LayoutCell;
    let out: Record<string, unknown>;
    if (action === "device") {
      let built;
      try {
        built = buildRfCell(t.pdk, rfRequestOf(a));
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
      const place = a.place ?? "auto";
      if (!["auto", "replace", "beside"].includes(place)) throw new ToolError(`place takes auto, replace or beside (got "${place}").`);
      const empty = !here || (!here.shapes.length && !here.refs?.length && !here.devices.length);
      if (place === "replace" || (place === "auto" && empty)) {
        layout = { ...built.layout, name: cell.name };
        out = { placed: "as the cell's layout" };
      } else {
        const l = here!;
        const taken = new Set([...(l.refs ?? []).map((r) => r.cell), ...Object.keys(l.library ?? {})]);
        let name = built.layout.name;
        for (let i = 2; taken.has(name) && JSON.stringify(l.library?.[name]) !== JSON.stringify(built.layout); i++) name = `${built.layout.name}_${i}`;
        const r = placeSubcell(l, { ...built.layout, name }, placementBeside(l, built.layout, 20 * l.lambda));
        layout = r.layout;
        out = { placed: `as ${r.id} beside the cell's layout`, placement: r.id, note: "Its pins join the nets of the same name; rename them in the placement (patch_layout set_placement nets) and route to them." };
      }
      out = { title: built.title, readout: built.readout, ...out, notes: built.notes };
    } else if (action === "probe_frame") {
      if (!here || (!here.shapes.length && !here.refs?.length)) throw new ToolError(`${cell.name} has no layout to frame. Draw one first (rf_layout action=device, or generate_and_verify_layout).`);
      const o: RfProbeFrameOptions = {
        ...(a.pattern ? { pattern: a.pattern } : {}),
        ...(a.sides ? { sides: a.sides } : {}),
        ...(a.pitchUm !== undefined ? { pitchUm: optNum(a.pitchUm, "pitchUm") } : {}),
        ...(a.padSizeUm !== undefined ? { padSizeUm: optNum(a.padSizeUm, "padSizeUm") } : {}),
        ...(a.signalsW || a.signalsE ? { signals: { ...(a.signalsW ? { W: a.signalsW } : {}), ...(a.signalsE ? { E: a.signalsE } : {}) } } : {}),
        ...(a.dcN || a.dcS ? { dc: { ...(a.dcN ? { N: a.dcN } : {}), ...(a.dcS ? { S: a.dcS } : {}) } } : {}),
        ...(a.ground ? { ground: a.ground } : {}),
        ...(a.traceUm !== undefined ? { traceUm: optNum(a.traceUm, "traceUm") } : {}),
        ...(a.ringUm !== undefined ? { ringUm: optNum(a.ringUm, "ringUm") } : {}),
        ...(a.gapUm !== undefined ? { gapUm: optNum(a.gapUm, "gapUm") } : {}),
      };
      let r;
      try {
        const inner = coreForWrapper(here, "RF probe frame");
        if (!inner) throw new ToolError(`${cell.name} is placed in a ${wrapperName(here)}. Take the core out first (${here.chip ? "pad_ring" : "harness"} op=remove), then frame it.`);
        r = generateRfProbeFrame(inner, t.pdk, o);
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
      layout = { ...r.layout, name: cell.name };
      out = { placed: "the probe frame around the cell's layout", notes: r.notes };
    } else throw new ToolError(`action takes device or probe_frame (got "${action}").`);
    runtimeOf(server, key).layout = layout;
    const drc = runDrc(layout);
    if (a.save) t.save(replaceCell(project, { ...cell, layout }));
    else if (project !== t.project) t.save(project);
    return {
      json: {
        cell: cell.name,
        ...out,
        ports: layout.ports,
        sizeUm: sizeUm(layout),
        drc: { violations: drc.length, rules: [...new Set(drc.map((d) => d.rule))].slice(0, 8) },
        saved: !!a.save,
        next: a.save
          ? "Stored as the cell's layout. em_extract it (FastHenry for L, R and Q against frequency), then insert its model into a schematic."
          : "This server's session layout (render_view_svg, em_extract and export_design use it); pass save=true to store it in the project.",
      },
    };
  }),

  defTool("em_extract", async (server, a, signal) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const layout = workingLayout(server, t.key(cell.name), cell.layout);
    if (!layout || (!layout.shapes.length && !layout.refs?.length)) throw new ToolError(`${cell.name} has no layout. Draw one (rf_layout, generate_and_verify_layout or patch_layout), then extract again.`);
    const solver = (a.solver ?? "fasthenry") as EmSolver | "rlc";
    if (solver !== "rlc" && !EM_SOLVERS.some((s) => s.id === solver)) throw new ToolError(`solver takes rlc, ${EM_SOLVERS.map((s) => s.id).join(", ")} (got "${solver}").`);
    const fStartGhz = optNum(a.fStartGhz, "fStartGhz") ?? 0.1, fStopGhz = optNum(a.fStopGhz, "fStopGhz") ?? 20;
    if (!(fStartGhz > 0 && fStopGhz > fStartGhz)) throw new ToolError(`The sweep needs 0 < fStartGhz < fStopGhz (got ${fStartGhz} to ${fStopGhz} GHz).`);
    const points = optNum(a.points, "points");
    if (points !== undefined && !(Number.isInteger(points) && points >= 2)) throw new ToolError(`points takes a whole number of 2 or more (got ${points}).`);
    const into = a.insertInto ? cellArg(t.project, a.insertInto) : null;
    const want = a.model ?? (solver === "openems" || solver === "palace" ? "sparam" : "physical");
    if (!["physical", "sparam"].includes(want)) throw new ToolError(`model takes physical or sparam (got "${want}").`);
    const dir = a.outDir !== undefined ? resolveOutDir(server, a.outDir) : null;
    const base = cell.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "cell";
    const files: string[] = [];
    const put = (name: string, text: string) => {
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      const f = safeExportPath(dir, name);
      writeFileSync(f, text);
      files.push(f);
    };
    let physical: (RfParasitics & { calibration?: unknown }) | null = null;
    let sparam: ReturnType<typeof emTouchstoneToCellModel> | null = null;
    let report: Record<string, unknown>;
    // Why FastHenry's run gave no physical model (its fit failed), for the insert's error.
    let fitError: string | null = null;
    if (solver === "rlc") {
      const fGhz = optNum(a.fGhz, "fGhz") ?? Number(Math.sqrt(fStartGhz * fStopGhz).toPrecision(3));
      physical = extractRfParasitics(layout, t.pdk, { fGhz });
      if (!physical.branches.length) throw new ToolError(physical.summary);
      const [p0, p1] = physical.ports;
      const n = points ?? 21;
      const sweep = p1 ? rfImpedanceSweep(physical.network, Array.from({ length: n }, (_, i) => fStartGhz * 1e9 * Math.pow(fStopGhz / fStartGhz, i / (n - 1))), p0, p1) : null;
      report = {
        solver, fGhz, summary: physical.summary, ports: physical.ports,
        branches: physical.branches.map((b) => ({ name: b.name, from: b.from, to: b.to, lNh: sig(b.lNh), rDcOhm: sig(b.rDcOhm), rOhm: sig(b.rOhm), q: sig(b.q, 3), cFf: sig(b.cFf, 3), lengthUm: sig(b.lengthUm) })),
        couplings: physical.couplings.map((c) => ({ ...c, k: sig(c.k), mNh: sig(c.mNh) })),
        ...(sweep ? { sweep: { between: [p0, p1], peakQ: sig(sweep.peakQ, 3), peakQGhz: sig(sweep.peakQGhz, 3), srfGhz: sig(sweep.srfGhz, 3), points: sweep.points.map((q) => ({ fGhz: sig(q.fGhz, 3), lNh: sig(q.lNh), rOhm: sig(q.rOhm), q: sig(q.q, 3) })) } } : {}),
        notes: physical.notes,
      };
      put(`${base}_rlck.sp`, physical.subckt);
    } else {
      const job = buildEmJob(layout, t.pdk, { solver, fStartGhz, fStopGhz, ...(points ? { points } : {}) });
      const launch = job.runnable && !a.exportOnly ? emToolLaunch(job.steps[0].tool) : null;
      if (!launch) {
        for (const f of job.files) put(f.name, f.content);
        const info = job.runnable ? EM_TOOL_INFO[job.steps[0].tool] : null;
        const missing = job.runnable && !a.exportOnly && info;
        return {
          json: {
            ran: false, solver, cell: cell.name, summary: job.summary, command: job.command, ports: job.ports,
            files: dir ? files : job.files.map((f) => f.name),
            notes: [
              ...(missing ? [`${info.label} is not installed here, so only the deck is ready.${info.addon ? ` Install the ${info.label} add-on (node tools/cli.ts addons install ${info.addon})` : " Run npm run setup"}, put ${info.program} on PATH or set ${info.env}; or use solver=rlc for the closed-form RLCK model.`] : []),
              ...(dir ? [] : ["Pass outDir to write the deck."]),
              ...job.notes,
            ],
          },
        };
      }
      const run = await runEmJob(job, { ...(signal ? { signal } : {}) });
      const r = readEmRun(job, run, { substrateC: a.substrateC !== false });
      if (!r.ok) throw new ToolError(`${r.summary}${r.fix ? ` ${r.fix}` : ""}${r.log ? `\n${r.log}` : ""}`);
      report = { ran: true, program: launch.program, ...emReportJson(r, 21) };
      sparam = r.model ?? null;
      for (const f of job.files) put(f.name, f.content);
      if (r.raw) put("Zc.mat", r.raw);
      if (r.touchstoneText && r.touchstoneName) put(r.touchstoneName, r.touchstoneText);
      if (r.model) {
        put(`${r.model.subcktName}.sp`, r.model.subckt);
        if (r.model.touchstoneName !== r.touchstoneName) put(r.model.touchstoneName, r.model.touchstone);
      }
      if (solver === "fasthenry" && r.raw) {
        try {
          physical = calibrateRfToFastHenry(layout, t.pdk, parseFastHenryImpedance(r.raw), job, { subcktName: `${base}_rlck` });
          report.physicalModel = { subcktName: physical.subcktName, calibration: physical.calibration, note: physical.notes[0] };
          put(`${physical.subcktName}.sp`, physical.subckt);
        } catch (e) {
          fitError = (e as Error).message;
          report.physicalModel = { error: fitError };
        }
      }
    }
    let inserted: Record<string, unknown> | null = null;
    if (into) {
      let project = t.project;
      let block: string;
      let kind: string;
      // The block's pins, before anything is inserted: a pin the model lacks is refused, unless it is
      // the layout's ground side (a guard ring, a ground return) wired to ground, which the model's
      // shunts already reach inside it (node 0).
      const modelPins = want === "physical" ? physical?.ports ?? [] : Array.from({ length: sparam?.ports ?? 0 }, (_, i) => `p${i + 1}`);
      const asked = Object.entries((a.connections ?? {}) as Record<string, string>);
      const grounded = (net: string) => net === "0" || net.toLowerCase() === "gnd" || net.toLowerCase() === "vss";
      const extra = modelPins.length ? asked.filter(([pin]) => !modelPins.includes(pin)) : [];
      const notWired = extra.filter(([, net]) => !grounded(net));
      if (notWired.length)
        throw new ToolError(`The ${want === "physical" ? "model" : "S-parameter block"} has no pin ${notWired.map(([p]) => p).join(", ")}: its pins are ${modelPins.join(", ")}, and its substrate and shunts return to ground (0) inside it. Wire only those pins. Nothing was changed.`);
      const dropped = extra.map(([pin]) => `${pin}: the model has no such pin; its substrate and shunts return to ground (0) inside it.`);
      if (want === "physical") {
        if (!physical)
          throw new ToolError(
            solver === "fasthenry"
              ? `FastHenry's result could not be fitted to a physical model${fitError ? ` (${fitError})` : ""}; insert model=sparam, or extract with solver=rlc.`
              : `${solver} gives no physical model; insert model=sparam, or extract with solver=fasthenry or rlc.`,
          );
        const r = rfModelIntoProject(project, into.id, physical, solver === "rlc" ? "Latchworks RLCK extraction" : "Latchworks RLCK extraction fitted to FastHenry");
        project = r.project;
        block = r.name;
        kind = "extsubckt";
      } else {
        if (!sparam) throw new ToolError(`${solver} gives no S-parameter model here; use model=physical.`);
        const r = emModelIntoCell(into, sparam);
        project = replaceCell(project, r.cell);
        block = r.name;
        kind = "sparam";
      }
      const conn = asked.filter(([pin]) => !extra.some(([x]) => x === pin));
      let warnings: string[] = [...dropped];
      if (conn.length) {
        const ops: PatchOp[] = conn.map(([pin, net]) => ({ op: "connect", net, pins: [`${block}.${pin}`] }));
        const r = patchProject(project, into.name, ops, t.pdk, { allowErrors: true });
        if (r.errors.length) throw new ToolError(`Could not wire the model's block ${block}: ${r.errors.join("; ")}. Nothing was changed: fix the connections and insert again.`);
        project = r.project;
        warnings = [...warnings, ...r.warnings];
      }
      t.save(project);
      const pins = kind === "sparam" ? Array.from({ length: sparam!.ports }, (_, i) => `p${i + 1}`) : physical!.ports;
      inserted = {
        cell: into.name, block, kind, pins, wired: Object.fromEntries(conn), ...(warnings.length ? { warnings } : {}),
        note: kind === "extsubckt"
          ? "A physical R, L, C, K model: passive, exact at DC, and its resistors make thermal noise, so noise figure sees the coil's loss."
          : "An S-parameter block makes no noise of its own: a noise figure through it leaves out its loss. Use model=physical (FastHenry or rlc) for noise.",
      };
    }
    return { json: { cell: cell.name, ...report, ...(inserted ? { inserted } : {}), ...(files.length ? { files } : {}) } };
  }),
];
