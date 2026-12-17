// MCP tools for layout and sign-off: generating and verifying a layout (DRC, LVS, foundry decks,
// post-layout simulation), ranking parasitic nets, editing the layout, density and fill, and
// the pad ring, and reading a GDS or OASIS file in.

import type { ToolVersion } from "../core/version-pins.ts";
import { signoffVersions } from "../core/versions-node.ts";
import { layoutCore, rewrapCore } from "../core/chip-rewrap.ts";
import { coreForWrapper, wrapperName } from "../core/layout-core.ts";
import { harnessCore, harnessesOf, harnessNote, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { harnessDeviceProblems, harnessSubmissionProblems } from "../core/harness-submission.ts";
import { addRouteSegment, dieSizeProblem, layoutExtentProblem, MAX_DIE_UM, addSupplyPins, flattenLayout, layerLabel, type LayoutCell, checkLayoutConstraints, computeRatsnest, deleteNetRoutes, flipLayoutInstance, floorplanOf, generateLayoutFromCell, moveLayoutInstance, rotateLayoutInstance, runDrc, runLvs, supplyNets, type Floorplan, type GenerateOptions, type LayerName, type PinEdge } from "../core/layout.ts";
import { emCheck, opDeviceCurrents } from "../core/em-check.ts";
import { checkParasiticMismatch, couplingKey } from "../core/pex-budget.ts";
import type { Circuit } from "../core/netlist.ts";
import { techDir, type LoadedPdk } from "../core/pdk-node.ts";
import type { Pdk } from "../core/pdk.ts";
import { runSignoffJob, runSignoffJobs } from "../core/physical-tools.ts";
import { buildSignoffJob, buildSignoffJobs, readSignoffRun, signoffChecks, signoffGdsShare, signoffCoverageNote, signoffFindingLine, signoffRemarks, type SignoffCheck, type SignoffReport } from "../core/signoff.ts";
import { densityReport, densityScopeNote, dieAround, type DensityReport } from "../core/density.ts";
import { addFill, removeFill } from "../core/fill.ts";
import { chipFinishing, generatePadRing, PAD_SIDES, removePadRing, suggestPads, type PadRequest, type PadSide } from "../core/pad-ring.ts";
import { backAnnotate, backAnnotatePorts, comparePrePost, extractParasiticSubckt, rankParasiticNets, specDirections, specScales, specLimits } from "../core/pex.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { baseSubcktName, cellSpicePorts, layoutCircuit } from "../core/model/circuit.ts";
import { planRuns } from "../app/src/model/run.ts";
import { joinProbeNets, probeJoinedNets } from "../core/chip-parts.ts";
import { rawSubcktPorts } from "../core/layout-macro.ts";
import type { Cell, Project } from "../core/model/types.ts";
import { runPlannedHeadless } from "./cli.ts";
import { benchSpecsWithLayout, pinsNote, specBenchOf, type McpServer, type ToolDef, defTool, ToolError, sig, num, optNum, target, cellArg, runtimeOf, replaceCell, presence, simulateCell, measureByName, macroCellsOf, withMacroFiles, pdkOf, resolveInputFile } from "./mcp-core.ts";
import { importGds, type GdsImport } from "../core/gds-import.ts";
import { existsSync, readFileSync, statSync } from "node:fs";

export function layoutPorts(circuit: Circuit, cell: Cell): string[] {
  // A loop probe is a wire on the chip: its two nets are one, under the name the layout keeps.
  circuit = joinProbeNets(circuit);
  const names = new Set<string>();
  // The cell's pins under their netlist names (a bus bit by bit), as the circuit's nets are.
  for (const p of cellSpicePorts(cell)) names.add(p);
  for (const g of circuit.globals ?? []) names.add(g);
  const devNets = new Set<string>();
  for (const i of circuit.instances) if ("device" in i) for (const n of Object.values(i.conn)) devNets.add(n);
  // A block's nets reach the layout through its placed sub-cell: a schematic block, or one on a
  // SPICE, extracted or macro view (a raw .subckt), whose saved layout or macro is placed.
  const defined = new Set((circuit.subcircuits ?? []).map((s) => s.name));
  for (const i of circuit.instances) if ("block" in i && (defined.has(i.block) || rawSubcktPorts(circuit.rawSubckts ?? [], i.block))) for (const n of i.nets) devNets.add(n);
  // Nets that reach non-device parts (sources, ideal passives) must be ports too.
  for (const i of circuit.instances) if (!("device" in i) && "conn" in i) for (const n of Object.values((i as { conn: Record<string, string> }).conn)) if (devNets.has(n)) names.add(n);
  names.add("0");
  return [...names].filter((n) => devNets.has(n) || n === "0");
}

const FLOORPLANS: Floorplan[] = ["row", "2d-rows", "symmetric"];
const PIN_EDGES: PinEdge[] = ["N", "S", "E", "W"];

/**
 * The generator options an agent's arguments ask for: ports, matched pairs, guard rings,
 * dummies, the floorplan and pin edges, with the cell's own layout constraints (matched groups,
 * symmetry, per-device overrides) always honoured.
 */
function oneOf<T extends string>(v: unknown, allowed: readonly T[], name: string): T {
  if (!allowed.includes(v as T)) throw new ToolError(`${name} must be one of ${allowed.join(", ")}.`);
  return v as T;
}

export function generateOptionsFromArgs(circuit: Circuit, cell: Cell, a: Record<string, any>, project?: Project): GenerateOptions {
  const ports: string[] = a.ports?.length ? a.ports : layoutPorts(circuit, cell);
  const matchPairs = a.matchPairs === undefined || a.matchPairs === "none" || a.matchPairs === false ? undefined : a.matchPairs === "true" || a.matchPairs === true ? true : a.matchPairs;
  if (a.floorplan !== undefined && !FLOORPLANS.includes(a.floorplan)) throw new ToolError(`floorplan must be one of ${FLOORPLANS.join(", ")}.`);
  let pinEdges: Record<string, PinEdge> | undefined;
  if (a.pinEdges && typeof a.pinEdges === "object") {
    pinEdges = {};
    for (const [net, e] of Object.entries(a.pinEdges as Record<string, string>)) {
      const edge = String(e).toUpperCase() as PinEdge;
      if (!PIN_EDGES.includes(edge)) throw new ToolError(`pinEdges.${net} must be N, S, E or W.`);
      pinEdges[net] = edge;
    }
  }
  return {
    ports,
    name: cell.name.replace(/[^A-Za-z0-9_]/g, "_"),
    ...(matchPairs !== undefined ? { matchPairs } : {}),
    ...(a.guardRings !== undefined ? { guardRings: !!a.guardRings } : {}),
    ...(a.addDummies !== undefined ? { addDummies: !!a.addDummies } : {}),
    ...(a.bodyTies !== undefined ? { bodyTies: !!a.bodyTies } : {}),
    ...(a.pcells === true ? { pcells: true } : {}),
    ...(a.placement === "optimized" || a.placement === "schematic" ? { placement: a.placement } : {}),
    ...(a.route !== undefined ? { route: !!a.route } : {}),
    ...(a.wiring !== undefined ? { wiring: oneOf(a.wiring, ["full", "no-channel", "devices-only"] as const, "wiring") } : {}),
    ...(a.diffusion !== undefined ? { diffusion: oneOf(a.diffusion, ["shared", "per-device", "per-finger"] as const, "diffusion") } : {}),
    ...(a.floorplan ? { floorplan: a.floorplan as Floorplan } : {}),
    ...(pinEdges && Object.keys(pinEdges).length ? { pinEdges } : {}),
    ...(cell.layoutConstraints?.length ? { layoutConstraints: cell.layoutConstraints } : {}),
    ...blockRowOptions(a, project),
  };
}

/** A cell of blocks in rows: `maxWidthUm`, `blockRows`, `blockGapUm`, and `useSavedBlocks` (the project's saved layouts of the blocks). */
function blockRowOptions(a: Record<string, any>, project?: Project): Partial<GenerateOptions> {
  const out: Partial<GenerateOptions> = {};
  if (a.maxWidthUm !== undefined) out.maxWidth = Math.round(num(a.maxWidthUm, "maxWidthUm") * 1000);
  if (a.blockGapUm !== undefined) out.blockGap = Math.round(num(a.blockGapUm, "blockGapUm") * 1000);
  if (a.blockRows !== undefined) {
    if (!Array.isArray(a.blockRows) || !a.blockRows.every((r: unknown) => Array.isArray(r) && r.every((x) => typeof x === "string"))) throw new ToolError("blockRows is a list of rows, each a list of block instance names, top row first.");
    out.blockRows = a.blockRows;
  }
  // A block's saved layout in a pad ring, a harness or an RF probe frame is placed as its core.
  if (a.useSavedBlocks && project) out.blockLayouts = Object.fromEntries(project.cells.filter((c) => c.layout).map((c) => [baseSubcktName(c), layoutCore(c.layout!)]));
  return out;
}

/** Device currents (A) for IR drop and EM: given ones, else the last operating point's. */
export function deviceCurrentsOf(rtOp: { devices: Map<string, { path: string; values: [string, number][] }> } | null | undefined, given?: unknown): Record<string, number> {
  if (given && typeof given === "object") return Object.fromEntries(Object.entries(given as Record<string, unknown>).map(([k, v]) => [k, num(v, `deviceCurrents.${k}`)]));
  return rtOp ? opDeviceCurrents([...rtOp.devices.values()]) : {};
}

function densityJson(r: DensityReport) {
  return {
    areaUm: [r.area.x1, r.area.y1, r.area.x2, r.area.y2].map((v) => v / 1000),
    layers: r.layers.map((l) => ({ layer: l.layer, title: l.title, ...(l.rule ? { rule: l.rule } : {}), global: sig(l.global, 3), low: sig(l.low, 3), high: sig(l.high, 3), windows: l.windows, ...(l.min !== undefined ? { min: l.min } : {}), ...(l.max !== undefined ? { max: l.max } : {}), fill: sig(l.fill, 3), canFill: l.canFill })),
    findings: r.findings.slice(0, 20).map((f) => ({ layer: f.layer, message: f.message, fix: f.fix })),
    ...(r.findings.length > 20 ? { more: r.findings.length - 20 } : {}),
    summary: r.summary,
    ...(r.unread.length ? { unread: r.unread } : {}),
  };
}

/**
 * The layer and net a sign-off finding lies on, read from the layout under its box (an antenna
 * finding: the gate's poly and its net), so fix_drc and an agent know what to shorten.
 */
function findingPlace(layout: LayoutCell, rule: string, box: { x1: number; y1: number; x2: number; y2: number }, pdk: Pdk): { layer?: string; net?: string } {
  const flat = flattenLayout(layout);
  const under = flat.shapes.filter((s) => s.net && s.x1 < box.x2 && s.x2 > box.x1 && s.y1 < box.y2 && s.y2 > box.y1 && s.role !== "fill");
  const pick = /antenna/i.test(rule) ? under.find((s) => s.layer === "POLY") ?? under[0] : under.length === 1 ? under[0] : undefined;
  return pick ? { layer: layerLabel(pick.layer, pdk), net: pick.net! } : {};
}

/**
 * The nets an extraction brings out: the layout's pins and every net back-annotation needs (the
 * far side of a loop probe a stability analysis breaks the loop at, so its loop gain runs after layout).
 */
export function pexPortsOf(circuit: Circuit, layout: Pick<LayoutCell, "ports">): string[] {
  const out = layout.ports.filter((p) => p !== "0");
  for (const n of backAnnotatePorts(circuit)) if (!out.some((p) => p.toLowerCase() === n.toLowerCase())) out.push(n);
  return out;
}

/** One deck's result for an agent: the summary, what to do, and its first findings placed on the layout. */
export interface DeckOut {
  check: SignoffCheck;
  status: SignoffReport["status"];
  clean: boolean;
  summary: string;
  fix?: string;
  note?: string;
  findings: Record<string, unknown>[];
  more?: number;
  /** The programs that made it and their versions (core/version-pins.ts). */
  tools?: ToolVersion[];
}

/**
 * The package's decks `checks` on `layout`: each deck's job first (one that cannot take this
 * layout fails alone, the rest still run), then the decks side by side, one GDS export shared.
 */
export async function runDecks(server: McpServer, pdk: LoadedPdk, layout: LayoutCell, circuit: Circuit, checks: ReturnType<typeof signoffChecks>, o: { signal?: AbortSignal; timeoutMs?: number; cache?: boolean } = {}): Promise<DeckOut[]> {
  let dir = "";
  try {
    dir = techDir(pdk);
  } catch {}
  withMacroFiles(server, layout, pdk);
  const share = signoffGdsShare();
  const built = checks.map((c) => {
    try {
      return { job: buildSignoffJob(c.check, { pdk, layout, circuit, share }) };
    } catch (e) {
      return { failed: { check: c.check, status: "failed" as const, clean: false, summary: `${c.title}: not run. ${(e as Error).message}`, findings: [] } };
    }
  });
  const jobs = built.flatMap((b) => (b.job ? [b.job] : []));
  const runs = jobs.length ? await runSignoffJobs(jobs, { techDir: dir, ...(o.signal ? { signal: o.signal } : {}), ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}), ...(o.cache === false ? { cache: false } : {}) }) : [];
  return built.map((b): DeckOut => {
    if (!b.job) return b.failed!;
    const r = readSignoffRun(b.job, runs[jobs.indexOf(b.job)]);
    return { check: r.check, status: r.status, clean: r.clean, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}), ...(r.note ? { note: r.note } : {}), findings: r.findings.slice(0, 12).map((v) => ({ rule: v.rule, message: v.message, ...(v.bbox ? { atUm: [v.bbox.x1 / 1000, v.bbox.y1 / 1000, v.bbox.x2 / 1000, v.bbox.y2 / 1000], ...findingPlace(layout, v.rule, v.bbox, pdk) } : {}), ...(v.foundryCell ? { insideFoundryCell: v.foundryCell } : {}), fix: v.fix })), ...(r.findings.length > 12 ? { more: r.findings.length - 12 } : {}), ...(r.tools ? { tools: r.tools } : {}) };
  });
}

