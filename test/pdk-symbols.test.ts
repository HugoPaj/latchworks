// Symbols in the package (docs/pdk-package-format.md, "Symbols"; core/model/pdk-symbol.ts): a custom
// package ("symsky", SKY130's pdk.json) gives its NMOS the foundry's xschem symbol as
// `symbols/nfet_01v8.sym` and its high-resistance poly resistor a JSON symbol, and every consumer
// uses them: the loader reads them in, the pins (connectivity: a wire to the symbol's drain joins it,
// one to the kind's drain does not), the outline, the text slots and label placement, the SVG an
// agent sees, xschem export (the labels on the foundry symbol's own pins) and import back, the
// MCP server's schematic tools, and `pdk check`, which names a broken symbol, a missing one and a
// pin the symbol lacks. A device without a symbol keeps today's drawing.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { renderSchematicSvg } from "../core/agent-svg.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { labelInputs, placeLabels } from "../core/model/label-place.ts";
import { deviceSymbol, readXschemSymbol, symbolProblems } from "../core/model/pdk-symbol.ts";
import { localPins, partBox, sideLabels, type Env } from "../core/model/symbols.ts";
import type { Cell, Part, Project } from "../core/model/types.ts";
import { exportXschem, importXschem } from "../core/model/xschem.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc } from "../tools/mcp-server.ts";

