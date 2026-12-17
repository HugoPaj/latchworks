// Tool metadata and strict JSON Schemas for tools/mcp-server.ts.
// Every property declares an explicit single JSON Schema `type` (no untyped objects or
// multi-type arrays) so strict OpenAI/Gemini tool callers accept every tool without warnings.

import { SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { SIMULATOR_ENGINES } from "../core/simulators.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";
import { PART_PROPS } from "../core/agent-ops.ts";

/** add_part's kinds and each kind's props, from the table the ops read (core/agent-ops.ts). */
const PART_KINDS = Object.keys(PART_PROPS).join(", ");
const KIND_PROPS = Object.entries(PART_PROPS).filter(([, v]) => v && v.length).map(([k, v]) => `${k}: ${v!.join(", ")}`).join("; ");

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
  /** A list of exactly `n` items (a box, a band): never made from one lone item. */
  tuple: (items: Record<string, unknown>, n: number, description: string) => ({ type: "array", items, minItems: n, maxItems: n, description }),
  obj: (properties: Record<string, unknown>, required: string[] = [], description?: string, extra: Record<string, unknown> = {}) => ({
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    ...(description ? { description } : {}),
    // Strict: a key the tool does not know is refused (see `unknownArgKeys`), so a typo fails
    // loudly instead of doing nothing.
    additionalProperties: false,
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
const TESTBENCH_EDIT = S.str("Named testbench to edit (default: the active one). A new name adds a testbench with a copy of the current analyses and no specs, so one cell can keep, say, a temperature sweep, a start-up transient and a PSRR run apart.");
const FREQ_SCALE = S.str("Frequency scale.", { enum: ["dec", "oct", "lin"] });

const MATRIX_SCHEMA = S.obj(
  {
    corners: S.arr(S.str("Corner id."), "Corner ids (default: all PDK corners)."),
    temperatures: S.arr(S.num("Temperature in °C."), "Temperatures in °C."),
    supplies: S.arr(S.str("Supply level.", { enum: ["min", "nom", "max"] }), "Supply levels."),
    sweep: S.bool("Also step through the cell's parameter sweep at each condition."),
    mc: S.num("Monte Carlo runs per condition (0 to disable)."),
    mcMode: S.str("What the Monte Carlo runs vary (default: the cell's Monte Carlo setting, else the PDK's default).", { enum: ["both", "mismatch", "process"] }),
  },
  [],
  "PVT matrix: corners, temperatures, supplies, sweep, mc, mcMode.",
);

const PT = S.obj({ x: S.num("µm"), y: S.num("µm") }, ["x", "y"], "A point in µm.");
const PTS = S.arr(S.obj({ x: S.num("µm"), y: S.num("µm") }, ["x", "y"]), "Points in µm (a Manhattan centre line).");
/** Boxes the tools read as [x1, y1, x2, y2] or {x1, y1, x2, y2} (`boxArg`), so an object passes the shape check. */
const BOX_OBJECTS = new WeakSet<object>();
const boxOrObject = <T extends object>(s: T): T => (BOX_OBJECTS.add(s), s);
/** Text the tool also reads in another shape (`macro: false`, a sensitivity knob as {target, deltaPct}): neither made text nor refused. */
const TOOL_READS = new WeakSet<object>();
const toolReads = <T extends object>(s: T): T => (TOOL_READS.add(s), s);
const BOX_UM = boxOrObject(S.tuple(S.num("µm"), 4, "Box in µm: [x1, y1, x2, y2]."));
const CONSTRAINT = S.obj(
  {
    kind: S.str("Constraint kind.", { enum: ["matched-group", "symmetry", "net", "device"] }),
    id: S.str("Id (MG1, SYM1, NET1, DEV1); given for update, chosen when left out."),
    devices: S.arr(S.str("Device name."), "matched-group: the devices laid out as one modgen."),
    pattern: S.str("matched-group: the modgen pattern.", { enum: ["common-centroid-1d", "common-centroid-2d", "interdigitated"] }),
    dummies: S.bool("matched-group / device: dummy fingers at the ends."),
    guardRing: S.bool("matched-group / device: a guard ring around it."),
    axis: S.str("symmetry: the mirror axis.", { enum: ["vertical", "horizontal"] }),
    pairs: S.arr(S.arr(S.str("Device name."), "Two devices mirrored about the axis."), "symmetry: device pairs."),
    selfSymmetric: S.arr(S.str("Device name."), "symmetry: devices centred on the axis."),
    net: S.str("net: the net."),
    role: S.str("net: its role.", { enum: ["diff-pair", "shielded", "supply", "clock"] }),
    partnerNet: S.str("net: the other net of a differential pair."),
    minWidthUm: S.num("net: every routed wire at least this wide (µm)."),
    shieldNet: S.str("net: the net its shields carry (usually ground)."),
    device: S.str("device: the device the override is for."),
    isolatedWell: S.bool("device: a well of its own (PMOS)."),
    orientation: S.str("device: orientation.", { enum: ["R0", "R90", "R180", "R270", "MX", "MY"] }),
    folds: S.num("device: rows (MOS) or legs (resistor)."),
    doubleGateContact: S.bool("device: RF MOS gate contacts at both ends of the fingers (about a quarter of the gate resistance)."),
  },
  // No field is required by itself: an update names the constraint by id and gives only what changes (the tool checks kind on add and replace).
  [],
  "A layout constraint.",
);
const LAYOUT_OP = S.obj(
  {
    op: S.str("Operation.", { enum: ["update_from_schematic", "regenerate_device", "abut", "place_cell", "remove_placement", "set_placement", "array_placement", "align", "distribute", "move", "rotate", "flip", "assist_route", "route_open", "route_diff_pair", "route_bus", "mirror_route", "shield_net", "route", "delete_net_routes", "add_rect", "add_via", "merge", "chop", "add_pin", "update_pin", "delete_pin", "add_label", "fix_drc", "add_tap", "add_body_taps"] }),
    device: S.str("move/rotate/flip/regenerate_device: device id (or a placed sub-cell id)."),
    ref: S.str("move/rotate/flip/remove_placement/set_placement/array_placement: placed sub-cell id."),
    cell: S.str("place_cell: the project cell to place (its saved layout, else a generated one). A hardened macro of the project (macros/<cell>/) is placed as its abstract with access stubs to its pins outside its keep-out, its pins on the nets of the schematic's block of it; then route_open."),
    id: S.str("place_cell: name for the placement (default I1, I2, ...)."),
    rot: S.num("place_cell: rotation in degrees (0, 90, 180, 270)."),
    mirror: S.bool("place_cell: mirror about the x axis before rotating."),
    placementNets: S.map("string", "place_cell / set_placement / array_placement: the placed cell's nets -> this layout's nets. In array_placement a value may hold {r}, {c}, {i} (row, column, copy number from 0)."),
    rows: S.num("array_placement: rows."),
    cols: S.num("array_placement: columns."),
    pitchUm: PT,
    namePattern: S.str("array_placement: names of the copies with {r}, {c}, {i} (default <ref>_{r}_{c})."),
    items: S.arr(S.str("Device, placed sub-cell or shape id."), "align / distribute: what to arrange."),
    mode: S.str("align: edge or centre line.", { enum: ["left", "right", "top", "bottom", "hcenter", "vcenter"] }),
    dx: S.num("move: µm."),
    dy: S.num("move: µm."),
    turns: S.num("rotate: quarter turns (1, 2, 3)."),
    axis: S.str("flip: x or y; distribute: x or y; mirror_route: vertical or horizontal.", { enum: ["x", "y", "vertical", "horizontal"] }),
    a: S.str("abut: the transistor that stays."),
    b: S.str("abut: the transistor moved beside it."),
    removeOrphans: S.bool("update_from_schematic: remove devices the schematic no longer has (default true)."),
    dummies: S.bool("regenerate_device: dummy fingers."),
    guardRing: S.bool("regenerate_device: guard ring."),
    isolatedWell: S.bool("regenerate_device: an isolated well."),
    orientation: S.str("regenerate_device: orientation.", { enum: ["R0", "R90", "R180", "R270", "MX", "MY"] }),
    folds: S.num("regenerate_device: rows or legs."),
    net: S.str("Net (assist_route, mirror_route, shield_net, route, delete_net_routes, add_rect, add_via, add_pin)."),
    netA: S.str("route_diff_pair: first net (left of travel)."),
    netB: S.str("route_diff_pair: second net."),
    nets: S.arr(S.str("Net."), "route_bus: the bus nets, in order. route_open: only these nets (default every open net)."),
    partnerNet: S.str("mirror_route: the net of the mirror image (default: from the constraints)."),
    shieldNet: S.str("shield_net: the shield's net (usually ground)."),
    coaxial: S.bool("shield_net: also a plate on the metal above."),
    fromUm: PT,
    toUm: PT,
    points: PTS,
    at: PT,
    xUm: S.num("place_cell / add_via / add_tap: x of `at` given on its own (µm)."),
    yUm: S.num("place_cell / add_via / add_tap: y of `at` given on its own (µm)."),
    layer: S.str("Layer (MET1, MET2, MET3, ...)."),
    layers: S.arr(S.str("Layer."), "assist_route / route_open: metals it may use (route_open: metal 2 to metal 4 by default)."),
    startLayer: S.str("Layer at the start (a via stack joins it)."),
    endLayer: S.str("Layer at the end."),
    from: S.str("add_via: bottom layer."),
    to: S.str("add_via: top layer."),
    widthUm: S.num("Wire width (µm). assist_route: default the net's minWidthNm rule."),
    taper: S.bool("assist_route: with a width, narrow to the routing width where a terminal is too narrow to leave at full width (default true)."),
    spacingUm: S.num("route_diff_pair / route_bus: spacing between tracks (µm)."),
    atUm: S.num("mirror_route: the axis position (µm); default from the symmetry constraint."),
    bboxUm: BOX_UM,
    shapes: S.arr(S.str("Shape id."), "merge / chop: shape ids."),
    kind: S.str("add_tap: substrate (P+ outside any N-well) or well (N+ inside one); default from where `at` lies.", { enum: ["substrate", "well"] }),
    devices: S.arr(S.str("Device id."), "add_body_taps: only these devices (default every MOS without a tie in reach)."),
    name: S.str("add_pin / update_pin / delete_pin: pin name."),
    newName: S.str("update_pin: new name."),
    index: S.num("update_pin / delete_pin: pin index."),
    text: S.str("add_label: text."),
    rules: S.arr(S.str("Rule.", { enum: ["off-grid", "cut-size", "width", "area", "enclosure", "notch", "spacing", "tap-distance", "antenna"] }), "fix_drc: only these rules."),
    regionUm: BOX_UM,
    foundry: S.arr(S.obj({ rule: S.str("Deck rule name."), layer: S.str("Layer."), bboxUm: BOX_UM, atUm: boxOrObject(S.tuple(S.num("µm"), 4, "The finding's box as the sign-off results give it (atUm), in place of bboxUm.")), net: S.str("The net the finding is on, when the results name it."), message: S.str("The deck's message."), fix: S.str("The deck's fix text (ignored)."), insideFoundryCell: S.str("Set on findings inside a foundry cell (ignored: those are not ours to fix).") }, ["rule"]), "fix_drc: foundry deck findings to repair too, as generate_and_verify_layout's signoff findings give them (bboxUm or atUm)."),
  },
  ["op"],
);

export const TOOL_SCHEMAS: Record<string, ToolSchemaMeta> = {
  list_pdks: {
    title: "List PDKs",
    description: "Lists the installed process design kits (bundled and custom) with node, supplies, corners, device counts by kind and tapeout options.",
    inputSchema: S.obj({}),
  },
  get_pdk_devices: {
    title: "PDK devices",
    description: "Devices of a PDK with pins, parameter bounds (default/min/max/step/choices: only the values on offer, a fixed foundry cell's one size; withheld values with why), voltage ratings and supply domain, signoff {ready, note}: whether the foundry decks pass on the device and why not (or how a ready one is checked), orientation: present when the device's foundry cell may not be turned 90° in the layout, with why (mirror it or turn it 180° instead), and density: a resistor's sheet resistance (Ω/sq, with the end resistance and width bias of R = (rsh·l + rc)/(w − dw)/m) or a capacitor's fF/µm² and fF/µm of perimeter (bias-dependent ones say how much), measured from the models, which patch_schematic add_device value and realize size with; plus corners, supplies and temperature range. Filter with kind (nmos, pmos, resistor, capacitor, diode, npn, pnp).",
    inputSchema: S.obj({ pdk: S.str("PDK id (default: the project's)."), kind: S.str("Only devices of this kind.") }),
  },
  describe_circuit: {
    title: "Describe circuit",
    description: "Token-efficient digest of a cell: PDK, variables, ports, every device with params and pin→net map, detected analog motifs (current mirrors, diff pairs, cascodes, inverters, feedback loops), enabled analyses, specs, design-check issues and — after run_sim / run_analog_lint — the operating-point region table and SOA findings. Start every task with this.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, format: S.str("text (default), json or both.", { enum: ["text", "json", "both"] }) }),
  },
  render_view_svg: {
    title: "Render view as SVG",
    description: "Renders a view as crisp SVG for visual inspection: view=schematic (with OP region/Id badges and SOA rings after a run), plot (signals from the last run_sim; plot=tran|ac|dc|noise|stb|sp|hb, xLog, yDb, phase) or layout (the session layout from generate_and_verify_layout / patch_layout, else the saved one, with DRC markers, optional ratsnest, highlighted nets and a viewportUm crop).",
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
        highlight: S.arr(S.str("Device or net name."), "Schematic: devices or nets to highlight. Layout: nets to highlight."),
        viewportUm: S.tuple(S.num("µm"), 4, "Layout: crop to [x1, y1, x2, y2] in µm (DRC markers numbered)."),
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
      `Ops: {op:"add_device", name?, device:"nmos"|"pmos"|<pdk id>, params:{w,l,nf,m} (µm), connections:{d:"out",g:"in",s:"0",b:"0"}} · {op:"add_device", device:"resistor"|"capacitor"|<pdk id>, value:"2k"|"1.5p", sizing?:{w,aspect,maxL,m,maxSegments,tolerancePct}, connections:{p:"a",n:"b"}} (a package resistor or capacitor sized to the value from its measured sheet resistance or density: L solved at the default W, a square plate, m or series segments when one instance cannot reach it; the result's sized lists the params and achieved value; a substrate pin left out goes to ground) · {op:"realize", name:"R1", device?, value?, sizing?, connections?} (replaces an ideal res or cap with a package device sized to its value, on the same nets and at its place; device defaults to the package's best fit for the value. On a package resistor or capacitor it sizes it again, keeping its value unless given: sizing {maxL: 50} splits a long resistor into segments in series, which the layout generator draws as separate bodies) · {op:"add_part", kind:"${Object.keys(PART_PROPS).join("|")}", name?, props:{value:"10k"|dc:1.8|"vdd"|ac:1|pulse:{v1,v2,period,...}|sine:{...}|dir:"in|out|inout|power|ground"|cell:"child"|port: powerDbm,freq,power2Dbm,freq2,z0|sparam: touchstone (file text),touchstoneName,ports (pins p1..pN)|mutual: l1,l2 (inductor names),k}, connections:{p:"out",n:"0"}} · {op:"remove_part", name} · {op:"set_params", name, params:{w:2,l:0.5}|{value:"2p"}|{device:"pfet_01v8_lvt"}|{dc:0.9,ac:1}|{offChip:true}|{dir:"power"} (device: another package device of the same kind, keeping the nets; offChip: a testbench part, such as a load, that the chip does not need; dir: the direction of a pin)} · {op:"set_vars", vars:{wn:"2"}, scope:"cell"|"project"} · {op:"connect", net:"out", pins:["M1.d","M2.d"]} (moves those pins onto the net) · {op:"rename_net", from, to} (also names a net shown by an automatic name such as n3; wire to such a net only after naming it) · {op:"insert_template", templateId, cellName?, mode:"new_cell"|"replace"} (into a cell that does not exist yet, the template becomes that cell) · {op:"set_view", kind:"spice"|"extracted"|"behavioral", code, id?, name?, subckt?} | {op:"set_view", macro:true|"<macro>"} (adds or replaces a view of the patched cell: a .subckt, a post-layout netlist or a Verilog module, checked before it is kept; kind extracted without code extracts the cell's saved layout into view extracted, recording the layout, so the stale-view check follows it after a regenerate; macro takes the XSPICE model of a hardened macro from macros/<cell>/<cell>.xspice.cir as view "xspice". A cell with no schematic netlists its view, so a view-only cell placed as a block simulates through it) · {op:"remove_view", id}. The view a block netlists: add_part block props.view, or set_params {view:"xspice"|"schematic"}.`,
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
                enum: ["add_device", "add_part", "realize", "remove_part", "set_params", "set_vars", "connect", "rename_net", "insert_template", "set_view", "remove_view"],
              }),
              name: S.str("Part name (e.g. M1, R1, VIN); for a pin or label, the net it names (in, out); realize: the res or cap to size (ideal or a package device)."),
              device: S.str("add_device: role (nmos, pmos, resistor, capacitor, ...) or PDK device id. realize: the PDK device (default: the package's best fit, or a package part's own device)."),
              value: S.str("add_device (resistor or capacitor) and realize: the value to size the device to, e.g. '2k', '1.5p', '10meg'."),
              sizing: S.obj(
                {
                  w: S.num("Width to use, µm."),
                  aspect: S.num("Capacitors: W/L of the plate (default 1)."),
                  maxL: S.num("Longest length of one instance, µm."),
                  m: S.num("Multiplier to use."),
                  maxSegments: S.num("Resistors: most instances in series (default 100)."),
                  tolerancePct: S.num("Error allowed, % (default 1)."),
                },
                [],
                "add_device with value and realize: constraints on the sizing.",
              ),
              kind: S.str(`add_part: part kind (${PART_KINDS}). set_view: spice, extracted or behavioral.`),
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
                `Device or part parameters: a device's are the PDK device's (get_pdk_devices lists them, e.g. nx, ng, le); a block's are its cell's; any other part takes its kind's props (${KIND_PROPS}), and offChip on any electrical part but a coupling (a source, an ideal part, a block; not vdd, gnd, pin, label, noconn); a PDK device is never off chip. Anything else is refused.`,
                { additionalProperties: true },
              ),
              props: S.obj(
                {
                  value: S.str("Passive or source value."),
                  dc: S.num("DC value."),
                  ac: S.num("AC magnitude (or {mag, phase})."),
                  dir: S.str("Pin direction.", { enum: ["in", "out", "inout", "power", "ground"] }),
                  cell: S.str("Block child cell name."),
                  view: S.str("Block: the child's view to netlist (a view id, or schematic)."),
                },
                [],
                `Properties for add_part, by kind (${KIND_PROPS}), and offChip on any electrical part but a coupling (not vdd, gnd, pin, label, noconn). Sources: ac is a magnitude or {mag, phase}; pulse {v1, v2, delay|td, rise|tr, fall|tf, width|pw, period|per}; sine {offset, amplitude, freq, delay, damping, phase}; pwl [[t, v], ...]. A port's gamma is {mag, angleDeg}. A prop the kind does not have is refused.`,
                { additionalProperties: true },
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
              id: S.str("set_view: the view's id (default: from its name or kind; an existing id is replaced). remove_view: the view to remove."),
              code: S.str("set_view: the view's text, a SPICE .subckt … .ends or a Verilog module."),
              subckt: S.str("set_view: the .subckt in code that is the cell (default: the one named like the cell, else the last)."),
              macro: toolReads(S.str("set_view: name of a hardened macro in macros/ whose XSPICE model becomes the view (true, \"true\" or empty: the patched cell's name; false: none).")),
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
    description: "Configures simulation of a cell. Give an object to turn an analysis on (merged with defaults), or pass {on:false} / false to turn it off. tran:{stop,step,uic?} · ic:[{net,value}] (.ic: the voltage a transient starts from; with uic, instead of the operating point; an oscillator that settles at its balance point needs one) · nodeset:[{net,value}] (.nodeset: a starting guess for the operating point) · op:true · dc:{source,start,stop,step} · ac:{input,start,stop,points} · noise:{output,reference?,input,start,stop} · stb:{probe} · sp:{start,stop} · hb:{f1,f2?,harmonics} (harmonic balance, Xyce) · pz:{input,output,transfer:'vol'|'cur',inputRef?,outputRef?,find?:'pz'|'pol'|'zer'} (poles and zeros, ngspice; runs alone) · tranNoise:{source,density,fmax} (white noise on a DC source during tran, ngspice) · pnoise:{output,ref?,settle?,scale?,extraDensity?,offsets?,devices?,flicker?,filter?} (oscillator phase noise from transient noise, ngspice: every resistor's 4kT/R and every transistor's own thermal/shot and 1/f noise following its current, at any depth; turns tran on; result: phaseNoise with f_osc, jitter, L(Δf), FoM, what was modelled and warnings) · loadPull:{port,input?,f0,grid:'polar'|'list',magMax?,rings?,spokes?,center?:{mag,angleDeg},points?:[{mag,angleDeg}]} (one transient per load Γ; result: loadPull with Γopt for Pout and PAE, contours) · sweep:{target:'temp'|'V1'|'M1.w'|'var:x',start,stop,count,scale,second?:{on,target,start,stop,count,scale}} (second: an outer sweep, count × second.count runs, at most 500) · mc:{runs,seed,mode?:'both'|'mismatch'|'process'} · engine:ngspice|xyce|vacask · temp (°C) · corner (project-wide).",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      testbench: TESTBENCH_EDIT,
      tran: S.obj({ on: S.bool("Set false to disable (default true)."), stop: S.num("Stop time (s)."), step: S.num("Time step (s)."), uic: S.bool("Use initial conditions (.ic)."), rampSupplies: S.num("Power-up test: every DC source (supplies, bias and load sources) rises from 0 to its level over this many seconds in the transient (op, dc, ac keep the level); 0 turns it off. Better than uic for start-up: uic starts every node not in .ic, the supply too, at 0 V."), maxStep: S.num("Max time step (s).") }, [], "Transient analysis settings."),
      op: S.bool("Operating point."),
      dc: S.obj({ on: S.bool("Set false to disable (default true)."), source: S.str("Source name or 'temp'."), start: S.num("Start value."), stop: S.num("Stop value."), step: S.num("Step size.") }, [], "DC sweep settings."),
      ac: S.obj({ on: S.bool("Set false to disable (default true)."), input: S.str("AC input source."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points per decade/octave or total.") }, [], "AC analysis settings."),
      noise: S.obj({ on: S.bool("Set false to disable (default true)."), output: S.str("Output net."), reference: S.str("Net the output is taken against, for a differential output (default ground)."), input: S.str("Input source."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "Noise analysis settings."),
      stb: S.obj({ on: S.bool("Set false to disable (default true)."), probe: S.str("iprobe part name."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "Loop stability (Tian) settings."),
      sp: S.obj({ on: S.bool("Set false to disable (default true)."), doNoise: S.bool("Compute RF noise figure."), scale: FREQ_SCALE, start: S.num("Start frequency (Hz)."), stop: S.num("Stop frequency (Hz)."), points: S.num("Points.") }, [], "S-parameter analysis settings."),
      hb: S.obj({ on: S.bool("Set false to disable (default true)."), f1: S.num("Fundamental tone frequency (Hz)."), f2: S.num("Optional second tone frequency (Hz)."), harmonics: S.num("Number of harmonics (default 7).") }, [], "Harmonic balance settings (Xyce)."),
      pz: S.obj({ on: S.bool("Set false to disable (default true)."), input: S.str("Input net."), output: S.str("Output net."), transfer: S.str("Transfer type.", { enum: ["vol", "cur"] }), inputRef: S.str("Net the input is taken against (default ground)."), outputRef: S.str("Net the output is taken against (default ground)."), find: S.str("Poles and zeros (pz, default), poles only (pol) or zeros only (zer).", { enum: ["pz", "pol", "zer"] }) }, [], "Pole-zero analysis settings (ngspice)."),
      tranNoise: S.obj({ on: S.bool("Set false to disable (default true)."), source: S.str("DC source name."), density: S.num("Noise density (V/√Hz or A/√Hz)."), fmax: S.num("Max noise frequency (Hz).") }, [], "Transient noise settings (ngspice)."),
      pnoise: S.obj({ on: S.bool("Set false to disable (default true)."), output: S.str("Oscillator output net."), ref: S.str("Reference net for a differential output (default ground)."), settle: S.num("Start-up time left out (s)."), scale: S.num("Amplitude scale of the injected noise, taken off afterwards (default 1)."), fmax: S.num("Noise bandwidth (Hz; default 1/(4·step))."), extraDensity: S.num("Extra white noise current across the output (A/√Hz)."), offsets: S.arr(S.num("Offset (Hz)."), "Offsets to report L at."), devices: S.bool("Transistors' own thermal/shot and 1/f noise (default true)."), flicker: S.bool("The transistors' 1/f noise (default true)."), filter: S.bool("Band-pass the output around f0 before reading its phase (default true); false reads raw zero crossings, which fold additive noise in.") }, [], "Phase noise from transient noise (ngspice)."),
      loadPull: S.obj({ on: S.bool("Set false to disable (default true)."), port: S.str("Load port name."), input: S.str("Driving RF port (default: the other port with a power)."), f0: S.num("Fundamental (Hz)."), grid: S.str("Point grid.", { enum: ["polar", "list"] }), magMax: S.num("Largest |Γ| (polar)."), rings: S.num("Rings (polar)."), spokes: S.num("Points per ring (polar)."), center: S.obj({ mag: S.num("|Γ| of the centre."), angleDeg: S.num("Angle of the centre (°).") }, ["mag", "angleDeg"], "Centre of the polar grid."), points: S.arr(S.obj({ mag: S.num("|Γ|."), angleDeg: S.num("Angle (°).") }, ["mag", "angleDeg"], "A load point."), "Load points (list).") }, [], "Load-pull settings (transient per load point)."),
      sweep: S.obj({ on: S.bool("Set false to disable (default true)."), target: S.str("Sweep target: 'temp', source name, 'M1.w', or 'var:name'."), start: S.num("Start value."), stop: S.num("Stop value."), count: S.num("Point count."), scale: S.str("Sweep scale.", { enum: ["lin", "log"] }), second: S.obj({ on: S.bool("Set false to turn the outer sweep off (default true)."), target: S.str("Outer sweep target, another quantity than target."), start: S.num("Start value."), stop: S.num("Stop value."), count: S.num("Point count."), scale: S.str("Sweep scale.", { enum: ["lin", "log"] }) }, [], "Outer sweep: each of its values repeats the whole sweep.") }, [], "Parameter sweep settings."),
      mc: S.obj({ on: S.bool("Set false to disable (default true)."), runs: S.num("Monte Carlo runs."), seed: S.num("Random seed."), mode: S.str("What varies: both (process and device mismatch, default), mismatch (device mismatch only, at the corner), process (global process only).", { enum: ["both", "mismatch", "process"] }) }, [], "Monte Carlo settings."),
      engine: S.str("Simulator engine.", { enum: [...SIMULATOR_ENGINES] }),
      temp: S.num("Temperature in °C."),
      ic: S.arr(S.obj({ net: S.str("Net name."), value: S.num("Voltage (V).") }, ["net", "value"], "An initial condition."), "Initial conditions (.ic), replacing the cell's; [] clears them."),
      nodeset: S.arr(S.obj({ net: S.str("Net name."), value: S.num("Voltage (V).") }, ["net", "value"], "A node hint."), "Operating-point hints (.nodeset), replacing the cell's; [] clears them."),
      corner: S.str("Process corner for the whole project."),
    }),
  },
  set_specs: {
    title: "Set specs",
    description: "Adds, updates or removes named spec measurements (by name) and the PVT matrix. Measurement fields: name, analysis (tran|dc|ac|noise|op|stb|sp|hb), kind (min max pkpk mean rms value cross freq period duty rise fall delay settle overshoot slew thd snr sndr sfdr enob current power op gain bandwidth peaking ugf pm gm gain_at phase_at noise noise_at sp_k sp_nf sp_nfmin sp_nf50 sp_rn sp_gopt sp_gopt_phase hb_fund hb_thd hb_power hb_imd3 hb_oip3 hb_iip3 hb_iip3_v hb_conv expr), signal (net, or source for current/power), reference, at, from, to, edge, expr (over other specs by lower_snake name and vmin(x) vmax(x) avg(x) rms(x) final(x) at(x,t), t a time or arithmetic over specs: at(v(in), t_fall)), unit, min, max, target. matrix: {corners, temperatures, supplies:[min,nom,max], mc, mcMode, sweep}. A net signal may be an expression: signal '=v(outp)-v(outn)'. Kinds read in per cent (duty, overshoot, hb_thd, rf_pae) take their limits in per cent: 25 for a quarter, not 0.25.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      testbench: TESTBENCH_EDIT,
      upsert: S.arr(
        S.obj(
          {
            name: S.str("Spec name."),
            analysis: S.str("Analysis name.", { enum: ["tran", "dc", "ac", "noise", "op", "stb", "sp", "hb"] }),
            kind: S.str("Measurement kind (op, min, max, gain, ugf, pm, bandwidth, hb_fund, hb_thd, hb_conv, expr, ...)."),
            signal: S.str("Signal net or source name; for net kinds also an expression over signals starting with '=', e.g. '=v(outp)-v(outn)' (tran/dc) or '=v(out)/v(in)' (ac: gain and phase from the complex ratio); for stb, loop_gain (the default)."),
            reference: S.str("Reference signal (for delay, hb_conv and hb_iip3_v: the input net; for hb_iip3: the RF port driving the input, or the net on its plus pin)."),
            at: S.num("Target x value, crossing level, or settling tolerance %."),
            from: S.num("Window start."),
            to: S.num("Window end."),
            edge: S.str("Edge direction.", { enum: ["rise", "fall", "either"] }),
            refEdge: S.str("Reference edge direction.", { enum: ["rise", "fall", "either"] }),
            nth: S.num("Edge occurrence index (1-based)."),
            expr: S.str("Calculator expression (for kind='expr')."),
            unit: S.str("Unit string (for kind='expr', or a signal given as an '=' expression)."),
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
      supply: S.str("Every supply at this end of its range, as run_specs_matrix runs it (default nom).", { enum: ["min", "nom", "max"] }),
      measures: S.arr(S.str("Extra measurement expression such as '=vmax(out)-vmin(out)' or 'tran: tr = rise(out)'."), "Extra measurements for this run only."),
      signals: S.arr(S.str("Signal name."), "Signals to summarize (nets such as out, or vectors such as i(vsupply_core))."),
      op: S.bool("Also compute the DC operating point (default true; the devices' table is the schematic's, so a post-layout run gives the nodes' voltages only)."),
      postLayout: S.bool("Simulate after layout, as cli sim --post-layout does: the extraction of the session's layout, else the saved one (the core of one in a pad ring or harness), else a generated one, in place of the laid-out devices. generate_and_verify_layout with simulate: true compares before and after."),
      pexMode: S.str("The extraction a postLayout run simulates (default distributed: each net an RC network; lumped: one R and C per net; magic: the package's Magic deck).", { enum: ["distributed", "lumped", "magic"] }),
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
      engine: S.str("Simulator engine for this matrix (default: the cell's).", { enum: [...SIMULATOR_ENGINES] }),
      maxRuns: S.num("Refuse matrices larger than this (default 300)."),
    }),
  },
  size_with_gmid: {
    title: "gm/ID sizing",
    description: "Sizes a MOSFET from a gm/ID target with live 2-pass ngspice characterization (re-characterizes at the found finger width). Give gmId (5–25 /V: ~5-8 strong inversion/fast, 10-15 moderate, 18+ weak/efficient) and the drain current id (A) or gm (S). Returns W (total width per instance), its fingers (nf/ng) and finger width, L, m, Vgs, Vov, gm, ro, intrinsic gain and fT (ftEstimated when the package gives no gate capacitance); applyTo writes W, L, fingers and m onto parts.",
    inputSchema: S.obj(
      {
        device: S.str("nmos, pmos or a PDK device id."),
        gmId: S.num("Target gm/ID in 1/V."),
        id: S.num("Drain current in A (e.g. 20e-6; SI strings like '20u' also accepted)."),
        gm: S.num("Transconductance in S, instead of id."),
        l: S.num("Channel length in µm (default the minimum)."),
        vds: S.num("|VDS| in V (default half supply)."),
        wFinger: S.num("Finger width in µm: build the device from whole fingers of this width (a mirror's copies from their diode's wFinger_um, so the ratio is exact; the current follows the width used)."),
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
    description: "Closed-loop optimizer (Nelder–Mead / Powell / hybrid LHS + local) with live simulation of the cell: tunes device parameters ('M1.w', 'RL.value', 'V1.dc', 'XA/CC.w' inside block XA) or design variables ('var:ibias') within bounds to satisfy spec limits (defaults to every spec with limits), optionally across corners (worst case). Applies the best point unless apply=false.",
    inputSchema: S.obj(
      {
        cell: CELL,
        experiment: EXPERIMENT,
        params: S.arr(
          S.obj(
            {
              target: S.str("M1.w, R1.value, V1.dc, var:name, or a part inside a block as XA/CC.w (changes that cell everywhere it is used)"),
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
    description: "Tornado sensitivity of spec metrics to device parameters / variables (±deltaPct central differences with live simulation; default: W and L of every MOS transistor and the chip's resistors and capacitors, at most 24, a matched pair moved as one knob such as M1+M2.w; notRanked lists the rest) and/or a per-device noise breakdown (noise:{output, input, band:[f1,f2]}) from ngspice's own per-generator noise, with shares summing to 100 %.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      params: S.arr(toolReads(S.str("Target such as M1.w, M1+M2.w (both together), RL.value, V1.dc or var:ib, or {target, deltaPct} for its own step.")), "Targets such as M1.w, M1+M2.w, RL.value, var:ib."),
      metrics: S.arr(S.str("Spec name."), "Spec names to rank (default: all specs)."),
      deltaPct: S.num("Perturbation in % (default 5)."),
      sensitivity: S.bool("Run the sensitivity sweep (default true when the cell has specs)."),
      noise: S.obj({ output: S.str("Output net"), input: S.str("Input source name"), band: S.tuple(S.num("Frequency in Hz."), 2, "[f1, f2] Hz"), points: S.num("Points per decade") }, [], "Per-device noise breakdown."),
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
    description: "Schematic → PCell layout on the PDK's real mask layers and rules (optional common-centroid/interdigitated matched pairs, dummies, guard rings; the cell's layout constraints are always honoured: matched groups as modgens, symmetry, per-device overrides; floorplan row | 2d-rows | symmetric, pinEdges; a cell of blocks in rows with maxWidthUm or blockRows, useSavedBlocks to place their saved layouts; a cell whose layout is a chip or a harnessed core gets the new core back in the same pad ring or harness, layout.placedIn) → DRC → LVS → parasitic extraction (per-net R/C, from the PDK package's numbers). LVS verdict \"incomplete\" means the laid-out devices match but parts inside the cell (ideal R, C, L, op-amps) have no layout: lvs.noLayout lists them with the fix (use a PDK device, or set the part off-chip with patch_schematic if it is testbench). signoff=true also runs the foundry decks in Magic/KLayout/Netgen. With simulate=true also runs the specs pre- and post-layout (backAnnotate PEX netlist in place of devices and blocks) and reports the deltas. pexMode=lumped for one R and C per net (default: an RC network along the wires), includeLde for layout-dependent effects, checkEmIr for IR drop and electromigration hot spots.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      matchPairs: S.str("Pair matching style: 'common-centroid', 'interdigitated', or 'none' (default: off).", { enum: ["common-centroid", "interdigitated", "none"] }),
      guardRings: S.bool("Guard rings around devices."),
      addDummies: S.bool("Dummy poly fingers."),
      placement: S.str("Device order: 'optimized' (default; ordered and mirrored for the fewest channel tracks and shortest wires) or 'schematic' (the schematic's order, PMOS first).", { enum: ["optimized", "schematic"] }),
      bodyTies: S.bool("Each transistor's own substrate / N-well tap (default true). false draws the transistors bare, to place and tie by hand (DRC then flags the tap distance and LVS the open bulks until the taps are drawn)."),
      pcells: S.bool("Draw the devices the package names a foundry PCell for (IHP's resistors) with the foundry's own PCell, run by Python with KLayout's module (the pcells tool says whether one is found); the rest stay Latchworks'. A device that cannot be drawn so is Latchworks', with a note. Saving keeps each cell in the project's pcells/, so it opens and signs off without Python. Default false."),
      route: S.bool("Route every net in the metal-3 channel above the devices (default true). false leaves the nets on the ratsnest, to place and route by hand."),
      wiring: S.str("How much to wire (overrides route): 'full' (the metal-3 channel), 'no-channel' (each device's metal-2 risers, nets on the ratsnest) or 'devices-only' (devices placed with their terminal pads, nothing wired between them: no channel, no risers; every connection on the ratsnest, LVS open until routed).", { enum: ["full", "no-channel", "devices-only"] }),
      diffusion: S.str("Diffusion sharing between transistor fingers: 'shared' (default, abutted), 'per-device' (no transistor shares an island with another) or 'per-finger' (every finger on its own contacted island).", { enum: ["shared", "per-device", "per-finger"] }),
      ports: S.arr(S.str("Net name."), "Pin nets (default: cell pins, supplies and nets that reach sources). The supply and ground nets the devices use are always pins too."),
      pex: S.bool("Extract parasitics (default true)."),
      simulate: S.bool("Pre- vs post-layout spec comparison (default false)."),
      signoff: S.bool("Also run the PDK's own foundry decks (Magic DRC, KLayout DRC, Netgen or KLayout LVS, whichever the PDK ships) when those programs are installed (default false)."),
      save: S.bool("Store the generated layout as the cell's layout in the project (default false)."),
      floorplan: S.str("Placement: row (one row under the routing channel), 2d-rows (PMOS row above the channel, NMOS below) or symmetric (the symmetry constraint's pairs mirrored about its axis, a matched pair that is also a symmetry pair split into ABBA | BAAB halves either side of it). Default: symmetric when the cell has a vertical symmetry constraint, else row.", { enum: ["row", "2d-rows", "symmetric"] }),
      pinEdges: S.map("string", "Net -> cell edge its pin goes on: N, S, E or W."),
      maxWidthUm: S.num("A cell made only of blocks: wrap them into rows no wider than this (µm), every connection routed and each pin on the N or S edge (supplies N, signals S unless pinEdges says otherwise)."),
      blockRows: S.arr(S.arr(S.str("Block instance name."), "One row, left to right."), "A cell made only of blocks: its rows by instance name, top row first."),
      blockGapUm: S.num("maxWidthUm / blockRows: space between blocks and rows (µm, default 6)."),
      useSavedBlocks: S.bool("Place each block's saved layout (from its own cell) instead of generating one (default false)."),
      pexMode: S.str("Parasitics: distributed (default, an RC network along the wires) or lumped (one R and C per net).", { enum: ["lumped", "distributed"] }),
      includeLde: S.bool("Write the transistors' layout-dependent effects (SA/SB/SD, well proximity) into the extracted netlist (default true)."),
      checkEmIr: S.bool("Also run static IR drop and electromigration on the supply nets with the last operating point's currents (run_sim op=true first) or deviceCurrents."),
      deviceCurrents: S.map("number", "Device -> current (A) for checkEmIr, instead of the last operating point."),
    }),
  },
  rank_parasitic_nets: {
    title: "Rank parasitic nets",
    description: "Ranks laid-out nets by how much each net's extracted parasitics alone move the cell's specs (runs one simulation per candidate net, largest capacitance first), each against the laid-out devices with no wiring (devicesOnly: their drawn diffusion, stress and well values against the schematic). Uses the cached layout or generates one from the schematic.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      limit: S.num("Highest-capacitance nets to evaluate (default 6); the half as many highest-resistance nets are added."),
      matchPairs: S.str("Pair matching style if generating layout.", { enum: ["common-centroid", "interdigitated", "none"] }),
      guardRings: S.bool("Guard rings if generating layout."),
      addDummies: S.bool("Dummy poly fingers if generating layout."),
    }),
  },
  edit_layout: {
    title: "Edit layout",
    description: "Interactive edits on the cached layout (µm units): move {device, dx, dy} · rotate {device, turns} · flip {device, axis:x|y} · route {net, layer:MET1|MET2|MET3|POLY, points:[{x,y}...], startLayer?, endLayer?} · delete_net_routes {net} · ratsnest (list unrouted connections). Returns DRC and LVS after the edit. Edits stay in this server's in-memory session cache (used by render_view_svg, export_design, and build_tapeout_bundle) unless save=true, which stores the edited layout as the cell's layout in the project; unsaved edits are overwritten when generate_and_verify_layout regenerates from the schematic.",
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
  get_layout_constraints: {
    title: "Get layout constraints",
    description: "The cell's layout constraints (matched groups drawn as modgens, symmetry, net intent such as diff pairs and shields, per-device PCell overrides), checked against the schematic and, when a layout exists, against the layout: each finding with its fix.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT }),
  },
  set_layout_constraints: {
    title: "Set layout constraints",
    description: "Adds, updates (by id), replaces, removes (ids) or clears the cell's layout constraints: matched-group {devices, pattern common-centroid-1d|common-centroid-2d|interdigitated, dummies?, guardRing?} · symmetry {axis, pairs:[[a,b]], selfSymmetric?} · net {net, role diff-pair|shielded|supply|clock, partnerNet?, minWidthUm?, shieldNet?} · device {device, dummies?, guardRing?, isolatedWell?, orientation?, folds?, doubleGateContact?}. Validated against the schematic (refused when a device or net is unknown unless force=true) and saved on the cell (a live session with review mode on shows it as a proposal). Returns how the current layout meets them.",
    inputSchema: S.obj(
      {
        action: S.str("What to do.", { enum: ["add", "update", "replace", "remove", "clear"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        constraints: S.arr(CONSTRAINT, "add / update / replace: the constraints."),
        ids: S.arr(S.str("Constraint id."), "remove: the ids."),
        force: S.bool("Store constraints that do not fit the schematic anyway."),
      },
      ["action"],
    ),
  },
  patch_layout: {
    title: "Patch layout (atomic)",
    description: "An atomic layout transaction (µm units), like patch_schematic for layout: ops in order — update_from_schematic (ECO in place) · regenerate_device {device, dummies?, guardRing?, orientation?, folds?, isolatedWell?} (saved as the device's override) · abut {a, b} · place_cell {cell, at, id?, rot?, mirror?, placementNets?} (another cell of the project as a sub-cell, lower-left corner at `at`) · remove_placement {ref} · set_placement {ref, newName?, placementNets?} · array_placement {ref, rows, cols, pitchUm?, placementNets?, namePattern?} (copies edge to edge by default; LVS counts every copy) · align {items, mode} · distribute {items, axis} (devices, placed sub-cells and shapes) · move {device|ref, dx, dy} · rotate {device|ref, turns} · flip {device|ref, axis} · assist_route {net, fromUm?, toUm?, layers?, widthUm?, taper?} (A* around other nets, going round a block when nothing routes near the straight way, by at most twice the distance between the ends (at least 96 routing pitches), reported as detourUm; without endpoints it routes the net's open ratsnest; widthUm defaults to the net's minWidthNm rule, and a wide wire that cannot leave or reach a narrower terminal at full width tapers from the routing width there, the result listing each taper unless taper=false) · route_open {nets?, layers?} (every open connection, shortest first, as for placed sub-cells; nets with a minWidthNm rule at that width, tapering at narrower terminals; one it cannot make directly gets a second pass once the others are in, in which it may go round a block (said in notes); one it still cannot make stays open and is listed) · route_diff_pair {netA, netB, points, layer} · route_bus {nets, points, layer} · mirror_route {net, points, layer, partnerNet?, atUm?} (the route and its mirror image about the symmetry axis) · shield_net {net, shieldNet, coaxial?} · route {net, layer, points} · delete_net_routes {net} · add_rect {layer, bboxUm, net?} · add_via {at, from, to, net?} · merge {shapes} · chop {shapes, bboxUm} · add_pin/update_pin/delete_pin · add_label · fix_drc {rules?, regionUm?, foundry?} (deterministic DRC autofix) · add_tap {at, toUm?, kind?, net?} (a substrate or N-well tap at `at`, or a tap row from `at` to `toUm`; the kind follows from whether `at` is in an N-well, a well tap outside every well gets its own; the net defaults to the well's or the NMOS bulk; unwired, so follow with route_open) · add_body_taps {devices?} (a tap beside every MOS whose body has no tie within the tap distance, on its bulk net; unwired: follow with route_open). After all ops it runs DRC, LVS and the layout constraints; with atomic=true (default) a failing op, an LVS regression (unless allowLvsRegression) or more DRC violations (unless allowDrcIncrease) roll the whole patch back, with before/after counts. save=true stores the layout in the project (through review when review mode is on).",
    inputSchema: S.obj(
      {
        cell: CELL,
        experiment: EXPERIMENT,
        ops: S.arr(LAYOUT_OP, "The operations, applied in order."),
        atomic: S.bool("Roll everything back when an op fails or the result regresses (default true)."),
        allowLvsRegression: S.bool("Keep a patch that makes LVS worse (default false)."),
        allowDrcIncrease: S.bool("Keep a patch that adds DRC violations (default false)."),
        save: S.bool("Store the result as the cell's layout in the project (default false)."),
        floorplan: S.str("update_from_schematic / regenerate_device: the floorplan new devices follow.", { enum: ["row", "2d-rows", "symmetric"] }),
      },
      ["ops"],
    ),
  },
  inspect_layout_digest: {
    title: "Layout digest",
    description: "A compact digest of the cell's working layout for planning edits (never the raw shapes): size, area and floorplan; every device (W/L/nf/m, box, matched partner, modgen, dummies, guard ring, orientation) and placed sub-cell; open ratsnest edges with their endpoints, shorts and opens; the layout constraints' status with fixes; DRC findings grouped by rule and layer with boxes and fixes; LVS; and with pex the top nets by C and R, coupling pairs and LDE; with emIr the worst IR drop and EM spots; plus the next steps. render=true adds an SVG of the cell; violationIndex, net, device or bboxUm crops the SVG to that spot (DRC markers numbered, the net highlighted).",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      pex: S.str("Extract parasitics: lumped, distributed or none (default none).", { enum: ["lumped", "distributed", "none"] }),
      includeLde: S.bool("With pex: layout-dependent effects (default true)."),
      emIr: S.bool("IR drop and electromigration hot spots from the last operating point (run_sim op=true) or deviceCurrents."),
      deviceCurrents: S.map("number", "Device -> current (A) for emIr."),
      topN: S.num("Entries per top list (default 6)."),
      render: S.bool("Add an SVG image of the layout."),
      violationIndex: S.num("Crop the SVG around this DRC violation (index into the DRC list; drc.clusters[].indexes)."),
      net: S.str("Crop the SVG to this net and highlight it."),
      device: S.str("Crop the SVG to this device or placed sub-cell."),
      bboxUm: BOX_UM,
      marginUm: S.num("Margin around the crop (µm)."),
      ratsnest: S.bool("Draw the open ratsnest in the SVG."),
      width: S.num("SVG width in px (default 640)."),
      theme: S.str("dark or light.", { enum: ["dark", "light"] }),
      as: S.str("The SVG as an image (default) or as text.", { enum: ["image", "text"] }),
    }),
  },
  layout_experiment: {
    title: "Layout experiments",
    description: "Layout variants to try before committing: fork {name, from?, note?, floorplan?, matchPairs?, guardRings?, addDummies?, pinEdges?, regenerate?} copies the project into an experiment with its own layout (generated with those options, else the working layout); edit it with patch_layout experiment:<name> · compare {names?, cell?, pex?, pexMode?, checkEmIr?, simulate?} ranks live and the variants on LVS, routing, DRC, constraints, post-layout specs (simulate=true, needs a simulator), area, coupling and total R/C, IR drop and EM, with deltas against live · promote {name} makes that variant's layout (and its constraints) the live cell's layout, leaving the live schematic alone · list · drop {name}.",
    inputSchema: S.obj(
      {
        action: S.str("Experiment action.", { enum: ["fork", "compare", "promote", "list", "drop"] }),
        name: S.str("Experiment name."),
        names: S.arr(S.str("Experiment name."), "compare: these variants (default: all)."),
        from: S.str("fork: from this experiment instead of live."),
        note: S.str("fork: what is being tried."),
        cell: CELL,
        floorplan: S.str("fork: generate with this floorplan.", { enum: ["row", "2d-rows", "symmetric"] }),
        matchPairs: S.str("fork: pair matching style.", { enum: ["common-centroid", "interdigitated", "none"] }),
        guardRings: S.bool("fork: guard rings."),
        addDummies: S.bool("fork: dummy fingers."),
        pinEdges: S.map("string", "fork: net -> edge (N, S, E, W)."),
        regenerate: S.bool("fork: generate a fresh layout even with no options."),
        includeLive: S.bool("compare: include the live layout as the baseline (default true)."),
        pex: S.bool("compare: extract parasitics (default true)."),
        pexMode: S.str("compare: distributed (default) or lumped.", { enum: ["lumped", "distributed"] }),
        checkEmIr: S.bool("compare: IR drop and EM with the last operating point's currents."),
        deviceCurrents: S.map("number", "compare: device -> current (A)."),
        simulate: S.bool("compare: post-layout spec simulation of each variant (needs a simulator)."),
      },
      ["action"],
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
          "Pads, in order along each side (left to right on S and N, bottom to top on E and W). Default: the suggested plan (pads spread round the die for the smallest die that routes, each side in its pins' order).",
        ),
        dieWidthUm: S.num("Die width in µm, at most 30000 (default: the smallest die that holds the core and the pads; with dieHeightUm alone, a square die)."),
        dieHeightUm: S.num("Die height in µm, at most 30000 (default: dieWidthUm, a square die; with neither, the smallest die)."),
        supply: S.str("The core's supply net (default: guessed from its ports)."),
        ground: S.str("The core's ground net (default: guessed from its ports)."),
        sealRing: S.bool("Draw the seal ring (default true when the package describes one)."),
        check: S.str("Also run this foundry sign-off deck on the chip (drc-klayout, drc-magic, lvs-klayout, ...)."),
        save: S.bool("Store the chip (or, for op=remove, the core) as the cell's layout in the project."),
      },
      ["op"],
    ),
  },
  harness: {
    title: "Shuttle harness",
    description: "Places a cell's core in a shuttle's user area the PDK package declares (Tiny Tapeout's analog tile, ...), when the shuttle provides the pads: op=plan lists the package's harnesses (outline, analog and other pins, supply names, the shuttle's own rules to check by hand) with a suggested wiring of the core's ports; op=place draws the area's outline and every pin of its frame where the shuttle's template puts it, wires the given pins to the core and brings the core's supply and ground out under the template's supply names, and returns built-in DRC, LVS (with the wiring check) and, with check=<deck>, the foundry deck's result; op=remove takes the core out. The result is this server's session layout; save=true also stores it as the cell's layout.",
    inputSchema: S.obj(
      {
        op: S.str("Operation.", { enum: ["plan", "place", "remove"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        harness: S.str("Harness id (op=plan lists them; default: the package's first)."),
        pins: S.map("string", "Harness pin -> core net to wire to it (default: the suggested wiring)."),
        power: S.map("string", "Harness supply or ground name -> the core net brought out under it (default: the suggested one)."),
        check: S.str("Also run this foundry sign-off deck on the result (drc-klayout, drc-magic, lvs-klayout, ...); several separated by commas."),
        save: S.bool("Store the result (or, for op=remove, the core) as the cell's layout in the project."),
      },
      ["op"],
    ),
  },
  import_xschem: {
    title: "Import xschem",
    description: "Imports xschem schematics into the project as cells, as cli import-xschem does: the package's symbols and variants, standard cells as imported subcircuits, a testbench's .control analyses, an instance's spice_sym_def as a view. Give paths (.sch files or folders of them, relative to the project folder; the symbols they place are found beside them, then in lib folders) or sources (each file's text by its name, for an agent on another computer). A cell the project already has is refused. Returns the cells made and what was left out or changed (warnings).",
    inputSchema: S.obj({
      paths: S.arr(S.str("A .sch file or a folder of them (relative paths start at the project folder)."), "The schematics to import."),
      lib: S.arr(S.str("A folder of .sym files inside the project folder."), "Where to look for the symbols the schematics place that were not given."),
      sources: S.map("string", "File name -> its text, e.g. {\"amp.sch\": \"v {xschem version=3.4.5 ...\"}; .sym files and included netlists by the name the schematic uses."),
      experiment: EXPERIMENT,
    }),
  },
  import_gds: {
    title: "Import GDS",
    description: "Reads a GDSII or OASIS file onto the PDK's layout layers, as the layout editor's Import GDS does: mapped layers become editable shapes, placements stay placements, labels become pins, and the built-in DRC runs. Returns the layer report (unmapped layers, whose shapes are kept as drawn and whose labels are lost, each with what to do; derived layers the export makes again), the counts and the DRC findings. Without into it only reports (pdk picks the package, default the project's). With into=<cell> the imported layout becomes that cell's session layout (render_view_svg, edit_layout, export_design use it) and LVS runs against its schematic; save=true also stores it as the cell's layout in the project. Give the file as a path (relative paths start at the project folder) or as gdsBase64.",
    inputSchema: S.obj({
      file: S.str("Path of the .gds or .oas file (relative paths start at the project folder)."),
      gdsBase64: S.str("The file's bytes in base64, instead of file (an agent on another computer)."),
      pdk: S.str("PDK id to read the file for, without into (default: the project's)."),
      into: S.str("Project cell the imported layout is of: it becomes that cell's session layout."),
      cell: S.str("GDS structure to import (default: the top cell, one nothing else places)."),
      map: S.map("string", "GDS layer/datatype -> layout layer to read it as, e.g. {\"81/4\": \"MET2\"}."),
      experiment: EXPERIMENT,
      save: S.bool("With into: store the imported layout as the cell's layout in the project (default false)."),
    }),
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
  import_hardened_macro: {
    title: "Import hardened macro",
    description: "Checks a digital macro hardened elsewhere against the project's PDK: a folder with <cell>.gds, <cell>.lef, the powered CDL (<cell>.cdl), the Liberty timing model (<cell>.lib) and optional behavioural Verilog (<cell>.v), or with librelane a LibreLane run (its final/ GDS, LEF, typical Liberty, nominal SPEF and the powered Verilog netlist, written as CDL against the package's standard cells). Refuses a second supply or ground, an unpowered CDL, a master the package's standard-cell CDL lacks, or a ground other than parentGround; warns about unqualified standard cells (LVS then runs without per-cell foundry-finding records) and says whether the macro can simulate behaviourally. Returns the manifest summary with its canonical content hash; save=true writes macros/<cell>/ into the project folder.",
    inputSchema: S.obj(
      {
        dir: S.str("Folder holding the macro's files (relative paths start at the project folder). Give this or librelane."),
        librelane: S.str("A LibreLane run folder (runs/<tag>, its final/ folder, or the design folder for its newest run; relative paths start at the project folder). Give this or dir."),
        cell: S.str("The macro's cell name (default: the folder's only .gds file's name)."),
        parentGround: S.str("Ground net of the layout the macro goes into; a macro on another ground is refused (one ground domain in Phase 1)."),
        save: S.bool("Write macros/<cell>/ (files and macro.json, and a LibreLane run's SPEF) into the project folder."),
      },
      [],
    ),
  },
  harden_digital_block: {
    title: "Harden digital block",
    description: "Verilog RTL to a foundry macro on the PDK's own standard-cell library: Yosys synthesis (the WebAssembly add-on, or LATCHWORKS_YOSYS), floorplan, power grid, placement, clock tree, repair, routing, the bounded post-route ECO at SS/TT/FF, Yosys' equivalence proof, and the macro's GDS, LEF, powered CDL, Liberty and manifest. Refuses, saying what to do, when the PDK declares no standard cells (layout.stdCells) or Yosys is not installed. Uses the Digital workspace's RTL when no verilog is given; save=true writes macros/<top>/ into the project folder. isolateGround puts the macro's ground in a deep N-well sealed by an N-well ring (refused on a package without layout.stdCells.isolation); xspice adds the block's event-driven ngspice XSPICE model (<top>.xspice.cir), and with save also sets it as the view xspice of the cell <top> (created when missing), so a block of it simulates through the model; signoff=true then runs the foundry decks on the saved macro (signoff_macro); outDir writes the macro's files, SPEF, report and, with sdf, the SDF (FF:TT:SS) flat into a folder.",
    inputSchema: S.obj({
      verilog: S.str("Verilog RTL (default: the project's Digital workspace RTL)."),
      top: S.str("Top module (default: the first module)."),
      sdc: S.str("SDC constraints (default: one clock at clockMHz on clk)."),
      clockMHz: S.num("Clock for the default constraints, MHz (default: the Digital workspace's, else 50)."),
      utilization: S.num("Share of the core area the cells fill, 0..1 (default 0.5)."),
      maxLayer: S.str("Highest routing layer, e.g. MET4 (default: the package's)."),
      eco: S.bool("Run the post-route ECO loop (default true)."),
      isolateGround: S.bool("Isolate the macro's ground in a deep N-well with an N-well ring (the package's layout.stdCells.isolation)."),
      dnwellTie: S.str("Net the N-well ring is tied to (default the macro's supply); needs isolateGround."),
      parentGround: S.str("Ground net of the layout the isolated macro goes into (draws the package's substrate ring on it); needs isolateGround."),
      xspice: S.bool("Also write the block's event-driven XSPICE model (<top>.xspice.cir) for mixed-signal simulation."),
      sdf: S.bool("Write <top>.sdf (SDF 3.0, FF:TT:SS) beside <top>.spef; needs outDir."),
      outDir: S.str("Folder for the macro's files, SPEF, report and SDF (must stay inside the project or configured --out folder). A relative path starts at the output folder (--out, else <project>/tapeout)."),
      save: S.bool("Write macros/<top>/ (files and macro.json) into the project folder."),
      signoff: S.bool("Then sign the saved macro off with the package's DRC and LVS decks (as signoff_macro); needs save. ok is false unless every deck is clean."),
    }),
  },
  signoff: {
    title: "Sign off layout",
    description: "Runs the PDK's foundry decks (Magic, KLayout, Netgen) on the cell's layout as it stands, as cli signoff does: the session's layout (edits, a pad ring, fill), else the saved one, else a generated one. By default every DRC, LVS and antenna deck, and density too on a die, with fill or on a chip with its pad ring (density limits are the whole chip's); checks picks some. dieUm and fill apply to this run only. Returns the built-in DRC and LVS, each deck's summary and its first findings placed on the layout with what to do, and clean. A deck whose inputs match an earlier finished run is not run again (cache: false runs it).",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      checks: S.str("Comma-separated checks, e.g. drc-magic,lvs-netgen (default: every DRC, LVS and antenna deck of the package; density as above)."),
      dieUm: S.num("Check on a square die of this side (µm) around the layout: its boundary, and the density decks."),
      fill: S.bool("Add dummy fill for this run, as cli signoff --fill (add_fill with save: true keeps it)."),
      timeoutMinutes: S.num("Minutes each deck may run (default 60; a whole chip with fill takes longer)."),
      cache: S.bool("Reuse a deck's earlier run when its inputs are the same (default true)."),
    }),
  },
  signoff_macro: {
    title: "Sign off macro",
    description: "Runs the PDK's foundry decks (Magic, KLayout, Netgen) on a saved hardened macro alone: its GDS in macros/<cell>/ exactly as saved, LVS against the standard cells' netlist and the macro's powered CDL. By default the DRC and LVS decks; checks picks others (antenna). The result is recorded in macros/<cell>/signoff.json while the macro keeps its content hash (a stale macro, changed after it was saved, is checked but not recorded). Returns each deck's summary and its first findings with what to do.",
    inputSchema: S.obj(
      {
        cell: S.str("The macro: the name of its folder in macros/."),
        checks: S.str("Comma-separated checks, e.g. drc-magic,lvs-netgen (default: every DRC and LVS deck of the package)."),
        timeoutMinutes: S.num("Minutes each deck may run (default 60)."),
      },
      ["cell"],
    ),
  },
  rf_layout: {
    title: "RF layout",
    description: "Draws an RF device as layout, or frames a layout with RF probe pads. action=device (default) {kind, ...} draws a spiral inductor (turns, innerDiameterUm, widthUm, spacingUm, topology single|symmetric, pgs, guardRing), a transformer or balun (topology interleaved|stacked, turnsPrimary, turnsSecondary, ctP, ctS), a CPW or microstrip line (lineKind, lengthUm, widthUm, gapUm, groundWidthUm, viaFence, viaPitchUm, bend) or a MOM capacitor (fingers, lengthUm, widthUm, spacingUm, layers) on the package's top metals, with its first-order L, Q, SRF, k, Z0 or C. An empty layout (or place=replace) becomes it; otherwise it is placed beside as a sub-cell. A cell named that does not exist is made. action=probe_frame puts GSG (or GSGSG) probe pads, a ground ring and 45° launches around the cell's layout. The result is this server's session layout; save=true stores it. Then em_extract it.",
    inputSchema: S.obj(
      {
        action: S.str("device (default) or probe_frame.", { enum: ["device", "probe_frame"] }),
        cell: S.str("Cell name (default: the first cell; made when it does not exist)."),
        experiment: EXPERIMENT,
        kind: S.str("device: what to draw (default inductor).", { enum: ["inductor", "transformer", "line", "momcap"] }),
        place: S.str("device: auto (default: the layout when empty, else beside it), replace or beside.", { enum: ["auto", "replace", "beside"] }),
        name: S.str("device: the device cell's name."),
        nets: S.map("string", "device: pin -> net (inductor p, n, ct, gnd; transformer p1, p2, s1, s2, ctp, cts; line in, out, gnd; momcap p, n)."),
        freqGhz: S.num("device: frequency of the Q / loss estimate, GHz."),
        keepoutUm: S.num("device: keep-out margin around it, µm."),
        turns: S.num("inductor: turns (halves allowed)."),
        innerDiameterUm: S.num("inductor, transformer: inner diameter, µm."),
        widthUm: S.num("inductor, transformer, line, momcap: conductor width, µm."),
        spacingUm: S.num("inductor, transformer, momcap: spacing between turns or fingers, µm."),
        topology: S.str("inductor: single or symmetric (with a centre tap); transformer: interleaved or stacked.", { enum: ["single", "symmetric", "interleaved", "stacked"] }),
        pgs: S.bool("inductor: patterned ground shield under it."),
        guardRing: S.bool("inductor: substrate guard ring around it."),
        turnsPrimary: S.num("transformer: primary turns."),
        turnsSecondary: S.num("transformer: secondary turns."),
        ctP: S.bool("transformer: centre tap on the primary."),
        ctS: S.bool("transformer: centre tap on the secondary."),
        lineKind: S.str("line: cpw (default) or microstrip.", { enum: ["cpw", "microstrip"] }),
        lengthUm: S.num("line, momcap: length, µm."),
        gapUm: S.num("line: signal-to-ground gap, µm; probe_frame: least core-to-pad distance, µm."),
        groundWidthUm: S.num("line: ground strip width, µm."),
        viaFence: S.bool("line: via fence along the grounds."),
        viaPitchUm: S.num("line: via fence pitch, µm."),
        bend: S.bool("line: a 45° chamfered bend."),
        fingers: S.num("momcap: finger count."),
        layers: S.arr(S.str("Layer name."), "momcap: the metals it stacks."),
        pattern: S.str("probe_frame: GSG (default) or GSGSG.", { enum: ["GSG", "GSGSG"] }),
        sides: S.arr(S.str("Edge.", { enum: ["W", "E"] }), "probe_frame: the edges with RF probes (default W and E)."),
        pitchUm: S.num("probe_frame: probe pitch, µm (default 100)."),
        padSizeUm: S.num("probe_frame: pad size, µm (default 60)."),
        signalsW: S.arr(S.str("Net."), "probe_frame: core nets on the West signal pads, bottom to top."),
        signalsE: S.arr(S.str("Net."), "probe_frame: core nets on the East signal pads, bottom to top."),
        dcN: S.arr(S.str("Net."), "probe_frame: DC pads on the North edge, left to right."),
        dcS: S.arr(S.str("Net."), "probe_frame: DC pads on the South edge, left to right."),
        ground: S.str("probe_frame: the core's ground net (default: guessed from its ports)."),
        traceUm: S.num("probe_frame: signal trace width, µm."),
        ringUm: S.num("probe_frame: ground ring width, µm."),
        save: S.bool("Store the layout as the cell's (default false: this server's session layout)."),
      },
      [],
    ),
  },
  em_extract: {
    title: "EM extraction",
    description: "Extracts a cell's layout (the session layout from rf_layout or patch_layout, else the saved one) for L, R, Q and self-resonance against frequency, and can put the model into a schematic. solver=fasthenry (default; partial-inductance field solution, then a physical R, L, C, K model fitted to it over the sweep: exact DC from the deck, skin and proximity ladder, oxide and substrate shunts, inter-turn C, eddy loops), rlc (closed-form RLCK extraction, no solver needed), openems (full-wave S-parameters) or palace (deck only). A solver that is not installed writes its deck to outDir and says how to install it. insertInto puts the model into that cell's schematic: model=physical (default for fasthenry and rlc) as an imported-subcircuit block whose resistors make thermal noise, or model=sparam as an S-parameter block (noiseless); connections wires the block's pins (the layout's pin names; p1..pN for sparam) to nets. Inserting again refreshes the same block.",
    inputSchema: S.obj(
      {
        cell: CELL,
        experiment: EXPERIMENT,
        solver: S.str("fasthenry (default), rlc, openems or palace.", { enum: ["fasthenry", "rlc", "openems", "palace"] }),
        fStartGhz: S.num("Sweep start, GHz (default 0.1)."),
        fStopGhz: S.num("Sweep stop, GHz (default 20)."),
        points: S.num("Frequency points."),
        fGhz: S.num("rlc: skin-effect frequency, GHz (default the sweep's geometric centre)."),
        substrateC: S.bool("fasthenry: add the extraction's substrate shunts at the pins (default true)."),
        exportOnly: S.bool("Write the deck without running the solver."),
        outDir: S.str("Write the deck, the result (Touchstone, Zc.mat) and the models here (inside the project or the server's output folder). A relative path starts at the output folder (--out, else <project>/tapeout)."),
        insertInto: S.str("Put the model into this cell's schematic."),
        model: S.str("insertInto: physical (R, L, C, K; noisy like the real coil) or sparam (S-parameter fit; noiseless).", { enum: ["physical", "sparam"] }),
        connections: S.map("string", "insertInto: block pin -> net."),
      },
      [],
    ),
  },
  build_tapeout_bundle: {
    title: "Tapeout bundle",
    description: "Generates the tapeout bundle for a cell: GDSII, LEF, Liberty .lib, SPICE (+ PEX), CACE YAML from specs, datasheet (HTML/Markdown), SHA-256 manifest and the shuttle precheck, packed into one ZIP written to the output folder. A core placed in a shuttle harness (the harness tool) also gets the shuttle's repository files at its paths (for Tiny Tapeout: gds/<top>.gds, lef/<top>.lef, src/project.v, info.yaml, docs/info.md), and the bundle goes to that shuttle by default.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      shuttle: S.str(`Shuttle: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}`),
      outDir: S.str("Folder for the ZIP (must stay inside the project or configured --out folder; default: <project>/tapeout). A relative path starts at the output folder (--out, else <project>/tapeout)."),
      title: S.str("Project title in the bundle and the shuttle's files (info.yaml, the datasheet; default: the project's name)."),
      author: S.str("Author."),
      description: S.str("Design description."),
      uses: S.map("string", "Harness pin -> what it carries, for the shuttle's pin table (docs/info.md), e.g. {\"ua[0]\": \"photodiode current in\"} (default: the core net wired to it)."),
      clockMHz: S.num("Clock frequency in MHz for the shuttle's files (Tiny Tapeout's clock_hz) when the design wires the frame's clock pin (default: the pulse or sine its test bench drives that net with)."),
      top: S.str("Top cell name in the files (default: the layout's name; a shuttle harness may require a form such as tt_um_<name>)."),
      signoff: S.bool("Run the foundry's DRC and LVS decks on the layout and give their results to the precheck (default: the results of generate_and_verify_layout signoff=true on this same layout, when there are any)."),
    }),
  },
  export_design: {
    title: "Export design",
    description: "Exports a single format for a cell: spice (SPICE netlist), xschem (.sch/.sym), cace (cace.yaml + testbench .sch templates), gds (GDSII), oasis (OASIS), lef (LEF abstract), or lib (Liberty timing); or for the project: lyp (the package's layers as KLayout layer properties, to open a GDS export with names and colours) and librelane (the Digital workspace's RTL as a LibreLane design folder: config.json, src/, the SDC and pin_order.cfg, with top, clockMHz and utilization or dieUm). Returns text content for text formats or writes files inside the project / configured --out folder.",
    inputSchema: S.obj(
      {
        format: S.str("Export format.", { enum: ["spice", "xschem", "cace", "gds", "oasis", "lef", "lib", "lyp", "librelane"] }),
        top: S.str("librelane: the top module (default: the Digital workspace's)."),
        clockMHz: S.num("librelane: the clock when the SDC gives none (default the Digital workspace's, else 50 MHz)."),
        utilization: S.num("librelane: the cells' share of the core, 0 to 1 (default 0.5, as Harden)."),
        dieUm: S.tuple(S.num("µm"), 2, "librelane: a fixed outline [width, height] in µm instead of utilization."),
        cell: CELL,
        experiment: EXPERIMENT,
        outDir: S.str("Output folder (must stay inside the project or configured --out folder). A relative path starts at the output folder (--out, else <project>/tapeout)."),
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
    description: "Design branches for safe what-if exploration, kept in the project folder (.latchworks/experiments/, so a later session finds them; in memory without a folder). action=fork {name, note?, from?} copies the live project (or another experiment); other tools take experiment:<name> to edit/simulate it. list · compare {name, cell?, simulate?} gives the structural diff vs live plus spec metric deltas (simulate=true runs both nominally) and a verdict · promote {name} makes it the live project · drop {name}.",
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
  pin_versions: {
    title: "Pin versions",
    description: "The versions the project is pinned to (the Latchworks version, the PDK's in pdk.version, simulators and sign-off programs) and what differs on this computer, as cli pins does. action=show (default) · freeze (\"Tapeout freeze\": pin everything installed now, the PDK included) · clear (unpin). A pinned project's runs on other versions warn; freeze before a tapeout so the bundle can be reproduced.",
    inputSchema: S.obj({
      action: S.str("show, freeze or clear.", { enum: ["show", "freeze", "clear"] }),
    }),
  },
  pcells: {
    title: "Foundry PCells",
    description: "The package's foundry PCells, as cli pcells does: the Python and KLayout that draw them on this computer (or why none, with the fix), the devices the package draws with a foundry PCell, and the project's cells in pcells/ (each with its parameters and the Python, KLayout and library that drew it; a note when it is damaged or from another library version). Without a runtime those devices are drawn by Latchworks' own generator; cells already in pcells/ still place, check and sign off.",
    inputSchema: S.obj({}),
  },
  plugins: {
    title: "Plug-ins",
    description: "Plug-ins on this computer (PDK packages, device symbols, tools, agent skills, Tcl scripts) and the marketplaces they come from, as cli plugins and cli plugin check do. action=list (default: what is installed, each marketplace's plug-ins and their updates; offline: as last read) · install (id; marketplace to choose one) · update (id, or every plug-in) · remove (id) · add_marketplace (source: a git address, or a folder inside the project) · remove_marketplace (marketplace) · check (dir: a plug-in folder inside the project; its findings and the SHA-256 a marketplace pins). Install checks the pinned SHA-256 and the plug-in's requires first. Only the official marketplace is reviewed by the Latchworks maintainers: install from another only what the user asked for.",
    inputSchema: S.obj({
      action: S.str("list, install, update, remove, add_marketplace, remove_marketplace or check.", { enum: ["list", "install", "update", "remove", "add_marketplace", "remove_marketplace", "check"] }),
      id: S.str("install, update, remove: the plug-in's id."),
      marketplace: S.str("install, update: the marketplace to take it from; remove_marketplace: its name; list: show only it."),
      source: S.str("add_marketplace: a git address (https://…) or a folder inside the project holding marketplace.json."),
      dir: S.str("check: the plug-in's folder (holding latchworks-plugin.json), inside the project folder."),
      offline: S.bool("list: the marketplaces as last read, without fetching them."),
    }),
  },
};

const editDistance = (a: string, b: string): number => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1].toLowerCase() === b[j - 1].toLowerCase() ? 0 : 1));
  return d[a.length][b.length];
};

/** Arguments agents give one tool that another does the work of, keyed by tool, then the argument's letters in lower case. */
const MISPLACED_ARGS: Record<string, Record<string, string>> = {
  run_sim: Object.fromEntries(["pex", "afterlayout", "extraction"].map((k) => [k, "run_sim simulates after layout with postLayout: true (pexMode chooses the extraction); generate_and_verify_layout with simulate: true gives the specs before and after layout, with the deltas."])),
  patch_schematic: { create: "patch_schematic creates a cell that does not exist yet: give its name as cell alone." },
  // Other tools' list verbs (set_specs' upsert): this one takes an action and the list.
  set_layout_constraints: Object.fromEntries(["upsert", "add", "set", "items", "constraint", "update"].map((k) => [k, 'set_layout_constraints takes action ("add", "update", "replace", "remove" or "clear") and constraints: [...] (ids for remove).'])),
};

/**
 * Where a top-level argument a tool refused belongs: a known slip, else the one to three other tools
 * whose schema takes an argument of that name.
 */
export function misplacedArgHint(tool: string, keys: string[]): string {
  const hints = keys.map((k) => {
    const known = MISPLACED_ARGS[tool]?.[k.toLowerCase().replace(/[^a-z0-9]/g, "")];
    if (known) return known;
    const others = Object.entries(TOOL_SCHEMAS)
      .filter(([n, s]) => n !== tool && Object.hasOwn((s.inputSchema.properties ?? {}) as object, k))
      .map(([n]) => n);
    return others.length && others.length <= 3 ? `${others.join(", ")} take${others.length === 1 ? "s" : ""} ${k}.` : "";
  });
  return [...new Set(hints.filter(Boolean))].join(" ");
}

/**
 * The argument keys a tool's schema does not declare (where it is strict), each with where it
 * is and the declared keys it may have meant: "specs (did you mean upsert?)". Empty when every
 * key is known.
 */
export function unknownArgKeys(schema: Record<string, unknown> | undefined, value: unknown, path = ""): string[] {
  if (!schema || value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? value.flatMap((v, i) => unknownArgKeys(items, v, `${path}[${i}]`)) : [];
  }
  if (typeof value !== "object" || schema.type !== "object") return [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: string[] = [];
  // Keys with no near match, listed together and followed once by the keys this level takes.
  const plain: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const at = path ? `${path}.${k}` : k;
    if (props[k]) out.push(...unknownArgKeys(props[k], v, at));
    else if (schema.additionalProperties === false) {
      // A near spelling, or one name inside the other (`tolerance` holds `to`: only names of three letters or more).
      const inside = (a: string, b: string) => a.length >= 3 && b.toLowerCase().includes(a.toLowerCase());
      const spelt = Object.keys(props).map((n) => ({ n, d: editDistance(k, n) })).filter((x) => x.d <= Math.max(2, Math.floor(k.length / 3)) || inside(k, x.n) || inside(x.n, k));
      // Else a property of the value's own type whose description names the key as a word (`tolerance: 1`
      // for `at`: "settling tolerance %"; not `specs: [...]` for a string whose description mentions specs).
      const bare = k.replace(/[^A-Za-z0-9]/g, "");
      const word = bare.length >= 4 ? new RegExp(`\\b${bare}\\b`, "i") : undefined;
      const kind = Array.isArray(v) ? "array" : v === null ? "null" : typeof v === "number" ? "number" : typeof v;
      const sameType = (t: unknown) => t === kind || (t === "integer" && kind === "number");
      const described = spelt.length || !word ? [] : Object.entries(props).filter(([, p]) => sameType(p.type) && typeof p.description === "string" && word.test(p.description)).map(([n]) => ({ n, d: Infinity }));
      const near = (spelt.length ? spelt : described).sort((a, b) => a.d - b.d).slice(0, 2);
      // A value given as a key: `add: [...]` where the schema takes `action: "add"`. Not when that
      // key is given too, a one-letter key, or a key one edit from a property's name (`x` for
      // `dx`, not `axis: "x"`); the value as the schema spells it.
      const obj = value as Record<string, unknown>;
      const hit = k.length > 1 && !near.some((x) => x.d <= 1)
        ? Object.entries(props).flatMap(([name, p]) => (name in obj || !Array.isArray(p.enum) ? [] : (p.enum as unknown[]).filter((e): e is string => typeof e === "string" && e.toLowerCase() === k.toLowerCase()).map((e) => ({ name, e })))).at(0)
        : undefined;
      if (hit) {
        out.push(`${at} (a value of ${path ? `${path}.${hit.name}` : hit.name}: give ${hit.name}: "${hit.e}"; known: ${Object.keys(props).join(", ")})`);
        continue;
      }
      if (near.length) out.push(`${at} (did you mean ${near.map((x) => (path ? `${path}.${x.n}` : x.n)).join(" or ")}?)`);
      else plain.push(at);
    } else if (typeof schema.additionalProperties === "object") out.push(...unknownArgKeys(schema.additionalProperties as Record<string, unknown>, v, at));
  }
  if (plain.length) out.push(`${plain.join(", ")}${Object.keys(props).length ? ` (known: ${Object.keys(props).join(", ")})` : ""}`);
  return out;
}

const isTuple = (schema: Record<string, unknown>) => typeof schema.minItems === "number" && schema.minItems === schema.maxItems;
/** One value a list of `items` could hold: text for text (a number is read as its text), a number for numbers. */
const isScalarOf = (items: Record<string, unknown>, v: unknown) =>
  items.type === "string" ? typeof v === "string" || typeof v === "number" : items.type === "number" || items.type === "integer" ? typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) : items.type === "boolean" ? typeof v === "boolean" : false;

/**
 * One item given where the schema takes a list of them (`upsert: {name, kind, ...}`, `remove:
 * "gain"`, `nets: "vout"`), at any depth, made a list of that one item: a tool reading only lists
 * would otherwise drop it (and act on every net) or fail on it. An object is one item when it has
 * a key the item's schema names; one value when the items are of its kind (a boolean is no text).
 * A fixed-length list (a box, a band) is never made from one item, and a box given as an object is
 * left to the tool, which reads both.
 */
export function wrapLoneItems(schema: Record<string, unknown> | undefined, value: unknown): unknown {
  if (!schema || value === null || value === undefined) return value;
  // Text given as a number or a boolean is read as its text (`net: 0` is the net "0"), as a number may be given as text.
  if (schema.type === "string" && !schema.enum && !TOOL_READS.has(schema) && (typeof value === "number" || typeof value === "boolean")) return String(value);
  if (schema.type === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    if (!items) return value;
    if (Array.isArray(value)) {
      // One inner list given flat where the schema takes a list of lists (`blockRows: ["X1", "X2"]`
      // for one row, `pairs: ["M1", "M2"]` for one pair): that one list, not one list per item.
      if (items.type === "array" && value.length && value.every((v) => !Array.isArray(v))) return [wrapLoneItems(items, value)];
      return value.map((v) => wrapLoneItems(items, v));
    }
    if (isTuple(schema)) return value;
    const props = (items.properties ?? {}) as Record<string, unknown>;
    const one = items.type === "object" ? typeof value === "object" && Object.keys(value as object).some((k) => k in props) : isScalarOf(items, value);
    return one ? [wrapLoneItems(items, value)] : value;
  }
  if (schema.type === "object" && typeof value === "object" && !Array.isArray(value)) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const extra = typeof schema.additionalProperties === "object" ? (schema.additionalProperties as Record<string, unknown>) : undefined;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, wrapLoneItems(props[k] ?? extra, v)]));
  }
  return value;
}

/**
 * Arguments given as a list where the schema takes one value, or as something other than a list
 * where it takes a list (after `wrapLoneItems`), which the tool would otherwise drop without a
 * word or fail on, each with where it is: "check = a list (give one string)", "ic = an object
 * (give a list)". Numbers, text and booleans pass for each other (a tool reads "20n" as a number),
 * an object where a number or a boolean is asked for is the tool's to read (`ac: {mag, phase}`,
 * `dc: {supply}`, `op: {on: false}`), and so is a point, or a box the tool reads as an object
 * (`boxOrObject`); an object where text is asked for (a name) is refused ("cell = an object (give
 * text)"). A fixed-length list of another length is refused ("band = 3 items (give 2)").
 */
export function badShapeArgs(schema: Record<string, unknown> | undefined, value: unknown, path = ""): string[] {
  if (!schema || value === null || value === undefined) return [];
  const type = schema.type;
  const at = path || "value";
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
    if (Array.isArray(value)) return [`${at} = a list (give one ${type === "integer" ? "number" : type})`];
    return type === "string" && typeof value === "object" && !TOOL_READS.has(schema) ? [`${at} = an object (give text)`] : [];
  }
  // A list or object where the schema has the other (a point as [x, y]) is left to the tool, which reads both.
  if (type === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    if (!Array.isArray(value)) {
      if (BOX_OBJECTS.has(schema) && typeof value === "object") return [];
      const what = typeof value === "object" ? "an object" : typeof value === "string" ? "text" : `a ${typeof value}`;
      const of = items?.type === "object" ? ` of {${Object.keys((items.properties ?? {}) as object).slice(0, 4).join(", ")}}` : items?.type ? ` of ${items.type === "integer" ? "number" : items.type}s` : "";
      return [`${at} = ${what} (give a list${of})`];
    }
    if (isTuple(schema) && value.length !== schema.minItems) return [`${at} = ${value.length} item${value.length === 1 ? "" : "s"} (give ${schema.minItems})`];
    return items ? value.flatMap((v, i) => badShapeArgs(items, v, `${path}[${i}]`)) : [];
  }
  if (type === "object") {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    // A switch alone for an analysis (`tran: true`), and a point as [x, y], are read by the tool; any other value is not an object's.
    if (typeof value === "boolean" && "on" in props) return [];
    if (Array.isArray(value) && "x" in props) return [];
    if (typeof value !== "object" || Array.isArray(value)) {
      const what = Array.isArray(value) ? "a list" : typeof value === "string" ? "text" : `a ${typeof value}`;
      const keys = Object.keys(props);
      return [`${at} = ${what} (give an object${keys.length ? ` {${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ", …" : ""}}` : ""})`];
    }
    const extra = typeof schema.additionalProperties === "object" ? (schema.additionalProperties as Record<string, unknown>) : undefined;
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => badShapeArgs(props[k] ?? extra, v, path ? `${path}.${k}` : k));
  }
  return [];
}

/**
 * Required arguments left out, at any depth, each with where it is and what it is (the start of its
 * description): "to (Target PDK id)", "nodeset[0].net (Net name)". The tool would otherwise read
 * them as missing values and fail inside, or name "undefined".
 */
export function missingArgs(schema: Record<string, unknown> | undefined, value: unknown, path = ""): string[] {
  if (!schema || value === null || value === undefined) return [];
  if (schema.type === "array" && Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? value.flatMap((v, i) => missingArgs(items, v, `${path}[${i}]`)) : [];
  }
  if (schema.type !== "object" || typeof value !== "object" || Array.isArray(value)) return [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const v = value as Record<string, unknown>;
  const at = (k: string) => (path ? `${path}.${k}` : k);
  const what = (k: string) => {
    const d = String(props[k]?.description ?? "").split(/(?<=\.)\s|[:(]/)[0].replace(/\.$/, "").trim();
    return d && d.length <= 60 ? ` (${d})` : "";
  };
  const missing = ((schema.required ?? []) as string[]).filter((k) => v[k] === undefined || v[k] === null).map((k) => `${at(k)}${what(k)}`);
  return [...missing, ...Object.entries(v).flatMap(([k, x]) => (props[k] ? missingArgs(props[k], x, at(k)) : []))];
}

/**
 * Arguments whose value is not one the schema's enum offers, each with where it is and the
 * values it may take: "matrix.supplies[0] = 3 (one of min, nom, max)". A value the tool would
 * otherwise drop silently is refused instead.
 */
/**
 * `value` with each enum value in the schema's own spelling: `badEnumArgs` takes "LUMPED" for
 * "lumped", so a tool comparing with === reads what was meant instead of falling to its default.
 */
export function canonicalEnums(schema: Record<string, unknown> | undefined, value: unknown): unknown {
  if (!schema || value === null || value === undefined) return value;
  if (Array.isArray(schema.enum)) {
    if (typeof value !== "string") return value;
    const hit = (schema.enum as unknown[]).find((e) => typeof e === "string" && e.toLowerCase() === value.toLowerCase());
    return hit ?? value;
  }
  if (Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? value.map((v) => canonicalEnums(items, v)) : value;
  }
  if (typeof value !== "object" || schema.type !== "object") return value;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, props[k] ? canonicalEnums(props[k], v) : v]));
}

export function badEnumArgs(schema: Record<string, unknown> | undefined, value: unknown, path = ""): string[] {
  if (!schema || value === null || value === undefined) return [];
  if (Array.isArray(schema.enum)) {
    const ok = (schema.enum as unknown[]).some((e) => e === value || (typeof e === "string" && typeof value === "string" && e.toLowerCase() === value.toLowerCase()));
    return ok ? [] : [`${path || "value"} = ${JSON.stringify(value)} (one of ${(schema.enum as unknown[]).join(", ")})`];
  }
  if (Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? value.flatMap((v, i) => badEnumArgs(items, v, `${path}[${i}]`)) : [];
  }
  if (typeof value !== "object" || schema.type !== "object") return [];
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (props[k] ? badEnumArgs(props[k], v, path ? `${path}.${k}` : k) : []));
}