export const layoutTools: ToolDef[] = [
  defTool("generate_and_verify_layout", async (server, a, signal) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const gen = generateOptionsFromArgs(circuit, cell, a, t.project);
    // A block whose cell is a hardened macro of the project is placed as the macro.
    const macros = macroCellsOf(server, t.pdk);
    if (Object.keys(macros).length) gen.blockLayouts = { ...macros, ...(gen.blockLayouts ?? {}) };
    const core = generateLayoutFromCell(circuit, { pdk: t.pdk }, gen);
    // Nothing laid out (a cell of pins and test-bench sources only): saving it would replace a layout with
    // an empty one, and the CLI's layout commands refuse the cell too.
    if (!core.devices.length && !core.refs?.length) throw new ToolError(`${cell.name} has nothing to lay out: its schematic has no devices or blocks inside the chip. Add them with patch_schematic (a block of a hardened macro's cell places the macro), then generate again.`);
    const rt = runtimeOf(server, t.key(cell.name));
    // A chip or a harnessed core is regenerated in place: the new core goes back in its ring or harness.
    // A session core that a last generation could not put back keeps the ring or harness it came from.
    const previous = rt.unwrapped && rt.layout === rt.unwrapped.core ? rt.unwrapped.previous : rt.layout ?? cell.layout;
    const rewrap = rewrapCore(previous, core, t.pdk);
    const layout = rewrap?.layout ?? core;
    rt.layout = layout;
    rt.unwrapped = rewrap && !rewrap.wrapped && previous ? { core: layout, previous } : undefined;
    if (a.save) t.save(replaceCell(t.project, { ...cell, layout }));
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk: t.pdk });
    const out: Record<string, unknown> = {
      cell: cell.name,
      saved: !!a.save,
      layout: { devices: core.devices.length, shapes: core.shapes.length, widthUm: (core.bbox.x2 - core.bbox.x1) / 1000, heightUm: (core.bbox.y2 - core.bbox.y1) / 1000, ports: core.ports, notes: core.notes, ...(rewrap ? { [rewrap.wrapped ? "placedIn" : "notPlacedIn"]: rewrap.note } : {}), floorplan: gen.maxWidth !== undefined || gen.blockRows ? "block rows" : floorplanOf(gen), ...(gen.pinEdges ? { pinEdges: gen.pinEdges } : {}) },
      drc: { clean: drc.length === 0, violations: drc.length, first: drc.slice(0, 6).map((v) => `${v.rule} ${v.layer}: ${v.message}`) },
      lvs: {
        clean: lvs.clean,
        verdict: lvs.verdict,
        summary: lvs.summary,
        missing: lvs.missingInLayout.map((d) => d.id),
        extra: lvs.extraInLayout.map((d) => d.id),
        params: lvs.paramMismatches.slice(0, 5),
        nets: lvs.netMismatches.slice(0, 5).map((n) => n.message),
        // Parts inside the cell the chip needs but the layout cannot hold (ideal R, C, L, op-amps), with what to do.
        noLayout: lvs.unlaid.chip.map((p) => ({ id: p.id, what: p.what, fix: p.fix })),
        testbench: lvs.unlaid.testbench.map((p) => p.id),
      },
    };
    if (a.pex ?? true) {
      // The core's parasitics (a ring's or harness's wiring is not the cell's).
      const pexPorts = pexPortsOf(circuit, core);
      if (a.pexMode !== undefined && a.pexMode !== "lumped" && a.pexMode !== "distributed") throw new ToolError('pexMode must be "lumped" or "distributed".');
      const pex = extractParasiticSubckt(circuit, core, { pdk: t.pdk }, { ports: pexPorts, mode: a.pexMode ?? "distributed", ...(a.includeLde !== undefined ? { includeLde: !!a.includeLde } : {}) });
      // Nets that should load alike (diff pairs, symmetric devices, a placed block's mirrored pins), from this extraction.
      const cc: Record<string, number> = {};
      const coupling: Record<string, number> = {};
      for (const k of pex.coupling) {
        cc[k.a] = (cc[k.a] ?? 0) + k.c;
        cc[k.b] = (cc[k.b] ?? 0) + k.c;
        coupling[couplingKey(k.a, k.b)] = (coupling[couplingKey(k.a, k.b)] ?? 0) + k.c;
      }
      const balance = checkParasiticMismatch(core.layoutConstraints, { nets: Object.fromEntries(pex.nets.map((n) => [n.net, { r: n.r, c: n.c, cc: cc[n.net] ?? 0 }])), coupling }, { layout: core, exclude: supplyNets(circuit), joined: probeJoinedNets(circuit) });
      out.pex = { subckt: pex.name, mode: pex.mode ?? "lumped", totalCap_F: sig(pex.stats.totalC), totalRes_ohm: sig(pex.stats.totalR), couplingCap_F: sig(pex.stats.totalCouplingC), nets: pex.nets.sort((x, y) => y.c - x.c).slice(0, 8).map((n) => ({ net: n.net, r_ohm: sig(n.r, 3), c_F: sig(n.c, 3) })), coupling: pex.coupling.length, ...(pex.network ? { network: pex.network.slice(0, 8) } : {}), ...(pex.lde?.length ? { lde: pex.lde.slice(0, 8).map((d) => ({ device: d.schematic ?? d.device, sa: sig(d.sa, 3), sb: sig(d.sb, 3), sd: sig(d.sd, 3), ...(d.wellEdge !== undefined ? { wellEdgeUm: sig(d.wellEdge, 3) } : {}) })) } : {}), ...(balance.alerts.length ? { unbalanced: balance.alerts.map((m) => ({ nets: [m.a, m.b], c_F: [sig(m.cA, 3), sig(m.cB, 3)], r_ohm: [sig(m.rA, 3), sig(m.rB, 3)], message: m.message, fix: m.fix })) } : {}), ...(balance.notCompared ? { notCompared: balance.notCompared } : {}) };
      // A cell with no specs of its own is judged by the bench that places it, with this layout in it.
      const { bench, none } = a.simulate ? specBenchOf(t.project, cell) : {};
      if (a.simulate && none) out.prePost = { note: none };
      else if (a.simulate) {
        try {
          const judge = bench ?? cell;
          const engine = judge.sim.engine ?? "ngspice";
          const pre = await simulateCell(judge, t.env, { engine, signal });
          const preM = measureByName(judge, t.env, pre.plots).values;
          let postR: ReturnType<typeof measureByName>;
          if (bench) postR = await benchSpecsWithLayout(t.project, t.pdk, cell, layout, bench, { engine, signal, pex: a.pexMode ?? "distributed" });
          else {
            const postPlan = planRuns(cell, t.env, { corner: t.project.corner, engine, transform: (c) => backAnnotate(c, pex) });
            const postPlots: PlotData[] = [];
            for (const planned of postPlan.runs) {
              if (signal?.aborted) throw new ToolError("Request cancelled.");
              const r = await runPlannedHeadless(planned, t.pdk, engine);
              postPlots.push(...r.plots.map((p) => (planned.run ? { ...p, run: planned.run } : p)));
            }
            postR = measureByName(cell, t.env, postPlots);
          }
          const postM = postR.values;
          const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== null)) as Record<string, number>;
          const cmp = comparePrePost(clean(preM), clean(postM), { higherIsBetter: specDirections(judge.specs?.measurements), limits: specLimits(judge.specs?.measurements) });
          // A measurement that only one side could read (an analysis the extracted circuit did not run).
          const lost = Object.keys(clean(preM)).filter((k) => !(k in clean(postM)));
          out.prePost = {
            ...(bench ? { bench: bench.name } : {}),
            summary: cmp.summary,
            worst: cmp.worst,
            ...(!lvs.clean ? { warning: "LVS is not clean: these post-layout numbers are of a circuit that differs from the schematic. Fix LVS first." } : pre.warnings[0]?.includes("no source, so") ? { warning: pre.warnings[0] } : {}),
            rows: cmp.rows.map((r) => ({ name: r.name, pre: sig(r.pre), post: sig(r.post), pct: sig(r.pct, 3), worse: r.worse, ...(r.passPost !== undefined ? { passPost: r.passPost } : {}) })),
            ...(lost.length ? { notMeasuredAfterLayout: lost.map((k) => ({ name: k, why: postR.why[k] ?? "The post-layout run gave no value." })) } : {}),
          };
        } catch (e) {
          out.prePost = { error: (e as Error).message };
        }
      }
    } else if (a.simulate) out.prePost = { note: "simulate needs the extraction: leave pex on." };
    if (a.signoff) {
      // The foundry's own decks; a program that is not installed is reported with what to install.
      // Density is the whole chip's (check_density with decks=true runs it on a die, after add_fill).
      out.signoff = await runDecks(server, t.pdk, layout, circuit, signoffChecks(t.pdk).filter((c) => c.kind !== "density"), { ...(signal ? { signal } : {}) });
      // Kept for build_tapeout_bundle's precheck while this layout stays the session's.
      runtimeOf(server, t.key(cell.name)).signoff = { layout, runs: (out.signoff as { check: SignoffCheck; status: SignoffReport["status"]; clean: boolean; summary: string }[]).map((r) => ({ check: r.check, status: r.status, clean: r.clean, summary: r.summary })) };
      const note = signoffCoverageNote(t.pdk, layout);
      if (note) out.signoffNote = note;
      // Devices that are ready but checked in a particular way (the foundry's closed cells): how, and the findings inside them.
      const remarks = signoffRemarks(t.pdk, layout);
      if (remarks.length) out.signoffRemarks = remarks.map((r) => `${r.label}: ${r.note}`);
    }
    // Layout constraints of the cell, checked on the generated layout.
    const cons = cell.layoutConstraints ?? [];
    if (cons.length) {
      const f = checkLayoutConstraints(core, cons);
      const bad = new Set(f.filter((x) => x.severity === "error").map((x) => x.constraint));
      out.constraints = { total: cons.length, passing: cons.filter((c) => !bad.has(c.id)).length, findings: f.slice(0, 12).map((x) => ({ constraint: x.constraint, severity: x.severity, message: x.message, fix: x.fix })) };
    }
    if (a.checkEmIr) {
      const currents = deviceCurrentsOf(rt.op, a.deviceCurrents);
      if (!Object.keys(currents).length) out.emIr = { skipped: "No device currents: run run_sim with op=true first (or pass deviceCurrents in A by device)." };
      else {
        try {
          const em = emCheck(circuit, core, { pdk: t.pdk }, { deviceCurrents: currents });
          out.emIr = {
            ir: { ok: em.ir.ok, summary: em.ir.summary, nets: em.ir.nets.slice(0, 6).map((n) => ({ net: n.net, worstDrop_V: sig(n.worstDrop, 3), limit_V: sig(n.limit, 3), ok: n.ok, ...(n.fix ? { fix: n.fix } : {}) })) },
            em: { ok: em.ok, summary: em.summary, ...(em.fix ? { fix: em.fix } : {}), worst: [...em.violations, ...em.warnings].slice(0, 6).map((x) => ({ kind: x.kind, net: x.net, layer: x.layer, utilization: sig(x.utilization, 3), atUm: [x.x / 1000, x.y / 1000] })) },
          };
        } catch (e) {
          out.emIr = { error: (e as Error).message };
        }
      }
    }
    presence(server, cell, [], "probe");
    return { json: out };
  }),
  defTool("signoff", async (server, a, signal) => {
    // The foundry's decks on the cell's layout as it stands, as cli signoff runs them: the session's
    // layout, else the saved one, else a generated one (kept as the session's).
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    const circuit = layoutCircuit(cell, t.env).circuit;
    const all = signoffChecks(t.pdk);
    const want = typeof a.checks === "string" ? a.checks.split(",").map((c: string) => c.trim()).filter(Boolean) : [];
    const bad = want.filter((w: string) => !all.some((c) => c.check === w));
    if (bad.length) throw new ToolError(`The ${t.pdk.manifest.name} package has no ${bad.map((b: string) => `"${b}"`).join(", ")} check. Its sign-off checks: ${all.map((c) => c.check).join(", ") || "none (the package declares no layout.signoff)"}.`);
    const minutes = optNum(a.timeoutMinutes, "timeoutMinutes") ?? 60;
    if (!(minutes > 0 && minutes <= 24 * 60)) throw new ToolError(`timeoutMinutes is the minutes each deck may run, more than 0 and at most a day (1440); got ${minutes}.`);
    const dieUm = optNum(a.dieUm, "dieUm");
    if (dieUm !== undefined) {
      const size = dieSizeProblem(Math.round(dieUm * 1000));
      if (size) throw new ToolError(size);
    }
    const from = rt.layout ? (rt.layout === cell.layout ? "saved" : "session") : cell.layout ? "saved" : "generated";
    if (!rt.layout && !cell.layout) {
      const macros = macroCellsOf(server, t.pdk);
      rt.layout = generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_"), ...(cell.layoutConstraints?.length ? { layoutConstraints: cell.layoutConstraints } : {}), ...(Object.keys(macros).length ? { blockLayouts: macros } : {}) });
    }
    const layout = rt.layout ?? cell.layout!;
    // A die or fill for this run only, as cli signoff --die / --fill: the session's layout keeps neither (add_fill keeps fill).
    const area = dieUm !== undefined ? dieAround(layout, Math.round(dieUm * 1000)) : undefined;
    const checked = a.fill ? addFill(layout, t.pdk, area ? { area } : {}).layout : area ? { ...layout, shapes: [...layout.shapes.filter((s) => s.layer !== "BOUNDARY"), { id: "die", layer: "BOUNDARY" as const, ...area, role: "cell" as const }] } : layout;
    // Density limits are the whole chip's: run by default only on a die, with fill, or on a chip with its pad ring.
    const wholeChip = dieUm !== undefined || !!a.fill || !!checked.chip || checked.shapes.some((s) => s.role === "fill");
    const checks = all.filter((c) => (want.length ? want.includes(c.check) : c.kind !== "density" || wholeChip));
    const drc = runDrc(checked);
    const lvs = runLvs(circuit, checked, { pdk: t.pdk });
    const decks = await runDecks(server, t.pdk, checked, circuit, checks, { ...(signal ? { signal } : {}), timeoutMs: minutes * 60_000, cache: a.cache !== false });
    // Kept for build_tapeout_bundle's precheck while this layout stays the session's (not a run on a die or fill of its own).
    // A run of some decks adds to the earlier runs of the others on the same layout.
    if (checked === layout) {
      const runs = decks.map((r) => ({ check: r.check, status: r.status, clean: r.clean, summary: r.summary }));
      const earlier = rt.signoff?.layout === layout ? rt.signoff.runs.filter((r) => !runs.some((n) => n.check === r.check)) : [];
      rt.signoff = { layout, runs: [...earlier, ...runs] };
    }
    const unfilled = !a.fill && !checked.shapes.some((s) => s.role === "fill") && decks.some((r) => all.find((c) => c.check === r.check)?.kind === "density" && r.status === "ran" && !r.clean);
    const notes = [
      signoffCoverageNote(t.pdk, checked),
      ...signoffRemarks(t.pdk, checked).map((r) => `${r.label}: ${r.note}`),
      unfilled ? "The layout has no dummy fill: run again with fill: true, or add_fill (save: true) to keep it in the layout." : null,
      !all.length ? `The ${t.pdk.manifest.name} package declares no sign-off decks, so only the built-in checks ran.` : null,
    ].filter((n): n is string => !!n);
    const failing = drc.length > 0 || !lvs.clean || decks.some((r) => r.status === "failed" || (r.status === "ran" && !r.clean));
    const missing = decks.some((r) => r.status === "missing");
    return {
      json: {
        cell: cell.name,
        layout: from,
        ...(area ? { dieUm: [(area.x2 - area.x1) / 1000, (area.y2 - area.y1) / 1000] } : {}),
        ...(a.fill ? { fill: true } : {}),
        clean: !failing && !missing,
        builtin: { drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => `${v.message} ${v.fix}`) }, lvs: { clean: lvs.clean, verdict: lvs.verdict, summary: lvs.summary } },
        decks,
        ...(notes.length ? { notes } : {}),
        ...(missing ? { missing: "A deck's program is not installed: each such deck says what to install." } : {}),
        versions: signoffVersions(t.pdk, decks.flatMap((d) => d.tools ?? [])),
        ...(await pinsNote(t.project, t.pdk)),
      },
    };
  }),
  defTool("rank_parasitic_nets", async (server, a, signal) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    if (!cell.specs?.measurements.length) throw new ToolError(`${cell.name} has no specs to rank parasitic impact against; add them with set_specs.`);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const saved = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, generateOptionsFromArgs(circuit, cell, a));
    rt.layout = saved;
    // A chip's or harness's parasitics are its core's.
    const layout = layoutCore(saved);
    const pex = extractParasiticSubckt(circuit, layout, { pdk: t.pdk }, { ports: pexPortsOf(circuit, layout) });
    const engine = cell.sim.engine ?? "ngspice";
    const res = await rankParasiticNets({
      circuit,
      pex,
      pdk: t.pdk,
      limit: optNum(a.limit, "limit"),
      higherIsBetter: specDirections(cell.specs.measurements),
      scales: specScales(cell.specs.measurements),
      cancelled: () => !!signal?.aborted,
      measure: async (c) => {
        const plan = planRuns(cell, t.env, { corner: t.project.corner, engine, transform: () => c });
        const plots: PlotData[] = [];
        for (const planned of plan.runs) {
          if (signal?.aborted) throw new ToolError("Request cancelled.");
          const r = await runPlannedHeadless(planned, t.pdk, engine);
          plots.push(...r.plots.map((p) => (planned.run ? { ...p, run: planned.run } : p)));
        }
        return measureByName(cell, t.env, plots).values;
      },
    });
    return {
      json: {
        cell: cell.name,
        pre: Object.fromEntries(Object.entries(res.pre).map(([k, v]) => [k, sig(v)])),
        // The extracted devices with no net's parasitics: each net's change is measured from here.
        devicesOnly: { values: Object.fromEntries(Object.entries(res.devices.values).map(([k, v]) => [k, sig(v)])), worstSpec: res.devices.worstSpec, worstDeltaPct: sig(res.devices.worstPct * 100, 3), note: "The laid-out devices alone (their drawn diffusion, stress and well values, no wiring) against the schematic; each net's worstDeltaPct is its own change on top of this." },
        nets: res.rows.map((r) => ({
          net: r.net,
          r_ohm: sig(r.r, 3),
          c_F: sig(r.c, 3),
          cc_F: sig(r.cc, 3),
          worstSpec: r.worstSpec,
          worstDeltaPct: sig(r.worstPct * 100, 3),
          values: Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, sig(v)])),
        })),
      },
    };
  }),
  defTool("edit_layout", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    let L = rt.layout ?? cell.layout;
    if (!L) throw new ToolError(`No layout for ${cell.name}: call generate_and_verify_layout first.`);
    const um = (v: unknown, n: string) => {
      const x = num(v, n);
      if (!(Math.abs(x) <= MAX_DIE_UM)) throw new ToolError(`${n} is ${x} µm, past any die (at most ${MAX_DIE_UM} µm): give a length or point on the chip.`);
      return Math.round(x * 1000);
    };
    const needDev = () => {
      if (!a.device || !L.devices.some((d) => d.id === a.device)) throw new ToolError(`Give device: one of ${L.devices.map((d) => d.id).join(", ")}.`);
      return a.device as string;
    };
    switch (a.op) {
      case "move":
        L = moveLayoutInstance(L, needDev(), um(a.dx ?? 0, "dx"), um(a.dy ?? 0, "dy"));
        break;
      case "rotate":
        L = rotateLayoutInstance(L, needDev(), { turns: (Number(a.turns ?? 1) as 1 | 2 | 3) || 1 });
        break;
      case "flip":
        L = flipLayoutInstance(L, needDev(), a.axis === "y" ? "y" : "x");
        break;
      case "route":
        if (!a.net || !Array.isArray(a.points) || a.points.length < 2) throw new ToolError("route needs net and at least two points.");
        L = addRouteSegment(L, { net: a.net, layer: (a.layer ?? "MET2") as LayerName, points: a.points.map((p: { x: unknown; y: unknown }) => ({ x: um(p.x, "x"), y: um(p.y, "y") })), ...(a.width ? { width: um(a.width, "width") } : {}), ...(a.startLayer ? { startLayer: a.startLayer } : {}), ...(a.endLayer ? { endLayer: a.endLayer } : {}) });
        break;
      case "delete_net_routes":
        if (!a.net) throw new ToolError("delete_net_routes needs net.");
        L = deleteNetRoutes(L, a.net);
        break;
      case "ratsnest":
        break;
      default:
        throw new ToolError("op must be move, rotate, flip, route, delete_net_routes or ratsnest.");
    }
    const far = layoutExtentProblem(L);
    if (far) throw new ToolError(`${a.op}: ${far}`);
    rt.layout = L;
    if (a.save) t.save(replaceCell(t.project, { ...cell, layout: L }));
    const circuit = layoutCircuit(cell, t.env).circuit;
    const drc = runDrc(L);
    const lvs = runLvs(circuit, L, { pdk: t.pdk });
    const rats = computeRatsnest(L);
    const byNet: Record<string, number> = {};
    for (const r of rats) byNet[r.net] = (byNet[r.net] ?? 0) + 1;
    const pick = L.devices.find((d) => d.id === a.device);
    return {
      json: {
        op: a.op,
        saved: !!a.save,
        ...(pick ? { device: { id: pick.id, bbox_um: [pick.bbox.x1, pick.bbox.y1, pick.bbox.x2, pick.bbox.y2].map((v) => v / 1000) } } : {}),
        drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => v.message) },
        lvs: { clean: lvs.clean, verdict: lvs.verdict, summary: lvs.summary },
        unrouted: { connections: rats.length, byNet },
        bbox_um: [L.bbox.x1, L.bbox.y1, L.bbox.x2, L.bbox.y2].map((v) => v / 1000),
        note: a.save
          ? "Stored as the cell's layout."
          : "Layout edits stay in this MCP server's in-memory session cache (for render_view_svg, export_design, and build_tapeout_bundle) and are not saved to project files unless save=true; calling generate_and_verify_layout again regenerates from the schematic and overwrites them.",
      },
    };
  }),
  defTool("check_density", async (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    const circuit = layoutCircuit(cell, t.env).circuit;
    const layout = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    rt.layout = layout;
    const area = a.dieUm !== undefined ? dieAround(layout, Math.round(num(a.dieUm, "dieUm") * 1000)) : undefined;
    const report = densityReport(layout, t.pdk, area ? { area } : {});
    const scope = report.findings.length ? densityScopeNote(layout, cell.name, !!area) : undefined;
    const out: Record<string, unknown> = { cell: cell.name, ...densityJson(report), ...(scope ? { note: scope } : {}) };
    if (a.decks) {
      // The foundry's antenna and density decks on the same layout (with its fill, if any).
      let dir = "";
      try {
        dir = techDir(t.pdk);
      } catch {}
      const checked = area ? { ...layout, shapes: [...layout.shapes.filter((x) => x.layer !== "BOUNDARY"), { id: "die", layer: "BOUNDARY" as const, ...area, role: "cell" as const }] } : layout;
      withMacroFiles(server, checked, t.pdk);
      const checks = signoffChecks(t.pdk).filter((c) => c.kind === "antenna" || c.kind === "density").map((c) => c.check);
      const jobs = buildSignoffJobs(checks, { pdk: t.pdk, layout: checked, circuit });
      const runs = jobs.length ? await runSignoffJobs(jobs, { techDir: dir }) : [];
      out.decks = jobs.map((job, i) => {
        const r = readSignoffRun(job, runs[i]);
        return { check: r.check, status: r.status, clean: r.clean, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}), ...(r.note ? { note: r.note } : {}), findings: r.findings.slice(0, 12).map((v) => ({ rule: v.rule, message: v.message, ...(v.foundryCell ? { insideFoundryCell: v.foundryCell } : {}), fix: v.fix })), ...(r.findings.length > 12 ? { more: r.findings.length - 12 } : {}) };
      });
    }
    return { json: out };
  }),
  defTool("add_fill", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    const circuit = layoutCircuit(cell, t.env).circuit;
    const layout = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    const layers = Array.isArray(a.layers) && a.layers.length ? (a.layers as string[]).map((l) => l.toUpperCase() as LayerName) : undefined;
    let json: Record<string, unknown>;
    if (a.remove) {
      rt.layout = removeFill(layout, layers);
      json = { cell: cell.name, removed: layout.shapes.length - rt.layout.shapes.length, ...densityJson(densityReport(rt.layout, t.pdk)) };
    } else {
      const area = a.dieUm !== undefined ? dieAround(layout, Math.round(num(a.dieUm, "dieUm") * 1000)) : undefined;
      const r = addFill(layout, t.pdk, { ...(area ? { area } : {}), ...(layers ? { layers } : {}) });
      rt.layout = r.layout;
      json = { cell: cell.name, ...densityJson(r.after), summary: r.summary, added: r.added, notes: r.notes };
    }
    if (a.save) t.save(replaceCell(t.project, { ...cell, layout: rt.layout }));
    const drc = runDrc(rt.layout);
    const lvs = runLvs(circuit, rt.layout, { pdk: t.pdk });
    return { json: { ...json, saved: !!a.save, drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => `${v.message} ${v.fix}`) }, lvs: { clean: lvs.clean, summary: lvs.summary }, note: a.save ? "Stored as the cell's layout." : "The fill stays in this MCP server's session layout (used by render_view_svg, export_design, build_tapeout_bundle and check_density) unless save=true; generate_and_verify_layout regenerates the layout without it." } };
  }),
  defTool("pad_ring", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const info = chipFinishing(t.pdk);
    const op = String(a.op ?? "");
    const current = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    if (op === "remove") {
      if (!current.chip) throw new ToolError(`${cell.name} has no pad ring to remove.`);
      rt.layout = removePadRing(current);
      if (a.save) t.save(replaceCell(t.project, { ...cell, layout: rt.layout }));
      return { json: { cell: cell.name, removed: true, saved: !!a.save } };
    }
    if (!info.padRing) throw new ToolError(info.padRingNote!);
    // A core saved before layouts carried supply pins gets them on its rails (nothing redrawn).
    const inner = coreForWrapper(current, "pad ring");
    if (!inner) throw new ToolError(`${cell.name} is placed in a ${wrapperName(current)}. Take the core out first (harness op=remove), then put the pad ring around it.`);
    const core = addSupplyPins(inner, supplyNets(circuit)).layout;
    const supplies = { ...(typeof a.supply === "string" ? { supply: a.supply } : {}), ...(typeof a.ground === "string" ? { ground: a.ground } : {}) };
    if (op === "plan") {
      return { json: { cell: cell.name, library: info.library, kinds: info.kinds, required: info.required, suggested: suggestPads(core, t.pdk, supplies), corePorts: core.ports, sealRing: info.sealRing, ...(info.sealRingNote ? { sealRingNote: info.sealRingNote } : {}) } };
    }
    if (op !== "generate") throw new ToolError(`Unknown op "${op}". Use plan, generate or remove.`);
    const pads: PadRequest[] = Array.isArray(a.pads) && a.pads.length
      ? (a.pads as Record<string, unknown>[]).map((p, i) => {
          const side = String(p.side ?? "").toUpperCase() as PadSide;
          if (!PAD_SIDES.includes(side)) throw new ToolError(`pads[${i}].side must be one of ${PAD_SIDES.join(", ")}.`);
          return { side, kind: String(p.kind ?? ""), ...(typeof p.net === "string" ? { net: p.net } : {}), ...(p.nets && typeof p.nets === "object" ? { nets: p.nets as Record<string, string> } : {}) };
        })
      : suggestPads(core, t.pdk, supplies);
    // One side given is a square die; a side of 0 or past a reticle is refused, not dropped.
    const givenW = a.dieWidthUm !== undefined ? Math.round(num(a.dieWidthUm, "dieWidthUm") * 1000) : undefined;
    const givenH = a.dieHeightUm !== undefined ? Math.round(num(a.dieHeightUm, "dieHeightUm") * 1000) : undefined;
    const dieW = givenW ?? givenH, dieH = givenH ?? givenW;
    const dieProblem = dieW !== undefined && dieH !== undefined ? dieSizeProblem(dieW, dieH) : null;
    if (dieProblem) throw new ToolError(dieProblem);
    let ring;
    try {
      ring = generatePadRing(core, t.pdk, { pads, ...supplies, ...(dieW !== undefined && dieH !== undefined ? { die: { width: dieW, height: dieH } } : {}), ...(a.sealRing === false ? { sealRing: false } : {}) });
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    rt.layout = ring.layout;
    if (a.save) t.save(replaceCell(t.project, { ...cell, layout: ring.layout }));
    const drc = runDrc(ring.layout);
    const lvs = runLvs(circuit, ring.layout, { pdk: t.pdk });
    let deck: Record<string, unknown> | undefined;
    if (typeof a.check === "string") {
      const c = signoffChecks(t.pdk).find((x) => x.check === a.check);
      if (!c) throw new ToolError(`The ${t.pdk.manifest.name} package has no "${a.check}" check. Its checks: ${signoffChecks(t.pdk).map((x) => x.check).join(", ") || "none"}.`);
      const job = buildSignoffJob(c.check, { pdk: t.pdk, layout: ring.layout, circuit });
      const r = readSignoffRun(job, runSignoffJob(job, { techDir: techDir(t.pdk), timeoutMs: 3_600_000 }));
      deck = { check: r.check, status: r.status, clean: r.clean, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}), ...(r.note ? { note: r.note } : {}), findings: r.findings.slice(0, 20).map(signoffFindingLine) };
    }
    const d = ring.die;
    return { json: { cell: cell.name, chip: ring.layout.name, dieUm: [(d.x2 - d.x1) / 1000, (d.y2 - d.y1) / 1000], sealRing: ring.layout.chip?.sealRing ?? false, pads: ring.layout.chip?.pads.map((p) => ({ id: p.id, kind: p.kind, side: p.side, net: p.bond })), notes: ring.notes, drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => `${v.message} ${v.fix}`) }, lvs: { clean: lvs.clean, summary: lvs.summary }, ...(deck ? { deck } : {}), saved: !!a.save, note: a.save ? "Stored as the cell's layout." : "The chip is this server's session layout; pass save=true to store it in the project." } };
  }),
  defTool("harness", async (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const op = String(a.op ?? "");
    const current = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    if (op === "remove") {
      if (!current.harness) throw new ToolError(`${cell.name} is not placed in a harness.`);
      rt.layout = harnessCore(current);
      if (a.save) t.save(replaceCell(t.project, { ...cell, layout: rt.layout }));
      return { json: { cell: cell.name, removed: true, saved: !!a.save } };
    }
    const list = harnessesOf(t.pdk);
    if (!list.length) throw new ToolError(harnessNote(t.pdk)!);
    const inner = coreForWrapper(current, "harness");
    if (!inner) throw new ToolError(`${cell.name} has a pad ring; the shuttle provides the pads. Remove it first (pad_ring op=remove), then place the core in the harness.`);
    const core = addSupplyPins(inner, supplyNets(circuit)).layout;
    const id = typeof a.harness === "string" ? a.harness : list[0].id;
    if (!list.some((h) => h.id === id)) throw new ToolError(`The ${t.pdk.manifest.name} package has no harness "${id}". Its harnesses: ${list.map((h) => h.id).join(", ")}.`);
    const suggested = suggestHarnessConnections(core, t.pdk, id, supplyNets(circuit));
    if (op === "plan") {
      // Devices the shuttle's precheck would refuse once drawn (a MIM capacitor on its power grid's metal), said before placing.
      const early = harnessDeviceProblems(circuit, t.pdk, id).map((p) => p.message);
      return { json: { cell: cell.name, harnesses: list.map((h) => ({ id: h.id, label: h.label, shuttles: h.shuttles, dieUm: [(h.die.x2 - h.die.x1) / 1000, (h.die.y2 - h.die.y1) / 1000], analogPins: h.analogPins, otherPins: h.otherPins, power: h.power, requirements: h.requirements, source: h.source })), suggested: { harness: id, pins: suggested.connections, power: suggested.power }, corePorts: core.ports, ...(early.length ? { problems: early } : {}) } };
    }
    if (op !== "place") throw new ToolError(`Unknown op "${op}". Use plan, place or remove.`);
    // The decks asked for, checked before anything is placed or saved.
    const wanted = typeof a.check === "string" ? a.check.split(",").map((x) => x.trim()).filter(Boolean) : [];
    for (const want of wanted) {
      if (!signoffChecks(t.pdk).some((x) => x.check === want)) throw new ToolError(`The ${t.pdk.manifest.name} package has no "${want}" check. Its checks: ${signoffChecks(t.pdk).map((x) => x.check).join(", ") || "none"}.`);
    }
    const strMap = (v: unknown, name: string) => {
      if (v === undefined) return undefined;
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new ToolError(`${name} must be an object of pin -> net.`);
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)]));
    };
    let placed;
    try {
      placed = placeInHarness(core, t.pdk, { harness: id, connections: strMap(a.pins, "pins") ?? suggested.connections, power: strMap(a.power, "power") ?? suggested.power });
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    rt.layout = placed.layout;
    if (a.save) t.save(replaceCell(t.project, { ...cell, layout: placed.layout }));
    const drc = runDrc(placed.layout);
    const lvs = runLvs(circuit, placed.layout, { pdk: t.pdk });
    const decks: Record<string, unknown>[] = [];
    const jobs = buildSignoffJobs(wanted as SignoffCheck[], { pdk: t.pdk, layout: placed.layout, circuit });
    const runs = jobs.length ? await runSignoffJobs(jobs, { techDir: techDir(t.pdk), timeoutMs: 3_600_000 }) : [];
    for (const [i, job] of jobs.entries()) {
      const r = readSignoffRun(job, runs[i]);
      decks.push({ check: r.check, status: r.status, clean: r.clean, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}), ...(r.note ? { note: r.note } : {}), findings: r.findings.slice(0, 20).map(signoffFindingLine) });
    }
    const deck = decks.length === 1 ? decks[0] : undefined;
    const hp = placed.layout.harness!;
    // What the shuttle's own precheck would reject, said now rather than at export.
    const shuttle = harnessSubmissionProblems(placed.layout, t.pdk).map((p) => p.message);
    return { json: { cell: cell.name, layout: placed.layout.name, harness: id, label: hp.label, dieUm: [(hp.die.x2 - hp.die.x1) / 1000, (hp.die.y2 - hp.die.y1) / 1000], pins: hp.connections, power: hp.power, notes: placed.notes, drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => `${v.message} ${v.fix}`) }, lvs: { clean: lvs.clean, summary: lvs.summary }, shuttlePrecheck: shuttle.length ? { pass: false, problems: shuttle } : { pass: true }, ...(deck ? { deck } : decks.length ? { decks } : {}), saved: !!a.save, note: a.save ? "Stored as the cell's layout." : "The result is this server's session layout; pass save=true to store it in the project." } };
  }),
  defTool("import_gds", (server, a) => {
    const t = target(server, a);
    const hasFile = typeof a.file === "string" && a.file !== "";
    const hasBytes = typeof a.gdsBase64 === "string" && a.gdsBase64 !== "";
    if (hasFile === hasBytes) throw new ToolError("Give the GDS or OASIS file: file (a path) or gdsBase64, not both.");
    if (a.save && !a.into) throw new ToolError("save stores the layout as a cell's: give into too.");
    const into = typeof a.into === "string" && a.into ? cellArg(t.project, a.into) : null;
    if (into && a.pdk && a.pdk !== t.project.pdk.id) throw new ToolError(`The project is on ${t.project.pdk.id}: leave pdk out to read the file into ${into.name}.`);
    const pdk = typeof a.pdk === "string" && a.pdk ? pdkOf(a.pdk) : t.pdk;
    let bytes: Uint8Array;
    let source: string;
    if (hasFile) {
      const path = resolveInputFile(server, a.file);
      if (!/\.(gds|gds2|gdsii|oas|oasis)$/i.test(path)) throw new ToolError(`${a.file} is not a .gds or .oas file. Give a GDSII or OASIS file.`);
      if (!existsSync(path) || !statSync(path).isFile()) throw new ToolError(`There is no file ${path}. Check the path (relative paths start at the project folder).`);
      bytes = new Uint8Array(readFileSync(path));
      source = path;
    } else {
      bytes = new Uint8Array(Buffer.from(a.gdsBase64, "base64"));
      if (!bytes.length) throw new ToolError("gdsBase64 holds no bytes. Encode the whole file in base64.");
      source = `${bytes.length} bytes (base64)`;
    }
    const map: Record<string, LayerName> = {};
    for (const [k, v] of Object.entries((a.map ?? {}) as Record<string, unknown>)) map[k.trim()] = String(v).trim().toUpperCase() as LayerName;
    let r: GdsImport;
    try {
      r = importGds(bytes, pdk, { ...(typeof a.cell === "string" && a.cell ? { cell: a.cell } : {}), map });
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    const lostTexts = r.unmapped.reduce((n, u) => n + u.texts, 0);
    const keptShapes = r.unmapped.reduce((n, u) => n + u.shapes, 0);
    let lvs: Record<string, unknown> | undefined;
    if (into) {
      runtimeOf(server, t.key(into.name)).layout = r.layout;
      if (a.save) t.save(replaceCell(t.project, { ...into, layout: r.layout }));
      if (into.parts.length) {
        try {
          const l = runLvs(layoutCircuit(into, t.env).circuit, r.layout, { pdk: t.pdk });
          lvs = { clean: l.clean, verdict: l.verdict, summary: l.summary };
        } catch (e) {
          lvs = { clean: false, summary: `LVS did not run: ${(e as Error).message}` };
        }
      }
    }
    const layer = (u: { layer: number; datatype: number; name?: string }) => `${u.layer}/${u.datatype}${u.name ? ` (${u.name})` : ""}`;
    return {
      json: {
        ok: !lostTexts && !r.drc.length,
        source,
        pdk: pdk.id,
        gdsCell: r.top,
        cells: r.cells,
        shapes: r.layout.shapes.length,
        placements: r.layout.refs?.length ?? 0,
        pins: r.layout.pins.map((p) => p.name),
        unmapped: r.unmapped.map((u) => ({ layer: layer(u), shapesKept: u.shapes, textsLost: u.texts, cells: u.cells, fix: u.fix })),
        keptAsDrawn: keptShapes,
        lostTexts,
        regenerated: r.regenerated.map((u) => ({ layer: layer(u), shapes: u.shapes, fix: u.fix })),
        slanted: r.slanted,
        // The package's own cells the file places (pads, corners, a seal ring, foundry devices), read as its cells.
        ...(r.packageCells.length ? { packageCells: r.packageCells } : {}),
        roundPaths: r.roundPaths,
        drc: { violations: r.drc.length, first: r.drc.slice(0, 20).map((v) => ({ rule: v.rule, layer: v.layer, message: v.message, fix: v.fix, bbox_um: [v.bbox.x1, v.bbox.y1, v.bbox.x2, v.bbox.y2].map((x) => x / 1000) })) },
        ...(lvs ? { lvs } : {}),
        summary: r.summary,
        ...(into ? { into: into.name, saved: !!a.save } : {}),
        note: !into
          ? "Report only: give into=<cell> to read it into the project."
          : a.save
            ? "Stored as the cell's layout."
            : "The imported layout is this server's session layout of the cell; pass save=true to store it in the project.",
      },
    };
  }),
];