const root = mkdtempSync(join(tmpdir(), "latchworks-pdk-symbols-"));
const saved = { pdks: process.env.LATCHWORKS_CUSTOM_PDKS_DIR, cache: process.env.LATCHWORKS_CACHE };
process.env.LATCHWORKS_CUSTOM_PDKS_DIR = join(root, "pdks");
process.env.LATCHWORKS_CACHE = join(root, "cache");
after(() => {
  for (const [k, v] of [["LATCHWORKS_CUSTOM_PDKS_DIR", saved.pdks], ["LATCHWORKS_CACHE", saved.cache]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

// SKY130's nfet_01v8.sym as xschem's library has it (its K block spans lines; pins on the right).
const NFET_SYM = `v {xschem version=3.4.5 file_version=1.2}
G {}
K {type=nmos
format="@spiceprefix@name @pinlist @model L=@L W=@W nf=@nf"
template="name=M1 L=0.15 W=1 nf=1 model=nfet_01v8 spiceprefix=X"}
V {}
S {}
E {}
L 4 5 30 20 30 {}
L 4 20 20 20 30 {}
L 4 5 -30 20 -30 {}
L 4 20 -30 20 -20 {}
L 4 -20 0 -10 0 {}
L 4 5 -27.5 5 27.5 {}
L 4 -2.5 -22.5 -2.5 22.5 {}
L 4 5 0 20 0 {}
P 4 4 12.5 0 7.5 -2.5 7.5 2.5 12.5 0 {fill=true}
A 4 -6.25 0 3.75 270 180 {}
B 5 17.5 27.5 22.5 32.5 {name=S dir=inout }
B 5 -22.5 -2.5 -17.5 2.5 {name=G dir=in }
B 5 17.5 -32.5 22.5 -27.5 {name=D dir=inout }
B 5 17.5 -2.5 22.5 2.5 {name=B dir=in }
T {@W / @L} 7.5 -17.5 0 0 0.2 0.2 {}
T {@name} 27.5 -12.5 0 0 0.2 0.2 {}
T {D} 25 -27.5 0 0 0.15 0.15 {layer=7}
`;

// A resistor drawn as a box, longer than the kind's, with its substrate pin on the left.
const RES_JSON = {
  shapes: [
    { type: "rect", x: -8, y: -24, w: 16, h: 48 },
    { type: "line", x1: 0, y1: -40, x2: 0, y2: -24 },
    { type: "line", x1: 0, y1: 24, x2: 0, y2: 40 },
    { type: "line", x1: -20, y1: 0, x2: -8, y2: 0 },
  ],
  pins: [
    { name: "plus", x: 0, y: -40 },
    { name: "minus", x: 0, y: 40 },
    { name: "substrate", x: -20, y: 0 },
  ],
  text: { name: [14, -6], value: [14, 7] },
};

const raw = JSON.parse(readFileSync(new URL("../pdks/sky130/pdk.json", import.meta.url), "utf8"));
const ID = "symsky";
function install(id: string, devices: (d: any) => any, files: Record<string, string>, extra: Record<string, unknown> = {}) {
  const dir = join(root, "pdks", id);
  mkdirSync(join(dir, "symbols"), { recursive: true });
  writeFileSync(join(dir, "pdk.json"), JSON.stringify({ ...raw, id, devices: raw.devices.map(devices), ...extra }));
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, "symbols", f), t);
  return dir;
}
install(ID, (d: any) => (d.id === "nfet_01v8" ? { ...d, symbol: "nfet_01v8" } : d.id === "res_high_po" ? { ...d, symbol: "res_box" } : d), { "nfet_01v8.sym": NFET_SYM, "res_box.json": JSON.stringify(RES_JSON) });
const pdk = loadPdk(ID);

function project(parts: Part[], wires: Cell["wires"] = []): { project: Project; cell: Cell; env: Env } {
  const cell: Cell = { id: "c1", name: "top", parts, wires, sim: { op: true } as Cell["sim"] };
  const project = { format: "latchworks.project/0", name: "p", pdk: { id: ID, version: pdk.version }, corner: "tt", cells: [cell] } as Project;
  return { project, cell, env: { pdk, project } };
}
const nfet = (x = 100, y = 100, extra: Partial<Part> = {}): Part => ({ id: "m1", kind: "device", device: "nfet_01v8", x, y, rot: 0, flip: false, name: "M1", params: { w: 1, l: 0.15, nf: 1, m: 1 }, ...extra });

test("the loader reads the package's symbols/ files: the .sym as its text, the .json parsed; pdk.json's own entry wins", () => {
  assert.equal((pdk.symbols?.nfet_01v8 as { file?: string }).file, "symbols/nfet_01v8.sym");
  assert.deepEqual((pdk.symbols?.res_box as typeof RES_JSON).pins, RES_JSON.pins);
  install("symsky-inline", (d: any) => (d.id === "nfet_01v8" ? { ...d, symbol: "nfet_01v8" } : d), { "nfet_01v8.sym": NFET_SYM }, { symbols: { nfet_01v8: RES_JSON } });
  assert.deepEqual((loadPdk("symsky-inline").symbols?.nfet_01v8 as typeof RES_JSON).pins, RES_JSON.pins);
  // Without a symbols folder nothing is added.
  assert.equal(loadPdk("sky130").symbols, undefined);
});

test("an xschem .sym reads as a symbol: its drawing, its pins at their boxes' centres, @name and the size as text slots", () => {
  const { symbol, problems } = readXschemSymbol(NFET_SYM);
  assert.deepEqual(problems, []);
  assert.deepEqual(symbol.pins, [
    { name: "S", x: 20, y: 30 },
    { name: "G", x: -20, y: 0 },
    { name: "D", x: 20, y: -30 },
    { name: "B", x: 20, y: 0 },
  ]);
  assert.equal(symbol.shapes.filter((s) => s.type === "line").length, 8 + 12, "eight lines and the arc's twelve segments");
  assert.equal(symbol.shapes.filter((s) => s.type === "polygon").length, 1, "the filled arrow");
  assert.deepEqual(symbol.text, { name: [27.5, -12.5], value: [7.5, -17.5] });
  assert.ok(!symbol.shapes.some((s) => s.type === "text"), "the pin letter is left to the editor");
  assert.match(readXschemSymbol("v {}\nL 4 0 0 10 0 {}\n").problems.join(), /no pins/);
});

test("pins, outline and label slots come from the package symbol; a device without one keeps its kind's", () => {
  const { env } = project([]);
  const m = nfet();
  assert.deepEqual(localPins(m, env), [
    { name: "d", x: 20, y: -30 },
    { name: "g", x: -20, y: 0 },
    { name: "s", x: 20, y: 30 },
    { name: "b", x: 20, y: 0 },
  ]);
  assert.deepEqual(partBox(m, env), { x1: 80, y1: 70, x2: 120, y2: 130 }, "the drawing and the pins' anchors");
  assert.deepEqual(sideLabels(m, env)?.at, { name: [27.5, -12.5], sub: [7.5, -17.5] });
  const r: Part = { id: "r1", kind: "device", device: "res_high_po", x: 0, y: 0, rot: 1, flip: false, name: "R1", params: { w: 0.35, l: 5, m: 1 } };
  assert.deepEqual(localPins(r, env), [
    { name: "p", x: 0, y: -40 },
    { name: "n", x: 0, y: 40 },
    { name: "b", x: -20, y: 0 },
  ]);
  assert.deepEqual(sideLabels(r, env)?.at, { name: [14, -6], sub: [14, 7] });
  // The PMOS has none: the kind's pins, outline and labels, as in SKY130 itself.
  const p: Part = { ...nfet(), id: "m2", device: "pfet_01v8", name: "M2" };
  const sky: Env = { pdk: loadPdk("sky130"), project: env.project };
  assert.deepEqual(localPins(p, env), localPins(p, sky));
  assert.deepEqual(partBox(p, env), partBox(p, sky));
  assert.deepEqual(sideLabels(p, env), sideLabels(p, sky));
});

test("connectivity joins a wire at the symbol's pin, not at the kind's, through rotation and mirroring", () => {
  for (const [rot, flip] of [[0, false], [1, false], [2, true], [3, true]] as const) {
    const m = nfet(100, 100, { rot, flip });
    const pinAt = (lx: number, ly: number) => {
      let x = flip ? -lx : lx;
      let y = ly;
      for (let i = 0; i < rot; i++) [x, y] = [-y, x];
      return { x: 100 + x, y: 100 + y };
    };
    const d = pinAt(20, -30);
    const old = pinAt(0, -30);
    const { cell, env } = project(
      [m, { id: "l1", kind: "label", x: d.x + 40, y: d.y, rot: 0, flip: false, name: "out" }, { id: "l2", kind: "label", x: old.x - 40, y: old.y - 40, rot: 0, flip: false, name: "stray" }],
      [
        { id: "w1", x1: d.x, y1: d.y, x2: d.x + 40, y2: d.y },
        { id: "w2", x1: old.x, y1: old.y, x2: old.x - 40, y2: old.y - 40 },
      ],
    );
    const conn = connectivity(cell, env);
    assert.equal(conn.byPin.get("m1.d")?.name, "out", `rot ${rot} flip ${flip}`);
    assert.notEqual(conn.byPin.get("m1.d")?.name, "stray");
  }
});

test("the SVG an agent sees draws the package's shapes and places the names clear of the symbol", () => {
  const { cell, env } = project([nfet()]);
  const svg = renderSchematicSvg(cell, env);
  assert.match(svg, /<line x1="5" y1="-27.5" x2="5" y2="27.5"\/>/, "the gate line of the foundry symbol");
  assert.match(svg, /<polygon points="12.5,0 7.5,-2.5 7.5,2.5"\/>/);
  assert.doesNotMatch(svg, /<line x1="-12" y1="-14" x2="-12" y2="14"\/>/, "not the kind's channel");
  const measure = (t: string) => t.length * 6;
  const { items, others } = labelInputs(cell.parts, env, (p) => partBox(p, env), measure);
  const at = placeLabels(items, others, [], measure).get(cell.parts[0])!.at;
  assert.deepEqual(at.name, [27.5, -12.5], "the name slot is clear, so the name stays there");
});

test("the MCP server's schematic view draws the package's symbol", async () => {
  const dir = join(root, "proj");
  const { project: p } = project([nfet()]);
  writeProjectDir(dir, p);
  const server = await createMcpServer({ projectDir: dir, log: () => {} });
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "render_view_svg", arguments: { view: "schematic", cell: "top" } } })) as { result?: { isError?: boolean; content: { text?: string }[] } };
  assert.ok(r.result && !r.result.isError, JSON.stringify(r));
  const svg = r.result.content.map((c) => c.text ?? "").join("");
  assert.match(svg, /x1=\\?"5\\?" y1=\\?"-27.5\\?" x2=\\?"5\\?" y2=\\?"27.5\\?"/, "the foundry symbol's gate line");
});

