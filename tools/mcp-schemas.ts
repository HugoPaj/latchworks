// Tool metadata and strict JSON Schemas for tools/mcp-server.ts.
// Every property declares an explicit single JSON Schema `type` (no untyped objects or
// multi-type arrays) so strict OpenAI/Gemini tool callers accept every tool without warnings.

import { SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { SIMULATOR_ENGINES } from "../core/simulators.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";

export interface ToolSchemaMeta {
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const S = {
  str: (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra }),
  num: (description: string) => ({ type: "number", description }),
  bool: (description: string) => ({ type: "boolean", description }),
  arr: (items: Record<string, unknown>, description: string) => ({ type: "array", items, description }),
  obj: (properties: Record<string, unknown>, required: string[] = [], description?: string, extra: Record<string, unknown> = {}) => ({
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    ...(description ? { description } : {}),
    additionalProperties: true,
    ...extra,
  }),
  map: (valueType: "string" | "number", description: string) => ({
    type: "object",
    additionalProperties: { type: valueType },
    description,
  }),
};

const CELL = S.str("Cell name (default: the first cell).");
const EXPERIMENT = S.str("Work on this experiment branch instead of the live project (see the experiment tool).");
const TESTBENCH = S.str("Named testbench of the cell (default: the active testbench).");
const FREQ_SCALE = S.str("Frequency scale.", { enum: ["dec", "oct", "lin"] });

const MATRIX_SCHEMA = S.obj(
  {
    corners: S.arr(S.str("Corner id."), "Corner ids (default: all PDK corners)."),
    temperatures: S.arr(S.num("Temperature in °C."), "Temperatures in °C."),
    supplies: S.arr(S.str("Supply level.", { enum: ["min", "nom", "max"] }), "Supply levels."),
    sweep: S.bool("Also step through the cell's parameter sweep at each condition."),
    mc: S.num("Monte Carlo runs per condition (0 to disable)."),
  },
  [],
  "PVT matrix: corners, temperatures, supplies, sweep, mc.",
);

export const TOOL_SCHEMAS: Record<string, ToolSchemaMeta> = {
  list_pdks: {
    title: "List PDKs",
    description: "Lists the installed process design kits (bundled and custom) with node, supplies, corners, device counts by kind and tapeout options.",
    inputSchema: S.obj({}),
  },
  get_pdk_devices: {
    title: "PDK devices",
    description: "Devices of a PDK with pins, parameter bounds (default/min/max/step/choices: only the values on offer, a fixed foundry cell's one size; withheld values with why), voltage ratings and supply domain, signoff {ready, note}: whether the foundry decks pass on the device and why not (or how a ready one is checked), and orientation: present when the device's foundry cell may not be turned 90° in the layout, with why (mirror it or turn it 180° instead); plus corners, supplies and temperature range. Filter with kind (nmos, pmos, resistor, capacitor, diode, npn, pnp).",
    inputSchema: S.obj({ pdk: S.str("PDK id (default: the project's)."), kind: S.str("Only devices of this kind.") }),
  },
  describe_circuit: {
    title: "Describe circuit",
    description: "Token-efficient digest of a cell: PDK, variables, ports, every device with params and pin→net map, detected analog motifs (current mirrors, diff pairs, cascodes, inverters, feedback loops), enabled analyses, specs, design-check issues and — after run_sim / run_analog_lint — the operating-point region table and SOA findings. Start every task with this.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, format: S.str("text (default), json or both.", { enum: ["text", "json", "both"] }) }),
  },
  render_view_svg: {
    title: "Render view as SVG",
    description: "Renders a view as crisp SVG for visual inspection: view=schematic (with OP region/Id badges and SOA rings after a run), plot (signals from the last run_sim; plot=tran|ac|dc|noise|stb|sp|hb, xLog, yDb, phase) or layout (from generate_and_verify_layout, with DRC markers and optional ratsnest).",
    inputSchema: S.obj(
      {
        view: S.str("schematic | plot | layout", { enum: ["schematic", "plot", "layout"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        signals: S.arr(S.str("Signal name."), "Plot: signals such as out, v(out), i(vsupply_core)."),
        plot: S.str("Plot: which analysis (tran, ac, dc, noise, stb, sp, hb)."),
        xLog: S.bool("Plot: log x axis."),
        yDb: S.bool("Plot: magnitude in dB."),
        phase: S.bool("Plot: add a phase panel (AC/STB)."),
        ratsnest: S.bool("Layout: draw unrouted flylines."),
        highlight: S.arr(S.str("Device or net name."), "Schematic: devices or nets to highlight."),
        theme: S.str("dark (default) or light.", { enum: ["dark", "light"] }),
        width: S.num("Width in pixels."),
        as: S.str("text (default: the SVG source), image (base64 image/svg+xml) or both.", { enum: ["text", "image", "both"] }),
      },
      ["view"],
    ),
  },
  patch_schematic: {
    title: "Patch schematic",
    description: [
      "Semantic, netlist-first schematic editing: never give coordinates. Ops run in order; parts are auto-placed on free grid spots, wired with stubs + net labels (nets named 0/gnd become ground, vdd/vdd_<supply> become supply symbols), beautified and design-checked. Atomic by default: if the patch adds new check errors nothing changes.",
      'Ops: {op:"add_device", name?, device:"nmos"|"pmos"|<pdk id>, params:{w,l,nf,m} (µm), connections:{d:"out",g:"in",s:"0",b:"0"}} · {op:"add_part", kind:"res|cap|ind|vsource|isource|vdd|gnd|pin|label|iprobe|port|opamp|verilog|block", name?, props:{value:"10k"|dc:1.8|"vdd"|ac:1|pulse:{v1,v2,period,...}|sine:{...}|dir:"in|out|inout|power|ground"|cell:"child"}, connections:{p:"out",n:"0"}} · {op:"remove_part", name} · {op:"set_params", name, params:{w:2,l:0.5}|{value:"2p"}|{dc:0.9,ac:1}|{offChip:true} (offChip: a testbench part, such as a load, that the chip does not need)} · {op:"set_vars", vars:{wn:"2"}, scope:"cell"|"project"} · {op:"connect", net:"out", pins:["M1.d","M2.d"]} (moves those pins onto the net) · {op:"rename_net", from, to} · {op:"insert_template", templateId, cellName?, mode:"new_cell"|"replace"}.',
      `Templates: ${STARTER_TEMPLATES.map((x) => x.id).join(", ")}. Pin names: d/g/s/b (MOS), p/n (two-terminal, also +/-), inp/inn/out (opamp).`,
    ].join("\n"),
    inputSchema: S.obj(
      {
        cell: S.str("Cell to edit; created (empty) when it does not exist."),
        experiment: EXPERIMENT,
        ops: S.arr(
          S.obj(
            {
              op: S.str("Operation kind.", {
                enum: ["add_device", "add_part", "remove_part", "set_params", "set_vars", "connect", "rename_net", "insert_template"],
              }),
              name: S.str("Part name (e.g. M1, R1, VIN)."),
              device: S.str("add_device: role (nmos, pmos, ...) or PDK device id."),
              kind: S.str("add_part: part kind (res, cap, ind, vsource, isource, vdd, gnd, pin, label, iprobe, port, opamp, verilog, block)."),
              params: S.obj(
                {
                  w: S.num("MOS width in µm (SI strings also accepted)."),
                  l: S.num("MOS length in µm."),
                  nf: S.num("Number of fingers."),
                  m: S.num("Multiplier."),
                  value: S.str("Passive value (e.g. '10k', '2p')."),
                  dc: S.num("Source DC value."),
                  ac: S.num("Source AC magnitude."),
                  offChip: S.bool("Testbench-only part not on the chip."),
                },
                [],
                "Device or part parameters.",
              ),
              props: S.obj(
                {
                  value: S.str("Passive or source value."),
                  dc: S.num("DC value."),
                  ac: S.num("AC magnitude."),
                  dir: S.str("Pin direction.", { enum: ["in", "out", "inout", "power", "ground"] }),
                  cell: S.str("Block child cell name."),
                },
                [],
                "Properties for add_part.",
              ),
              connections: S.map("string", "Pin-to-net map, e.g. {d:'out',g:'in',s:'0',b:'0'}."),
              vars: S.map("string", "set_vars: variable name -> value or expression."),
              scope: S.str("set_vars scope.", { enum: ["cell", "project"] }),
              net: S.str("connect: net name."),
              pins: S.arr(S.str("Pin ref like M1.d."), "connect: pins to move onto net."),
              from: S.str("rename_net: old net name."),
              to: S.str("rename_net: new net name."),
              templateId: S.str("insert_template: starter template id."),
              cellName: S.str("insert_template: target cell name."),
              mode: S.str("insert_template mode.", { enum: ["new_cell", "replace"] }),
            },
            ["op"],
          ),
          "Operations, applied in order.",
        ),
        atomic: S.bool("Roll everything back on new check errors or failed ops (default true)."),
        allowErrors: S.bool("Keep the patch even if it adds check errors (default false)."),
        beautifyAll: S.bool("Also tidy wires the patch did not touch: snap, merge colinear segments, align labels on the whole sheet (default false; it can rewrite every wire, which makes large diffs)."),
      },
      ["ops"],
    ),
  },
  set_analyses: {
    title: "Set analyses",
    description: "Configures simulation of a cell. Give an object to turn an analysis on (merged with defaults), or pass {on:false} / false to turn it off. tran:{stop,step,uic?} · op:true · dc:{source,start,stop,step} · ac:{input,start,stop,points} · noise:{output,input,start,stop} · stb:{probe} · sp:{start,stop} · hb:{f1,f2?,harmonics} (harmonic balance, Xyce) · pz:{input,output,transfer:'vol'|'cur'} (poles and zeros, ngspice; runs alone) · tranNoise:{source,density,fmax} (white noise on a DC source during tran, ngspice) · sweep:{target:'temp'|'V1'|'M1.w'|'var:x',start,stop,count,scale} · mc:{runs,seed} · engine:ngspice|xyce|vacask · temp (°C) · corner (project-wide).",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      tran: S.obj({ on: S.bool("Set false to disable (default true)."), stop: S.num("Stop time (s)."), step: S.num("Time step (s)."), uic: S.bool("Use initial conditions (.ic)."), maxStep: S.num("Max time step (s).") }, [], "Transient analysis settings."),
      op: S.bool("Operating point."),
      dc: S.obj({ on: S.bool("Set false to disable (default true)."), source: S.str("Source name or 'temp'."), start: S.num("Start value."), stop: S.num("Stop value."), step: S.num("Step size.") }, [], "DC sweep settings."),
      ac: S.obj({ on: S.bool("Set false to disable (default true)."), input: S.str("AC input source."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points per decade/octave or total.") }, [], "AC analysis settings."),
      noise: S.obj({ on: S.bool("Set false to disable (default true)."), output: S.str("Output net."), input: S.str("Input source."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "Noise analysis settings."),
      stb: S.obj({ on: S.bool("Set false to disable (default true)."), probe: S.str("iprobe part name."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "Loop stability (Tian) settings."),
      sp: S.obj({ on: S.bool("Set false to disable (default true)."), doNoise: S.bool("Compute RF noise figure."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "S-parameter analysis settings."),
      hb: S.obj({ on: S.bool("Set false to disable (default true)."), f1: S.num("Fundamental tone frequency (Hz)."), f2: S.num("Optional second tone frequency (Hz)."), harmonics: S.num("Number of harmonics (default 7).") }, [], "Harmonic balance settings (Xyce)."),
      pz: S.obj({ on: S.bool("Set false to disable (default true)."), input: S.str("Input net."), output: S.str("Output net."), transfer: S.str("Transfer type.", { enum: ["vol", "cur"] }) }, [], "Pole-zero analysis settings (ngspice)."),
      tranNoise: S.obj({ on: S.bool("Set false to disable (default true)."), source: S.str("DC source name."), density: S.num("Noise density (V/√Hz or A/√Hz)."), fmax: S.num("Max noise frequency (Hz).") }, [], "Transient noise settings (ngspice)."),
      sweep: S.obj({ on: S.bool("Set false to disable (default true)."), target: S.str("Sweep target: 'temp', source name, 'M1.w', or 'var:name'."), start: S.num("Start value."), stop: S.num("Stop value."), count: S.num("Point count."), scale: S.str("Sweep scale.", { enum: ["lin", "log"] }) }, [], "Parameter sweep settings."),
      mc: S.obj({ on: S.bool("Set false to disable (default true)."), runs: S.num("Monte Carlo runs."), seed: S.num("Random seed.") }, [], "Monte Carlo settings."),
      engine: S.str("Simulator engine.", { enum: [...SIMULATOR_ENGINES] }),
      temp: S.num("Temperature in °C."),
      corner: S.str("Process corner for the whole project."),
    }),
  },
  set_specs: {
    title: "Set specs",
    description: "Adds, updates or removes named spec measurements (by name) and the PVT matrix. Measurement fields: name, analysis (tran|dc|ac|noise|op|stb|sp|hb), kind (min max pkpk mean rms value cross freq period duty rise fall delay settle overshoot slew thd snr sndr sfdr enob current power op gain bandwidth ugf pm gm gain_at phase_at noise noise_at sp_k sp_nf hb_fund hb_thd hb_conv expr), signal (net, or source for current/power), reference, at, from, to, edge, expr (over other specs by lower_snake name and vmin(x) vmax(x) avg(x) rms(x) final(x) at(x,t)), unit, min, max, target. matrix: {corners, temperatures, supplies:[min,nom,max], mc, sweep}.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      upsert: S.arr(
        S.obj(
          {
            name: S.str("Spec name."),
            analysis: S.str("Analysis name.", { enum: ["tran", "dc", "ac", "noise", "op", "stb", "sp", "hb"] }),
            kind: S.str("Measurement kind (op, min, max, gain, ugf, pm, bandwidth, hb_fund, hb_thd, hb_conv, expr, ...)."),
            signal: S.str("Signal net or source name."),
            reference: S.str("Reference signal (for delay or hb_conv)."),
            at: S.num("Target x value, crossing level, or settling tolerance %."),
            from: S.num("Window start."),
            to: S.num("Window end."),
            edge: S.str("Edge direction.", { enum: ["rise", "fall", "either"] }),
            refEdge: S.str("Reference edge direction.", { enum: ["rise", "fall", "either"] }),
            nth: S.num("Edge occurrence index (1-based)."),
            expr: S.str("Calculator expression (for kind='expr')."),
            unit: S.str("Unit string (for kind='expr')."),
            min: S.num("Lower spec limit."),
            max: S.num("Upper spec limit."),
            target: S.num("Target value."),
          },
          ["name"],
        ),
        "Measurements to add or update (matched by name).",
      ),
      remove: S.arr(S.str("Spec name."), "Names of measurements to delete."),
      matrix: MATRIX_SCHEMA,
    }),
  },
  run_sim: {
    title: "Run simulation",
    description: "Runs the cell's enabled analyses on ngspice (or xyce/vacask) and returns compact results: spec measurements, custom measures ('=vmax(out)-vmin(out)', 'tran: tr = rise' style strings), per-signal stats (min/max/final, or gain/bandwidth/UGF/PM for AC), supply currents, the DC operating-point table with regions, and warnings. Never returns raw waveforms; use render_view_svg view=plot to look at them.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      testbench: TESTBENCH,
      corner: S.str("Process corner (default: the project's)."),
      engine: S.str("Simulator engine.", { enum: [...SIMULATOR_ENGINES] }),
      temperature: S.num("°C."),
      measures: S.arr(S.str("Extra measurement expression such as '=vmax(out)-vmin(out)' or 'tran: tr = rise(out)'."), "Extra measurements for this run only."),
      signals: S.arr(S.str("Signal name."), "Signals to summarize (nets such as out, or vectors such as i(vsupply_core))."),
      op: S.bool("Also compute the DC operating point (default true)."),
    }),
  },
  run_specs_matrix: {
    title: "Run spec matrix",
    description: "Verifies every spec with limits across the PVT matrix (corners × temperatures × supplies, plus Monte Carlo runs and sweeps). Returns the verdict, per-spec min/typ/max, worst corner, pass/fail counts, Cpk and yield %.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      testbench: TESTBENCH,
      matrix: MATRIX_SCHEMA,
      maxRuns: S.num("Refuse matrices larger than this (default 300)."),
    }),
  },
  size_with_gmid: {
    title: "gm/ID sizing",
    description: "Sizes a MOSFET from a gm/ID target with live 2-pass ngspice characterization (re-characterizes at the found width). Give gmId (5–25 /V: ~5-8 strong inversion/fast, 10-15 moderate, 18+ weak/efficient) and the drain current id (A) or gm (S). Returns W, L, m, Vgs, Vov, gm, ro, intrinsic gain, fT; applyTo writes W/L/m onto parts.",
    inputSchema: S.obj(
      {
        device: S.str("nmos, pmos or a PDK device id."),
        gmId: S.num("Target gm/ID in 1/V."),
        id: S.num("Drain current in A (e.g. 20e-6; SI strings like '20u' also accepted)."),
        gm: S.num("Transconductance in S, instead of id."),
        l: S.num("Channel length in µm (default the minimum)."),
        vds: S.num("|VDS| in V (default half supply)."),
        corner: S.str("Process corner."),
        applyTo: S.arr(S.str("Part name."), "Part names to apply the sizing to."),
        cell: CELL,
        experiment: EXPERIMENT,
      },
      ["device", "gmId"],
    ),
  },
  optimize_circuit: {
    title: "Optimize circuit",
    description: "Closed-loop optimizer (Nelder–Mead / Powell / hybrid LHS + local) with live simulation of the cell: tunes device parameters ('M1.w', 'RL.value', 'V1.dc') or design variables ('var:ibias') within bounds to satisfy spec limits (defaults to every spec with limits), optionally across corners (worst case). Applies the best point unless apply=false.",
    inputSchema: S.obj(
      {
        cell: CELL,
        experiment: EXPERIMENT,
        params: S.arr(
          S.obj(
            {
              target: S.str("M1.w, R1.value, V1.dc or var:name"),
              min: S.num("Lower bound"),
              max: S.num("Upper bound"),
              initial: S.num("Start (default: current)"),
              scale: S.str("Search scale.", { enum: ["linear", "log"] }),
              step: S.num("Grid step"),
            },
            ["target", "min", "max"],
          ),
          "Parameters to tune.",
        ),
        constraints: S.arr(S.obj({ name: S.str("Spec name"), min: S.num("min"), max: S.num("max"), weight: S.num("weight") }, ["name"]), "Default: every spec with limits."),
        objective: S.obj({ kind: S.str("Objective kind.", { enum: ["max-margin", "min-value", "max-value", "feasibility"] }), targetMetric: S.str("Spec to minimize/maximize") }),
        method: S.str("Optimizer method (default hybrid).", { enum: ["nelder-mead", "powell", "hybrid"] }),
        maxEvals: S.num("Simulations allowed (default 40)."),
        seed: S.num("Random seed."),
        corners: S.arr(S.str("Corner id."), "Corners to optimize worst-case over (default: the project corner)."),
        apply: S.bool("Write the best values into the cell (default true)."),
      },
      ["params"],
    ),
  },
  analyze_sensitivity_and_noise: {
    title: "Sensitivity & noise",
    description: "Tornado sensitivity of spec metrics to device parameters / variables (±deltaPct central differences with live simulation; default: W and L of every MOSFET, at most 8) and/or a per-device noise breakdown (noise:{output, input, band:[f1,f2]}) from ngspice's own per-generator noise, with shares summing to 100 %.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      params: S.arr(S.str("Target such as M1.w, RL.value, V1.dc or var:ib."), "Targets such as M1.w, RL.value, var:ib."),
      metrics: S.arr(S.str("Spec name."), "Spec names to rank (default: all specs)."),
      deltaPct: S.num("Perturbation in % (default 5)."),
      sensitivity: S.bool("Run the sensitivity sweep (default true when the cell has specs)."),
      noise: S.obj({ output: S.str("Output net"), input: S.str("Input source name"), band: S.arr(S.num("Frequency in Hz."), "[f1, f2] Hz"), points: S.num("Points per decade") }, [], "Per-device noise breakdown."),
    }),
  },
  run_analog_lint: {
    title: "Analog lint",
    description: "Analog design linter: gate-oxide / VDS SOA overstress (DC and transient, against PDK ratings), mirror and diff-pair matching (W/L/fingers/ratios), bulk connections, floating gates / startup, and electromigration and static IR drop of the supply nets (resistor mesh of the drawn metal, operating-point currents) on the generated layout. Uses the last run_sim results, or runs an operating point first.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      rerun: S.bool("Run a fresh simulation (OP + enabled analyses) first."),
      layout: S.bool("Include EM and IR-drop checks on the cached layout (default true when one exists)."),
    }),
  },
  generate_and_verify_layout: {
    title: "Layout + DRC/LVS/PEX",
    description: "Schematic → PCell layout on the PDK's real mask layers and rules (optional common-centroid/interdigitated matched pairs, dummies, guard rings) → DRC → LVS → parasitic extraction (per-net R/C, from the PDK package's numbers). LVS verdict \"incomplete\" means the laid-out devices match but parts inside the cell (ideal R, C, L, op-amps) have no layout: lvs.noLayout lists them with the fix (use a PDK device, or set the part off-chip with patch_schematic if it is testbench). signoff=true also runs the foundry decks in Magic/KLayout/Netgen. With simulate=true also runs the specs pre- and post-layout (backAnnotate PEX netlist in place of devices and blocks) and reports the deltas.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      matchPairs: S.str("Pair matching style: 'common-centroid', 'interdigitated', or 'none' (default: off).", { enum: ["common-centroid", "interdigitated", "none"] }),
      guardRings: S.bool("Guard rings around devices."),
      addDummies: S.bool("Dummy poly fingers."),
      ports: S.arr(S.str("Net name."), "Pin nets (default: cell pins, supplies and nets that reach sources). The supply and ground nets the devices use are always pins too."),
      pex: S.bool("Extract parasitics (default true)."),
      simulate: S.bool("Pre- vs post-layout spec comparison (default false)."),
      signoff: S.bool("Also run the PDK's own foundry decks (Magic DRC, KLayout DRC, Netgen or KLayout LVS, whichever the PDK ships) when those programs are installed (default false)."),
      save: S.bool("Store the generated layout as the cell's layout in the project (default false)."),
    }),
  },
  rank_parasitic_nets: {
    title: "Rank parasitic nets",
    description: "Ranks laid-out nets by how much each net's extracted parasitics alone move the cell's specs (runs one simulation per candidate net, largest capacitance first). Uses the cached layout or generates one from the schematic.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      limit: S.num("Maximum number of highest-capacitance nets to evaluate (default 6)."),
      matchPairs: S.str("Pair matching style if generating layout.", { enum: ["common-centroid", "interdigitated", "none"] }),
      guardRings: S.bool("Guard rings if generating layout."),
      addDummies: S.bool("Dummy poly fingers if generating layout."),
    }),
  },
  edit_layout: {
    title: "Edit layout",
    description: "Interactive edits on the cached layout (µm units): move {device, dx, dy} · rotate {device, turns} · flip {device, axis:x|y} · route {net, layer:MET1|MET2|MET3|POLY, points:[{x,y}...], startLayer?, endLayer?} · delete_net_routes {net} · ratsnest (list unrouted connections). Returns DRC and LVS after the edit. Note: edits stay in this server's in-memory session cache (used by render_view_svg, export_design, and build_tapeout_bundle) and are not saved to project files; calling generate_and_verify_layout again regenerates from the schematic and overwrites them.",
    inputSchema: S.obj(
      {
        op: S.str("Layout edit operation.", { enum: ["move", "rotate", "flip", "route", "delete_net_routes", "ratsnest"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        device: S.str("Device id (M1)."),
        dx: S.num("µm"),
        dy: S.num("µm"),
        turns: S.num("1, 2 or 3 quarter turns"),
        axis: S.str("Flip axis.", { enum: ["x", "y"] }),
        net: S.str("Net name."),
        layer: S.str("Routing layer (e.g. MET1, MET2, MET3, POLY)."),
        points: S.arr(S.obj({ x: S.num("µm"), y: S.num("µm") }, ["x", "y"]), "Route vertices in µm"),
        startLayer: S.str("Via from layer."),
        endLayer: S.str("Via to layer."),
        width: S.num("Route width µm"),
        save: S.bool("Store the edited layout as the cell's layout in the project (default false)."),
      },
      ["op"],
    ),
  },
  check_density: {
    title: "Density and antenna",
    description: "Layer density of the cell's layout (the session layout from generate_and_verify_layout / edit_layout / add_fill, or a fresh one) against the PDK package's limits, per layer and per window, each finding with its fix. dieUm treats the cell as a die of that side (density limits apply to the whole chip). decks=true also runs the foundry's antenna and density decks (KLayout or Magic) when they are installed.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      dieUm: S.num("Check a square die of this side in µm around the cell (default: the cell's own area)."),
      decks: S.bool("Also run the foundry's antenna and density decks (default false)."),
    }),
  },
  add_fill: {
    title: "Dummy fill",
    description: "Adds dummy fill to the cell's session layout until every layer meets its density limits (squares on the foundry's fill layers, kept clear of the drawn shapes; extraction and LVS ignore them), or removes it (remove=true). Returns the density after, notes for layers fill could not bring into their limits, and the built-in DRC and LVS. The fill stays in the server's session layout, like edit_layout edits.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      dieUm: S.num("Fill a square die of this side in µm around the cell (default: the cell's own area)."),
      layers: S.arr(S.str("Layer, e.g. MET1, POLY, TOPMETAL1."), "Only these layers (default: every layer the PDK describes fill for)."),
      remove: S.bool("Remove the dummy fill instead (on the given layers, or all)."),
      save: S.bool("Store the resulting layout as the cell's layout in the project (default false)."),
    }),
  },
  pad_ring: {
    title: "Pad ring and seal ring",
    description: "Chip finishing around a cell's layout: op=plan lists the package's pad kinds, a suggested pad per core port and the core's supply/ground pads, and says why a PDK cannot have a pad ring or seal ring; op=generate places the foundry's I/O pads, corners and fillers (closing the ring by abutment), wires each core pin to its pad, draws the seal ring and returns built-in DRC, LVS (with the ring check) and, with check=<deck>, the foundry deck's result; op=remove puts the core back. The chip becomes this server's session layout (export_design, build_tapeout_bundle, check_density use it); save=true also stores it as the cell's layout in the project.",
    inputSchema: S.obj(
      {
        op: S.str("Operation.", { enum: ["plan", "generate", "remove"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        pads: S.arr(
          S.obj({ side: S.str("Die side.", { enum: ["S", "E", "N", "W"] }), kind: S.str("Pad kind of the package (op=plan lists them)."), net: S.str("Core net on the pad (signal pads)."), nets: S.map("string", "Other core pins of the pad -> core net (an output pad's enable).") }, ["side", "kind"]),
          "Pads, in order along each side (left to right on S and N, bottom to top on E and W). Default: the suggested plan.",
        ),
        dieWidthUm: S.num("Die width in µm (default: the smallest die that holds the core and the pads)."),
        dieHeightUm: S.num("Die height in µm (default: as small as fits)."),
        supply: S.str("The core's supply net (default: guessed from its ports)."),
        ground: S.str("The core's ground net (default: guessed from its ports)."),
        sealRing: S.bool("Draw the seal ring (default true when the package describes one)."),
        check: S.str("Also run this foundry sign-off deck on the chip (drc-klayout, drc-magic, lvs-klayout, ...)."),
        save: S.bool("Store the chip (or, for op=remove, the core) as the cell's layout in the project."),
      },
      ["op"],
    ),
  },
  run_digital_flow: {
    title: "Digital flow",
    description: "Verilog RTL → synthesis to standard cells → placement and routing → GDSII with area, timing (critical path, fmax) and power, plus the shuttle precheck (area, DRC, connectivity, pins, power, GDS). Uses the shuttle's example design when no verilog is given (or a cell's verilog part).",
    inputSchema: S.obj({
      verilog: S.str("Verilog source."),
      cell: S.str("Take the Verilog from this cell's verilog part."),
      shuttle: S.str(`Shuttle template: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}`),
      clockHz: S.num("Clock for power and timing."),
      writeGds: S.bool("Write the GDS to the output folder."),
    }),
  },
  build_tapeout_bundle: {
    title: "Tapeout bundle",
    description: "Generates the tapeout bundle for a cell: GDSII, LEF, Liberty .lib, SPICE (+ PEX), CACE YAML from specs, datasheet (HTML/Markdown), SHA-256 manifest and the shuttle precheck, packed into one ZIP written to the output folder.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      shuttle: S.str(`Shuttle: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}`),
      outDir: S.str("Folder for the ZIP (must stay inside the project or configured --out folder; default: <project>/tapeout)."),
      author: S.str("Author."),
      description: S.str("Design description."),
    }),
  },
  export_design: {
    title: "Export design",
    description: "Exports a single format for a cell: spice (SPICE netlist), xschem (.sch/.sym), cace (cace.yaml + testbench .sch templates), gds (GDSII), oasis (OASIS), lef (LEF abstract), or lib (Liberty timing). Returns text content for text formats or writes files inside the project / configured --out folder.",
    inputSchema: S.obj(
      {
        format: S.str("Export format.", { enum: ["spice", "xschem", "cace", "gds", "oasis", "lef", "lib"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        outDir: S.str("Output folder (must stay inside the project or configured --out folder)."),
        writeFiles: S.bool("Write exported files to outDir (default false for text formats unless outDir is given, true for gds/oasis)."),
      },
      ["format"],
    ),
  },
  migrate_pdk: {
    title: "Migrate PDK",
    description: "Ports the whole project to another PDK (e.g. sky130 → ihp-sg13g2): maps devices by kind and voltage domain, rescales W/L and supply-relative voltages, maps corners and reports every change. mode=report (dry run, default), experiment (fork the migrated project as an experiment) or apply (replace the live project).",
    inputSchema: S.obj(
      {
        to: S.str("Target PDK id."),
        mode: S.str("Migration mode.", { enum: ["report", "experiment", "apply"] }),
        experimentName: S.str("Name for mode=experiment (default migrated_<pdk>)."),
        scaleVoltages: S.bool("Scale fixed voltages by the supply ratio (default true)."),
        keepWidths: S.bool("Keep widths instead of scaling with L (default false)."),
      },
      ["to"],
    ),
  },
  experiment: {
    title: "Experiments",
    description: "In-memory design branches for safe what-if exploration. action=fork {name, note?, from?} copies the live project (or another experiment); other tools take experiment:<name> to edit/simulate it. list · compare {name, cell?, simulate?} gives the structural diff vs live plus spec metric deltas (simulate=true runs both nominally) and a verdict · promote {name} makes it the live project · drop {name}.",
    inputSchema: S.obj(
      {
        action: S.str("Experiment action.", { enum: ["fork", "list", "compare", "promote", "drop"] }),
        name: S.str("Experiment name."),
        note: S.str("What is being tried."),
        from: S.str("Fork from this experiment instead of live."),
        cell: CELL,
        simulate: S.bool("compare: run nominal simulations of both (default true when the cell has specs)."),
      },
      ["action"],
    ),
  },
  diff_versions: {
    title: "Diff versions",
    description: "Structural schematic diff between two cells or versions: cellA/cellB of the live project, or the same cell in experimentA vs experimentB (either may be omitted for live). Reports added/removed/changed parts with field changes and rewired pins.",
    inputSchema: S.obj({
      cellA: S.str("Cell (A)."),
      cellB: S.str("Cell (B), default the same name."),
      experimentA: S.str("Experiment for A (default live)."),
      experimentB: S.str("Experiment for B (default live)."),
    }),
  },
  review_comments: {
    title: "Review comments",
    description: "The review comments people pinned to devices, nets and layout places (shown in the app's Comments panel and shared in a live session). action=list {cell?, all?} (open ones unless all=true) · add {cell, part? | net? | x,y (nm, layout), text} · reply {id, text} · resolve {id} · reopen {id}. Read them before changing a design someone is reviewing; reply to say what you changed.",
    inputSchema: S.obj(
      {
        action: S.str("Comment action.", { enum: ["list", "add", "reply", "resolve", "reopen"] }),
        cell: CELL,
        part: S.str("add: the part's name, e.g. M1."),
        net: S.str("add: a net name."),
        x: S.num("add: layout x in nm."),
        y: S.num("add: layout y in nm."),
        text: S.str("add / reply: the comment."),
        id: S.str("reply / resolve / reopen: the comment id."),
        all: S.bool("list: include resolved comments."),
      },
      ["action"],
    ),
  },
};
