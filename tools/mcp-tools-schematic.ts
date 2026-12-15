// MCP tools for the PDK and the schematic: listing PDKs and their devices, describing and
// drawing a circuit, patching the schematic, and setting its analyses and specs.

import { deviceOrientationNote, deviceSignoff, paramChoices, passiveDensity } from "../core/device-offer.ts";
import { inductorOffer } from "../core/layout-inductor.ts";
import { describeCircuit, formatDigestText, patchProject, type PatchOp } from "../core/agent-ops.ts";
import { macroModelView } from "../core/digital-macro-node.ts";
import { renderLayoutSvg, renderPlotSvg, renderSchematicSvg } from "../core/agent-svg.ts";
import { computeRatsnest, runDrc } from "../core/layout.ts";
import { isBundledPdk, listPdkIds } from "../core/pdk-node.ts";
import { MONTE_CARLO_MODES, monteCarloMode, monteCarloModes, type MonteCarloMode } from "../core/pdk.ts";
import { SIMULATOR_ENGINES } from "../core/simulators.ts";
import { analysisDefaults, defaultMc, defaultSweep, enabledAnalyses, inputChoices, resolveSourceChoice, simProblems, sourceChoices } from "../core/model/analyses.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";
import { cleanNetName, uid, type Cell, type Measurement, type SimSettings, type SpecMatrix } from "../core/model/types.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { activeTestbench, listTestbenches, switchTestbench } from "../app/src/model/testbenches.ts";
import { measurementProblem } from "../app/src/model/specs.ts";
import { type ToolDef, defTool, ToolError, pdkOf, num, optNum, target, cellArg, cellOnTestbench, runtimeOf, replaceCell, presence } from "./mcp-core.ts";

/** `edited` back on the testbench `base` was working on: editing a named testbench does not change which one later calls use. */
const keepActive = (edited: Cell, base: Cell) => (activeTestbench(edited) === activeTestbench(base) ? edited : switchTestbench(edited, activeTestbench(base)));

/** The testbench a reply is about, when the cell has more than one. */
const testbenchInfo = (cell: Cell) => {
  const all = listTestbenches(cell);
  return all.length > 1 ? { testbench: activeTestbench(cell), testbenches: all.map((x) => x.name) } : {};
};