test("xschem export puts the net labels on the foundry symbol's own pins, and import reads them back on the same nets", () => {
  const m = nfet(100, 100);
  const { cell, env } = project(
    [m, { id: "g1", kind: "gnd", x: 120, y: 160, rot: 0, flip: false, name: "" }, { id: "l1", kind: "label", x: 160, y: 70, rot: 0, flip: false, name: "out" }, { id: "l2", kind: "label", x: 40, y: 100, rot: 0, flip: false, name: "in" }],
    [
      { id: "w1", x1: 120, y1: 70, x2: 160, y2: 70 },
      { id: "w2", x1: 80, y1: 100, x2: 40, y2: 100 },
      { id: "w3", x1: 120, y1: 130, x2: 120, y2: 160 },
      { id: "w4", x1: 120, y1: 100, x2: 120, y2: 130 },
    ],
  );
  const conn = connectivity(cell, env);
  assert.deepEqual(["d", "g", "s", "b"].map((p) => conn.byPin.get(`m1.${p}`)?.name), ["out", "in", "0", "0"]);
  const sch = exportXschem(cell, env)["top.sch"];
  // At ×3 on the sheet, the labels sit where nfet_01v8.sym has D (20, −30) and G (−20, 0).
  assert.match(sch, /C \{devices\/lab_pin\.sym\} 320 270 0 0 \{name=l\d+ lab=out\}/);
  assert.match(sch, /C \{devices\/lab_pin\.sym\} 280 300 0 0 \{name=l\d+ lab=in\}/);
  const back = importXschem({ "top.sch": sch, "nfet_01v8.sym": NFET_SYM }, pdk);
  const c2 = back.cells.find((c) => c.name === "top")!;
  const m2 = c2.parts.find((p) => p.kind === "device")!;
  const conn2 = connectivity(c2, { pdk, project: { ...project([]).project, cells: back.cells } });
  assert.deepEqual(["d", "g", "s", "b"].map((p) => conn2.byPin.get(`${m2.id}.${p}`)?.name), ["out", "in", "0", "0"]);
});