export const schematicTools: ToolDef[] = [
  defTool("list_pdks", () => {
    const out = listPdkIds().map((id) => {
      try {
        const p = pdkOf(id);
        const kinds: Record<string, number> = {};
        for (const d of p.devices) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
        return {
          id,
          name: p.manifest.name,
          node: p.manifest.node,
          foundry: p.manifest.foundry,
          bundled: isBundledPdk(id),
          supplies: Object.fromEntries(Object.entries(p.supplies).map(([k, s]) => [k, `${s.nominal} V (max ${s.max})`])),
          defaultSupply: p.defaultSupply,
          corners: Object.keys(p.simulator.ngspice.corners),
          defaultCorner: p.simulator.ngspice.defaultCorner,
          devices: kinds,
          defaultDevices: p.defaultDevices,
          monteCarlo: !!p.simulator.ngspice.monteCarlo,
          monteCarloModes: monteCarloModes(p),
          tapeout: p.manifest.tapeout.possible ? p.manifest.tapeout.shuttles.map((s) => s.name) : [],
          goodFor: p.manifest.goodFor,
        };
      } catch (e) {
        return { id, error: (e as Error).message };
      }
    });
    return { json: { pdks: out } };
  }),
  defTool("get_pdk_devices", (server, a) => {
    const pdk = pdkOf(a.pdk ?? server.store.read().pdk.id);
    // An empty list would read as "this package has none": a kind it does not have is named with the ones it has.
    const kinds = [...new Set(pdk.devices.map((d) => d.kind))];
    if (a.kind && !kinds.includes(a.kind)) throw new ToolError(`${pdk.manifest.name} has no device of kind "${a.kind}": give one of ${kinds.join(", ")}, or leave kind out for every device.`);
    const devices = pdk.devices
      .filter((d) => !a.kind || d.kind === a.kind)
      .map((d) => ({
        id: d.id,
        kind: d.kind,
        label: d.label,
        supply: `${d.supply} (${pdk.supplies[d.supply]?.nominal} V)`,
        pins: d.pins.map((p) => `${p.name}:${p.role}`).join(" "),
        // The values on offer (a fixed foundry cell's one size; withheld values with why), and the device's sign-off standing.
        params: Object.fromEntries(
          Object.entries(d.params).map(([k, p]) => {
            const choices = paramChoices(pdk, d.id, k);
            return [k, { unit: p.unit, default: p.default, ...(p.min !== undefined ? { min: p.min } : {}), ...(p.max !== undefined ? { max: p.max } : {}), ...(p.step ? { step: p.step } : {}), ...(choices ? { choices } : {}), ...(p.withheld ? { withheld: p.withheld } : {}) }];
          }),
        ),
        ratings: d.ratings,
        signoff: deviceSignoff(pdk, d.id),
        // A foundry cell a deck reads by orientation: it may not be turned 90° in the layout (mirror or turn 180° instead).
        ...(deviceOrientationNote(pdk, d.id) ? { orientation: deviceOrientationNote(pdk, d.id) } : {}),
        // A resistor's sheet resistance or a capacitor's density, measured from the models: add_device and realize size to a value with it.
        ...(passiveDensity(pdk, d.id) ? { density: passiveDensity(pdk, d.id) } : {}),
        // An inductor's L, R, Q and self-resonance at its default size, from its drawn coil.
        ...(inductorOffer(pdk, d.id) ? { inductor: inductorOffer(pdk, d.id) } : {}),
        ...(pdk.defaultDevices.nmos === d.id || pdk.defaultDevices.pmos === d.id ? { default: true } : {}),
      }));
    return {
      json: {
        pdk: pdk.id,
        name: pdk.manifest.name,
        supplies: pdk.supplies,
        corners: Object.fromEntries(Object.entries(pdk.simulator.ngspice.corners).map(([k, c]) => [k, c.label])),
        temperature: pdk.simulator.ngspice.temperature,
        devices,
      },
    };
  }),
  defTool("describe_circuit", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = server.runtime.get(t.key(cell.name));
    const d = describeCircuit(t.project, cell, t.env, { op: rt?.op?.devices ?? null, lint: rt?.lint ?? null });
    const text = formatDigestText(d) + (STARTER_TEMPLATES.length && !cell.parts.length && !cell.views?.length ? `\n\nEmpty cell. Start from a template (patch_schematic insert_template): ${STARTER_TEMPLATES.map((x) => x.id).join(", ")}` : "");
    if (a.format === "json") return { json: d };
    if (a.format === "both") return { text, json: d };
    return { text };
  }),
  defTool("render_view_svg", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    const width = optNum(a.width, "width");
    let svg: string;
    if (a.view === "schematic") {
      const hl: string[] = a.highlight ?? [];
      svg = renderSchematicSvg(cell, t.env, { op: rt.op?.devices ?? null, lint: rt.lint ?? null, highlightDevices: hl, highlightNets: hl, theme: a.theme, ...(width ? { width } : {}) });
    } else if (a.view === "plot") {
      if (!rt.plots?.length) throw new ToolError(`No results for ${cell.name} yet: call run_sim first.`);
      svg = renderPlotSvg(rt.plots, { signals: a.signals, plot: a.plot, xLog: a.xLog, yDb: a.yDb, phase: a.phase, theme: a.theme, title: `${cell.name}${a.plot ? ` · ${a.plot}` : ""}`, ...(width ? { width } : {}) });
    } else if (a.view === "layout") {
      const L = rt.layout ?? cell.layout;
      if (!L) throw new ToolError(`No layout for ${cell.name} yet: call generate_and_verify_layout first.`);
      const vp = Array.isArray(a.viewportUm) && a.viewportUm.length === 4 ? (a.viewportUm.map((v: unknown, i: number) => num(v, `viewportUm[${i}]`)) as [number, number, number, number]) : undefined;
      svg = renderLayoutSvg(L, { drc: runDrc(L), ...(a.ratsnest ? { ratsnest: computeRatsnest(L) } : {}), theme: a.theme, ...(width ? { width } : {}), ...(vp ? { viewportUm: vp } : {}), ...(Array.isArray(a.highlight) && a.highlight.length ? { highlightNets: a.highlight.map(String) } : {}) });
    } else throw new ToolError('view must be "schematic", "plot" or "layout".');
    const as = a.as ?? "text";
    return { ...(as !== "image" ? { text: svg } : { text: `${a.view} of ${cell.name} (${svg.length} bytes of SVG)` }), ...(as !== "text" ? { images: [{ data: Buffer.from(svg).toString("base64"), mimeType: "image/svg+xml" }] } : {}) };
  }),
  defTool("patch_schematic", (server, a) => {
    const t = target(server, a);
    if (!Array.isArray(a.ops)) throw new ToolError("ops must be a list of operations.");
    const cellName = a.cell ?? (t.project.cells[0]?.name || "top");
    // set_view with macro: the hardened macro's XSPICE model, read from macros/<cell>/.
    const ops = (a.ops as (PatchOp & { macro?: unknown })[]).map((op) => {
      if (op.op !== "set_view" || op.macro === undefined || op.macro === false) return op;
      if (typeof op.macro !== "string" && op.macro !== true) throw new ToolError(`set_view's macro is a hardened macro's name in macros/, or true for the patched cell's (got ${JSON.stringify(op.macro)}).`);
      const dir = server.opts.projectDir ?? server.appProject;
      if (!dir) throw new ToolError("set_view with macro reads macros/<cell>/ from the project folder: start the server with --project <dir>, or give code.");
      const name = typeof op.macro === "string" && op.macro && op.macro !== "true" ? op.macro : cellName;
      let v: ReturnType<typeof macroModelView>;
      try {
        v = macroModelView(dir, name);
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
      const { macro: _m, ...rest } = op;
      return { ...v, ...rest, kind: rest.kind ?? v.kind, code: v.code, subckt: rest.subckt ?? v.subckt } as PatchOp;
    });
    const res = patchProject(t.project, cellName, ops, t.pdk, { atomic: a.atomic, allowErrors: a.allowErrors, beautify: a.beautifyAll === true ? "all" : true, createIfMissing: true });
    const changed = res.project !== t.project;
    if (changed) {
      t.save(res.project);
      const rt = server.runtime.get(t.key(res.cell.name));
      if (rt) (rt.op = undefined), (rt.lint = undefined), (rt.layout = undefined);
      presence(server, res.cell, res.touched.parts, "place");
    }
    const devices = res.cell.parts.filter((p) => !["gnd", "vdd", "label", "pin", "noconn"].includes(p.kind)).length;
    return {
      json: {
        ok: res.ok,
        cell: res.cell.name,
        applied: res.applied,
        ...(res.errors.length ? { errors: res.errors } : {}),
        ...(res.warnings.length ? { warnings: res.warnings } : {}),
        ...(res.newIssues.length ? { newIssues: res.newIssues } : {}),
        checks: { errors: res.issues.filter((i) => i.severity === "error").length, warnings: res.issues.filter((i) => i.severity === "warning").length, issues: res.issues.slice(0, 8) },
        ...(res.createdCells?.length ? { createdCells: res.createdCells.map((c) => c.name) } : {}),
        // Package resistors and capacitors sized to a value: the size and what it gives.
        ...(res.sized?.length ? { sized: res.sized } : {}),
        devices,
        touchedNets: res.touched.nets,
      },
    };
  }),
  defTool("set_analyses", (server, a) => {
    const t = target(server, a);
    const base = cellArg(t.project, a.cell);
    const cell = cellOnTestbench(base, a.testbench, true);
    const sim: SimSettings = structuredClone(cell.sim);
    // The app's own defaults (analysisDefaults), on the cell's nets.
    const nets = connectivity(cell, { pdk: t.pdk, project: t.project }).nets.filter((n) => !n.isGround).map((n) => n.name);
    const defs = analysisDefaults(cell, t.pdk, nets, sim);
    const isOff = (v: unknown) => v === false || v === null || (typeof v === "object" && (v as Record<string, unknown>).on === false);
    const merge = <K extends keyof SimSettings>(key: K, v: unknown, def: () => NonNullable<SimSettings[K]>, numeric: string[]) => {
      if (v === undefined) return;
      if (isOff(v)) {
        const cur = sim[key] as { on?: boolean } | undefined;
        if (cur && typeof cur === "object") (sim[key] as { on: boolean }) = { ...cur, on: false } as never;
        return;
      }
      // A field left empty before (an AC input saved while the drawing had no source) takes the
      // default now, as the app's dialog would offer it, instead of staying unset.
      const stored = Object.fromEntries(Object.entries((sim[key] as object) ?? {}).filter(([, val]) => val !== ""));
      const base = { ...(def() as object), ...stored } as Record<string, unknown>;
      const o = (typeof v === "object" ? v : {}) as Record<string, unknown>;
      for (const [k, val] of Object.entries(o)) {
        if (k === "on") continue;
        if (val === null || val === undefined) delete base[k];
        else base[k] = numeric.includes(k) ? num(val, `${String(key)}.${k}`) : val;
      }
      base.on = true;
      (sim as unknown as Record<string, unknown>)[key] = base;
    };
    if (a.tran !== undefined) {
      if (isOff(a.tran)) sim.tran = false;
      else {
        sim.tran = true;
        const o = typeof a.tran === "object" ? a.tran : {};
        if (o.stop !== undefined) sim.stop = num(o.stop, "tran.stop");
        if (o.step !== undefined) sim.step = num(o.step, "tran.step");
        else if (o.stop !== undefined) sim.step = sim.stop / 1000;
        if (o.uic !== undefined) sim.uic = !!o.uic;
        if (o.rampSupplies !== undefined) {
          const t = num(o.rampSupplies, "tran.rampSupplies");
          if (!(t >= 0)) throw new ToolError("tran.rampSupplies is the supplies' rise time in seconds: give 0 (off) or more.");
          if (t > 0) sim.rampSupplies = t;
          else delete sim.rampSupplies;
        }
        if (o.maxStep !== undefined) sim.options = { ...(sim.options ?? {}), maxStep: num(o.maxStep, "tran.maxStep") };
      }
    }
    if (a.op !== undefined) sim.op = !!a.op;
    merge("dc", a.dc, defs.dc, ["start", "stop", "step"]);
    merge("ac", a.ac, defs.ac, ["start", "stop", "points"]);
    merge("noise", a.noise, defs.noise, ["start", "stop", "points"]);
    merge("stb", a.stb, defs.stb, ["start", "stop", "points"]);
    merge("sp", a.sp, defs.sp, ["start", "stop", "points"]);
    merge("hb", a.hb, defs.hb, ["f1", "f2", "harmonics"]);
    merge("pz", a.pz, defs.pz, []);
    merge("tranNoise", a.tranNoise, defs.tranNoise, ["density", "fmax"]);
    merge("pnoise", a.pnoise, defs.pnoise, ["settle", "scale", "fmax", "extraDensity"]);
    merge("loadPull", a.loadPull, defs.loadPull, ["f0", "magMax", "rings", "spokes"]);
    if (a.pnoise && typeof a.pnoise === "object" && !isOff(a.pnoise) && !a.tran) sim.tran = true;
    if (a.loadPull && typeof a.loadPull === "object" && !isOff(a.loadPull) && !a.tran) sim.tran = true;
    merge("sweep", a.sweep, () => defaultSweep(t.pdk), ["start", "stop", "count"]);
    // The outer sweep of a nested sweep: on unless it says otherwise, its numbers read as numbers.
    if (sim.sweep?.second && typeof a.sweep === "object" && a.sweep && "second" in (a.sweep as object)) {
      const o = sim.sweep.second as unknown as Record<string, unknown>;
      if (isOff(o)) sim.sweep.second = { ...sim.sweep.second, on: false };
      else {
        for (const k of ["start", "stop", "count"]) if (o[k] !== undefined) o[k] = num(o[k], `sweep.second.${k}`);
        sim.sweep.second = { target: "temp", start: defaultSweep(t.pdk).start, stop: defaultSweep(t.pdk).stop, count: 3, scale: "lin", ...(o as object), on: o.on !== false } as NonNullable<NonNullable<SimSettings["sweep"]>["second"]>;
      }
    }
    if (a.mc && typeof a.mc === "object" && (a.mc as { mode?: unknown }).mode !== undefined) {
      const mode = (a.mc as { mode?: unknown }).mode;
      if (!MONTE_CARLO_MODES.includes(mode as MonteCarloMode)) throw new ToolError(`mc.mode must be one of ${MONTE_CARLO_MODES.join(", ")}.`);
      if (!monteCarloMode(t.pdk, mode as MonteCarloMode)) throw new ToolError(`${t.pdk.manifest.name} has no statistical models for mc.mode "${String(mode)}". Modes: ${monteCarloModes(t.pdk).join(", ") || "none"}.`);
    }
    merge("mc", a.mc, () => defaultMc(), ["runs", "seed"]);
    if (a.engine !== undefined) {
      if (!SIMULATOR_ENGINES.includes(a.engine)) throw new ToolError(`engine must be one of ${SIMULATOR_ENGINES.join(", ")}.`);
      sim.engine = a.engine;
    }
    if (a.temp !== undefined) sim.temperature = num(a.temp, "temp");
    // Initial conditions and node hints, as Simulate → Advanced sets them: the list given replaces
    // the cell's, an empty one clears it. Each net must be one of the drawing's.
    for (const key of ["ic", "nodeset"] as const) {
      const list = a[key] as { net: string; value: unknown }[] | undefined;
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new ToolError(`${key} is a list of {net, value}; give [] to clear it.`);
      const conn = connectivity(cell, t.env);
      const hints = list.map((x, k) => {
        const net = cleanNetName(String(x?.net ?? ""));
        if (!conn.byName.has(net)) throw new ToolError(`${key}[${k}]: no net called "${x?.net}". Nets: ${conn.nets.map((n) => n.name).slice(0, 40).join(", ")}.`);
        return { net, value: num(x?.value, `${key}[${k}].value`) };
      });
      if (hints.length) sim[key] = hints;
      else delete sim[key];
    }
    // A source named as the drawing shows it: the supply by its net ("vdd") or label ("CORE supply").
    const named = (choices: ReturnType<typeof sourceChoices>, raw: string | undefined) => (raw && raw !== "temp" ? (resolveSourceChoice(choices, t.pdk, raw) ?? raw) : raw);
    const sources = sourceChoices(cell, t.pdk), inputs = inputChoices(cell, t.pdk);
    if (sim.dc) {
      sim.dc.source = named(sources, sim.dc.source)!;
      if (sim.dc.second) sim.dc.second.source = named(sources, sim.dc.second.source)!;
    }
    if (sim.ac) sim.ac.input = named(inputs, sim.ac.input)!;
    if (sim.noise) sim.noise.input = named(inputs, sim.noise.input)!;
    if (sim.tranNoise) sim.tranNoise.source = named(sources, sim.tranNoise.source)!;
    let project = replaceCell(t.project, keepActive({ ...cell, sim }, base));
    if (a.corner !== undefined) {
      if (!t.pdk.simulator.ngspice.corners[a.corner]) throw new ToolError(`No corner "${a.corner}". Corners: ${Object.keys(t.pdk.simulator.ngspice.corners).join(", ")}.`);
      project = { ...project, corner: a.corner };
    }
    t.save(project);
    // Saved as given, as the app keeps a draft; what a run would refuse is said now, with the fix.
    const problems = simProblems({ ...cell, sim }, t.pdk, project.params).map((p) => p.message);
    return { json: { cell: cell.name, ...testbenchInfo(cell), enabled: enabledAnalyses(sim), corner: project.corner, engine: sim.engine ?? "ngspice", sim, ...(problems.length ? { problems } : {}) } };
  }),
  defTool("set_specs", (server, a) => {
    const t = target(server, a);
    const base = cellArg(t.project, a.cell);
    const cell = cellOnTestbench(base, a.testbench, true);
    const specs = structuredClone(cell.specs ?? { measurements: [], matrix: {} });
    const lower = (s: string) => s.trim().toLowerCase();
    for (const name of (a.remove ?? []) as string[]) {
      // A name with no spec (a typo) would otherwise read as removed.
      if (!specs.measurements.some((m) => lower(m.name) === lower(String(name)))) throw new ToolError(`No spec called "${name}" on ${cell.name}${specs.measurements.length ? `: its specs are ${specs.measurements.map((m) => m.name).join(", ")}` : ": it has none"}. Nothing was changed.`);
      specs.measurements = specs.measurements.filter((m) => lower(m.name) !== lower(String(name)));
    }
    const numeric = ["at", "from", "to", "min", "max", "target", "nth"];
    for (const u of (a.upsert ?? []) as Record<string, unknown>[]) {
      const name = String(u.name ?? "").trim();
      if (!name) throw new ToolError("Every spec needs a name.");
      const fields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(u)) {
        if (k === "id") continue;
        if (v === null) fields[k] = undefined;
        else fields[k] = numeric.includes(k) ? num(v, `${name}.${k}`) : v;
      }
      const i = specs.measurements.findIndex((m) => lower(m.name) === lower(name));
      const m = (i >= 0 ? { ...specs.measurements[i], ...fields } : { id: uid("m"), ...fields, name }) as Measurement;
      if (!m.analysis || !m.kind) throw new ToolError(`New spec "${name}" needs analysis and kind.`);
      // Refused here, not at the run: nothing is changed and the reply says what to use.
      const problem = measurementProblem(m);
      if (problem) throw new ToolError(`Spec "${name}": ${problem} Nothing was changed.`);
      if (i >= 0) specs.measurements[i] = JSON.parse(JSON.stringify(m));
      else specs.measurements.push(JSON.parse(JSON.stringify(m)));
    }
    if (a.matrix && typeof a.matrix === "object") specs.matrix = { ...specs.matrix, ...(a.matrix as SpecMatrix) };
    t.save(replaceCell(t.project, keepActive({ ...cell, specs }, base)));
    return { json: { cell: cell.name, ...testbenchInfo(cell), specs: specs.measurements.map(({ id: _id, ...m }) => ({ name: m.name, ...m })), matrix: specs.matrix } };
  }),
];