test("pdk check validates symbol files: one that does not parse, a missing symbol, a pin the symbol lacks, an extra pin", async () => {
  const good = await runCli(["pdk", "check", join(root, "pdks", ID), "--json"]);
  const goodReport = JSON.parse(good.stdout);
  assert.deepEqual(goodReport.findings.filter((f: { path: string }) => /symbol/.test(f.path)), [], good.stdout);
  const bad = install(
    "symsky-bad",
    (d: any) => (d.id === "nfet_01v8" ? { ...d, symbol: "nfet_01v8" } : d.id === "pfet_01v8" ? { ...d, symbol: "nowhere" } : d.id === "res_high_po" ? { ...d, symbol: "two_pins" } : d.id === "cap_mim_m3_1" ? { ...d, symbol: "broken" } : d.id === "cap_mim_m3_2" ? { ...d, symbol: "off_grid" } : d),
    {
      "nfet_01v8.sym": NFET_SYM.replace(/^B 5 17\.5 -2\.5.*$/m, "").replace("{name=S dir=inout }", "{name=S dir=inout }\nB 5 -22.5 17.5 -17.5 22.5 {name=extra}"),
      "two_pins.json": JSON.stringify({ shapes: [], pins: [{ name: "p", x: 0, y: -30 }, { name: "n", x: 0, y: 30 }] }),
      "off_grid.json": JSON.stringify({ shapes: [], pins: [{ name: "p", x: 0, y: -30 }, { name: "n", x: 0, y: 35 }] }),
      "broken.json": "{ not json",
    },
  );
  const r = await runCli(["pdk", "check", bad, "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const f = JSON.parse(r.stdout).findings as { severity: string; path: string; message: string; fix: string }[];
  const at = (path: string) => f.filter((x) => x.path === path);
  const dev = (id: string) => `devices[${raw.devices.findIndex((d: any) => d.id === id)}].symbol`;
  assert.match(at(dev("nfet_01v8")).map((x) => x.message).join(" "), /no pin for nfet_01v8's b \(bulk\)/);
  assert.match(at(dev("nfet_01v8")).map((x) => x.message).join(" "), /pins nfet_01v8 does not: extra/);
  assert.match(at(dev("pfet_01v8"))[0].message, /names symbol nowhere, which the package does not have/);
  assert.match(at("symbols.off_grid")[0].message, /pin n at \(0, 35\) is off the 10-unit grid/);
  assert.match(at(dev("res_high_po"))[0].message, /no pin for res_high_po's b \(substrate\)/);
  assert.match(at("symbols.broken")[0].message, /symbols\/broken\.json.*not valid JSON/);
  for (const x of f.filter((x) => /symbol/.test(x.path))) assert.ok(x.fix.length > 10, x.path);
  // A device whose symbol leaves a pin off is drawn from its kind, so nothing breaks.
  const loaded = loadPdk("symsky-bad");
  assert.equal(deviceSymbol(loaded, loaded.devices.find((d) => d.id === "nfet_01v8")), null);
  assert.equal(deviceSymbol(loaded, loaded.devices.find((d) => d.id === "pfet_01v8")), null);
  // The pure check of pdk.json alone sees inline symbols too.
  assert.deepEqual(symbolProblems({ symbols: { s: { shapes: [], pins: [] } }, devices: [] }).map((x) => x.path), ["symbols.s"]);
});
