// Comprehensive tests for Track 1: Desktop/Backend/Collab wiring
// - Custom PDK persistence (core/pdk-node.ts)
// - Multi-simulator engine wiring (analyses.ts, run.ts, dev-backend.ts)
// - Live ngspice gm/ID characterization RPC (dev-backend.ts on real sky130)
// - Native physical signoff tool detection & execution RPCs (dev-backend.ts)
// - Live collaboration CRDT schema sync for all Sections 1-2 fields (collab/shared.ts)

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as Y from "../app/node_modules/yjs/dist/yjs.mjs";
import { decodeResult } from "../app/src/bridge.ts";
import { SharedProject, writeProject } from "../app/src/collab/shared.ts";
import { simEngine, toAnalyses } from "../core/model/analyses.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { planRuns } from "../app/src/model/run.ts";
import type { Cell, Part, Project } from "../core/model/types.ts";
import { COMMUNITY_PDK_PRESETS } from "../core/pdk-migrate.ts";
import { customPdksDir, deleteCustomPdk, isBundledPdk, listCustomPdkIds, listPdkIds, loadPdk, saveCustomPdk } from "../core/pdk-node.ts";
import { createBackendServer, handlers } from "../tools/dev-backend.ts";

function makeCustomPdkJson(id: string, name = "Test Custom PDK"): string {
  const base = structuredClone(COMMUNITY_PDK_PRESETS.freepdk45);
  base.id = id;
  base.manifest.name = name;
  return JSON.stringify(base, null, 2);
}

function withTempCustomPdksDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const prev = process.env.LATCHWORKS_CUSTOM_PDKS_DIR;
  const dir = mkdtempSync(join(tmpdir(), "latchworks-custom-pdks-"));
  process.env.LATCHWORKS_CUSTOM_PDKS_DIR = dir;
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (prev === undefined) delete process.env.LATCHWORKS_CUSTOM_PDKS_DIR;
      else process.env.LATCHWORKS_CUSTOM_PDKS_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    });
}

// ---------- 1. Custom PDK persistence in core/pdk-node.ts ----------

test("core/pdk-node: custom PDK save, list, load, delete and reload survival", async () => {
  await withTempCustomPdksDir((dir) => {
    assert.equal(customPdksDir(), dir);
    assert.deepEqual(listCustomPdkIds(), []);
    assert.equal(isBundledPdk("sky130"), true);
    assert.equal(isBundledPdk("my-lab-28nm"), false);

    const saved = saveCustomPdk(makeCustomPdkJson("my-lab-28nm", "Lab 28nm CMOS"));
    assert.equal(saved.id, "my-lab-28nm");
    assert.equal(saved.manifest.name, "Lab 28nm CMOS");
    assert.ok(existsSync(join(dir, "my-lab-28nm", "pdk.json")));

    // Merged into listPdkIds() and loadable via loadPdk()
    assert.ok(listCustomPdkIds().includes("my-lab-28nm"));
    assert.ok(listPdkIds().includes("my-lab-28nm"));
    assert.ok(listPdkIds().includes("sky130"));

    const loaded = loadPdk("my-lab-28nm");
    assert.equal(loaded.manifest.name, "Lab 28nm CMOS");
    assert.equal(loaded.devices.length, saved.devices.length);

    // Delete removes it from disk and list
    assert.equal(deleteCustomPdk("my-lab-28nm"), true);
    assert.equal(deleteCustomPdk("my-lab-28nm"), false);
    assert.ok(!listPdkIds().includes("my-lab-28nm"));
    assert.throws(() => loadPdk("my-lab-28nm"), /No PDK package named/);
  });
});

test("core/pdk-node: rejects bundled overwrites, bundled deletes, invalid JSON and path traversal", async () => {
  await withTempCustomPdksDir(() => {
    // Reject overwriting or deleting bundled PDKs
    assert.throws(() => saveCustomPdk(makeCustomPdkJson("sky130")), /Cannot overwrite bundled PDK/);
    assert.throws(() => deleteCustomPdk("sky130"), /Cannot delete bundled PDK/);
    assert.throws(() => deleteCustomPdk("gf180mcu"), /Cannot delete bundled PDK/);

    // Reject path traversal and unsafe IDs
    for (const bad of ["../escape", "..", "a/b", "a\\b", ".hidden", "UPPER", "foo..bar"]) {
      assert.throws(() => saveCustomPdk(makeCustomPdkJson(bad)), /Invalid/);
      assert.throws(() => deleteCustomPdk(bad), /Invalid PDK id/);
      assert.throws(() => loadPdk(bad), /Invalid PDK id/);
    }

    // Reject malformed JSON / invalid schema
    assert.throws(() => saveCustomPdk("{not json"), /Invalid custom PDK/);
    assert.throws(() => saveCustomPdk(JSON.stringify({ id: "bad" })), /Invalid custom PDK/);
  });
});

// ---------- 2. Multi-simulator engine wiring (analyses.ts, run.ts, dev-backend.ts) ----------

test("analyses & run: engine defaults to ngspice and threads xyce/vacask into Plan", () => {
  const sky = loadPdk("sky130");
  const cell = inverterCell(sky);
  const project: Project = { format: "latchworks.project/0", name: "eng-test", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [cell] };
  const env = { pdk: sky, project };

  assert.equal(simEngine(cell.sim), "ngspice");
  assert.equal(toAnalyses(cell.sim).engine, "ngspice");
  assert.equal(planRuns(cell, env, { corner: "tt" }).engine, "ngspice");

  const xyceCell: Cell = { ...cell, sim: { ...cell.sim, engine: "xyce" } };
  assert.equal(simEngine(xyceCell.sim), "xyce");
  assert.equal(toAnalyses(xyceCell.sim).engine, "xyce");
  assert.equal(planRuns(xyceCell, env, { corner: "tt" }).engine, "xyce");

  const vacaskPlan = planRuns(xyceCell, env, { corner: "tt", engine: "vacask" });
  assert.equal(vacaskPlan.engine, "vacask");
});

test("dev-backend: listSimulators and simulate RPC with engine routing", async () => {
  const sims = (await handlers.listSimulators({})) as { id: string; available: boolean; capabilities: { harmonicBalance: boolean } }[];
  assert.deepEqual(
    sims.map((s) => s.id),
    ["ngspice", "xyce", "vacask"],
  );
  const ng = sims.find((s) => s.id === "ngspice")!;
  const xyce = sims.find((s) => s.id === "xyce")!;
  assert.equal(ng.available, true);
  assert.equal(xyce.capabilities.harmonicBalance, true);

  // Real ngspice simulation through simulate handler
  const sky = loadPdk("sky130");
  const cell = inverterCell(sky);
  const project: Project = { format: "latchworks.project/0", name: "sim-test", pdk: { id: sky.id, version: sky.version }, corner: "tt", cells: [cell] };
  const plan = planRuns(cell, { pdk: sky, project }, { corner: "tt" });
  const rawFrame = (await handlers.simulate({ pdkId: "sky130", netlist: plan.runs[0].netlist, engine: "ngspice" })) as Uint8Array;
  assert.ok(rawFrame instanceof Uint8Array);
  const decoded = decodeResult(rawFrame.buffer.slice(rawFrame.byteOffset, rawFrame.byteOffset + rawFrame.byteLength));
  assert.equal(decoded.ok, true);
  if (decoded.ok) {
    assert.ok(decoded.plots.length >= 1);
    assert.ok(decoded.plots[0].points >= 10);
  }

  // Unknown engine returns clean failureFrame
  const badFrame = (await handlers.simulate({ pdkId: "sky130", netlist: plan.runs[0].netlist, engine: "nonexistent" })) as Uint8Array;
  const bad = decodeResult(badFrame.buffer.slice(badFrame.byteOffset, badFrame.byteOffset + badFrame.byteLength));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /Unknown simulator engine/);

  // External engine when not installed returns clear failureFrame (never crashes)
  const prevXyce = process.env.LATCHWORKS_XYCE;
  process.env.LATCHWORKS_XYCE = "/nonexistent/path/to/Xyce";
  try {
    const xyceFrame = (await handlers.simulate({ pdkId: "sky130", netlist: plan.runs[0].netlist, engine: "xyce" })) as Uint8Array;
    const xyceRes = decodeResult(xyceFrame.buffer.slice(xyceFrame.byteOffset, xyceFrame.byteOffset + xyceFrame.byteLength));
    assert.equal(xyceRes.ok, false);
    if (!xyceRes.ok) assert.match(xyceRes.message, /Xyce is not installed/i);
  } finally {
    if (prevXyce === undefined) delete process.env.LATCHWORKS_XYCE;
    else process.env.LATCHWORKS_XYCE = prevXyce;
  }
});

// ---------- 3. Live ngspice gm/ID characterization RPC ----------

test("dev-backend: characterizeGmid runs live ngspice on sky130 (table + target sizing)", async () => {
  const res = (await handlers.characterizeGmid({
    pdkId: "sky130",
    device: "nfet_01v8",
    length: 0.3,
    vds: 0.9,
    corner: "tt",
    steps: 41,
  })) as { table: { source: string; pdkId: string; deviceId: string; l: number; vds: number; corner: string; vth: number; points: { gmId: number; idPerW: number }[] } };

  assert.equal(res.table.source, "ngspice");
  assert.equal(res.table.pdkId, "sky130");
  assert.equal(res.table.deviceId, "nfet_01v8");
  assert.equal(res.table.l, 0.3);
  assert.equal(res.table.corner, "tt");
  assert.ok(res.table.vth > 0.2 && res.table.vth < 1.2, `expected realistic Vth, got ${res.table.vth}`);
  assert.ok(res.table.points.length >= 10);

  // With targetGmid + targetId -> performs iterative ngspice sizing verification
  const sized = (await handlers.characterizeGmid({
    pdkId: "sky130",
    device: "nfet_01v8",
    length: 0.3,
    vds: 0.9,
    corner: "tt",
    steps: 41,
    targetGmid: 14,
    targetId: 20e-6,
  })) as { table: { source: string }; sizing: { w: number; l: number; m: number; id: number; gmId: number } };

  assert.equal(sized.table.source, "ngspice");
  assert.ok(sized.sizing);
  assert.ok(sized.sizing.w > 0);
  assert.equal(sized.sizing.l, 0.3);
  assert.ok(Math.abs(sized.sizing.gmId - 14) < 1.0);
});

// ---------- 4. Native physical signoff tool RPCs ----------

test("dev-backend: detectPhysicalTools & runPhysicalTool (unavailable + mock executable)", async () => {
  const tools = (await handlers.detectPhysicalTools({})) as Record<string, { name: string; available: boolean; role: string }>;
  for (const name of ["klayout", "magic", "netgen", "yosys", "openroad"]) {
    assert.equal(tools[name].name, name);
    assert.equal(typeof tools[name].available, "boolean");
    assert.equal(typeof tools[name].role, "string");
  }

  // Graceful unavailable response when tool binary is missing
  const prevPath = process.env.PATH;
  const prevKlayout = process.env.LATCHWORKS_KLAYOUT;
  const prevYosys = process.env.LATCHWORKS_YOSYS;
  const mockDir = mkdtempSync(join(tmpdir(), "latchworks-mock-tools-"));
  try {
    process.env.PATH = mockDir; // empty PATH so klayout is definitely not found
    delete process.env.LATCHWORKS_KLAYOUT;
    process.env.LATCHWORKS_SIGNOFF_TOOLS = ""; // nor bundled
    const missing = (await handlers.runPhysicalTool({
      tool: "klayout",
      action: "drc",
      pdkId: "sky130",
      cellName: "inv",
      gdsBase64: Buffer.from("mock").toString("base64"),
    })) as { ok: boolean; tool: string; available: boolean; findings: unknown[]; log: string };
    assert.equal(missing.ok, false);
    assert.equal(missing.tool, "klayout");
    assert.equal(missing.available, false);
    assert.deepEqual(missing.findings, []);
    assert.match(missing.log, /not installed/i);

    // Mock yosys executable to exercise full temp-dir execution, artifact collection, and cleanup.
    // The mock is a POSIX shell script, which Windows cannot execute directly.
    if (process.platform === "win32") return;
    const mockYosys = join(mockDir, "mock-yosys.sh");
    writeFileSync(
      mockYosys,
      [
        "#!/bin/sh",
        'if [ "$1" = "-V" ]; then echo "Yosys 0.45 (mock)"; exit 0; fi',
        'echo "Synthesizing top module"',
        'echo "Warning: mock timing check"',
        'echo \'{"modules":{"inv":{}}}\' > inv_netlist.json',
        'echo "module inv(input a, output y); endmodule" > inv_synth.v',
        "exit 0",
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(mockYosys, 0o755);
    process.env.LATCHWORKS_YOSYS = mockYosys;

    const ran = (await handlers.runPhysicalTool({
      tool: "yosys",
      action: "synth",
      pdkId: "sky130",
      cellName: "inv",
      verilog: "module inv(input a, output y); assign y = ~a; endmodule\n",
    })) as { ok: boolean; tool: string; available: boolean; findings: { severity: string; message: string }[]; log: string; artifacts?: Record<string, string> };

    assert.equal(ran.ok, true);
    assert.equal(ran.tool, "yosys");
    assert.equal(ran.available, true);
    assert.match(ran.log, /Synthesizing top module/);
    assert.ok(ran.findings.some((f) => f.severity === "warning" && f.message.includes("mock timing check")));
    assert.ok(ran.artifacts?.["netlist.json"]?.includes('"inv"'));
    assert.ok(ran.artifacts?.["synth.v"]?.includes("module inv"));
  } finally {
    process.env.PATH = prevPath;
    delete process.env.LATCHWORKS_SIGNOFF_TOOLS;
    if (prevKlayout === undefined) delete process.env.LATCHWORKS_KLAYOUT;
    else process.env.LATCHWORKS_KLAYOUT = prevKlayout;
    if (prevYosys === undefined) delete process.env.LATCHWORKS_YOSYS;
    else process.env.LATCHWORKS_YOSYS = prevYosys;
    rmSync(mockDir, { recursive: true, force: true });
  }
});

// ---------- 5. dev-backend custom PDK RPCs over live HTTP server ----------

test("dev-backend HTTP server: saveCustomPdk, listPdks, deleteCustomPdk round-trip", async () => {
  await withTempCustomPdksDir(async () => {
    const server = createBackendServer();
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;
    const rpc = async (method: string, body: unknown = {}) => {
      const r = await fetch(`${base}/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    };
    try {
      const saved = (await rpc("saveCustomPdk", { json: makeCustomPdkJson("uni-180nm", "University 180nm") })) as { pdk: { id: string }; custom: boolean };
      assert.equal(saved.pdk.id, "uni-180nm");
      assert.equal(saved.custom, true);

      const list = (await rpc("listPdks")) as { pdk: { id: string }; custom?: boolean }[];
      const entry = list.find((x) => x.pdk.id === "uni-180nm");
      assert.ok(entry);
      assert.equal(entry.custom, true);
      const skyEntry = list.find((x) => x.pdk.id === "sky130");
      assert.ok(skyEntry);
      assert.equal(skyEntry.custom, false);

      const del = (await rpc("deleteCustomPdk", { id: "uni-180nm" })) as { deleted: boolean };
      assert.equal(del.deleted, true);

      const after = (await rpc("listPdks")) as { pdk: { id: string } }[];
      assert.equal(after.some((x) => x.pdk.id === "uni-180nm"), false);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});

// ---------- 6. Collab Yjs schema sync for all Sections 1-2 fields ----------

function syncDocs(a: Y.Doc, b: Y.Doc) {
  const ua = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  const ub = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  Y.applyUpdate(b, ua);
  Y.applyUpdate(a, ub);
}

function makePeer(initial?: Project) {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  if (initial) doc.transact(() => writeProject(doc, null, initial));
  return {
    doc,
    shared,
    get project() {
      return shared.read();
    },
    edit(fn: (p: Project) => Project) {
      const prev = shared.read();
      doc.transact(() => writeProject(doc, prev, fn(prev)), "local");
    },
    editCell(id: string, fn: (c: Cell) => Cell) {
      this.edit((p) => ({ ...p, cells: p.cells.map((c) => (c.id === id ? fn(c) : c)) }));
    },
  };
}

test("collab/shared: preserves all Sections 1-2 fields and merges concurrent edits cleanly", () => {
  const richProject: Project = {
    format: "latchworks.project/0",
    name: "mixed-signal-top",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    annotate: "all",
    params: { wn: "0.8", wp: "2*wn", cload: "100f" },
    libraries: [
      {
        id: "lib1",
        name: "sky130_fd_sc_hd__inv_1",
        ports: ["A", "VGND", "VNB", "VPB", "VPWR", "Y"],
        params: { m: "1" },
        raw: ".subckt sky130_fd_sc_hd__inv_1 A VGND VNB VPB VPWR Y\n.ends\n",
        source: "stdcells.spice",
      },
    ],
    cells: [
      {
        id: "c1",
        name: "amp_stage",
        params: { ibias: "20u", lmin: "0.18" },
        symbol: {
          preset: "opamp",
          halfW: 40,
          halfH: 30,
          pins: [
            { name: "inp", x: -40, y: -10 },
            { name: "inn", x: -40, y: 10 },
            { name: "out", x: 40, y: 0 },
          ],
          shapes: [
            { type: "polygon", points: [[-40, -30], [40, 0], [-40, 30]] },
            { type: "text", x: -24, y: -10, text: "+" },
          ],
        },
        views: [
          { id: "v_behav", name: "Behavioral RTL", kind: "behavioral", code: "module amp_stage(input a, output y); assign y = ~a; endmodule" },
          { id: "v_pex", name: "Post-layout PEX", kind: "extracted", code: ".subckt amp_stage inp inn out\nR1 inp out 1k\n.ends", subckt: "amp_stage" },
        ],
        parts: [
          {
            id: "m1",
            kind: "device",
            x: 20,
            y: 40,
            rot: 0,
            flip: false,
            name: "M1",
            device: "nfet_01v8",
            params: { w: 2, l: 0.18, nf: 2, m: 1 },
            paramExprs: { w: "2*wn", l: "lmin" },
            paramOverrides: { w: "4*wn" },
          } as Part & { paramOverrides: Record<string, string> },
          {
            id: "r1",
            kind: "res",
            x: 80,
            y: 40,
            rot: 0,
            flip: false,
            name: "R1",
            value: 10e3,
            valueExpr: "r_load",
          },
          {
            id: "vdd1",
            kind: "vdd",
            x: 20,
            y: -40,
            rot: 0,
            flip: false,
            name: "AVDD",
            supply: "core",
            localSupply: true,
          },
          {
            id: "u1",
            kind: "verilog",
            x: 160,
            y: 40,
            rot: 0,
            flip: false,
            name: "U1",
            verilog: "module logic_blk(input [3:0] d, output [3:0] q); assign q = ~d; endmodule",
            vdd: { supply: "core" },
          },
          {
            id: "xb1",
            kind: "block",
            x: 240,
            y: 40,
            rot: 0,
            flip: false,
            name: "Xbuf<3:0>",
            cell: "c1",
            blockParams: { wn: "1.2" },
            view: "v_pex",
            iterated: { range: "3:0", count: 4 },
          } as Part & { iterated: { range: string; count: number } },
        ],
        wires: [
          { id: "w1", x1: 20, y1: 40, x2: 80, y2: 40, bus: { width: 4, name: "data[3:0]" } } as Cell["wires"][number] & {
            bus: { width: number; name: string };
          },
        ],
        sim: {
          tran: true,
          stop: 50e-9,
          step: 10e-12,
          uic: true,
          op: true,
          engine: "xyce",
          stb: { on: true, probe: "IP1", scale: "dec", points: 20, start: 1, stop: 1e9 },
          sp: { on: true, doNoise: true, scale: "dec", points: 25, start: 1e6, stop: 20e9 },
          ic: [{ net: "out", value: 0.9 }],
          nodeset: [{ net: "mid", value: 0.6 }],
          probeNets: ["x1.mid"],
          pinCurrents: true,
          options: { reltol: 1e-4, method: "gear" },
        },
        specs: {
          measurements: [{ id: "spec1", name: "PM", analysis: "stb", kind: "phase_margin", min: 60 }],
          matrix: { corners: ["tt", "ss", "ff"], temperatures: [-40, 27, 125], supplies: ["min", "nom", "max"] },
        },
      },
    ],
  };

  const a = makePeer(richProject);
  const b = makePeer();
  syncDocs(a.doc, b.doc);

  assert.equal(b.shared.ready(), true);
  assert.deepEqual(b.project, richProject);
  assert.deepEqual(toFiles(b.project), toFiles(richProject));
  assert.deepEqual(fromFiles(toFiles(b.project)), fromFiles(toFiles(richProject)));

  // Concurrent CRDT edits to nested fields (sim, params, views, specs, libraries) must merge without clobbering
  a.edit((p) => ({ ...p, params: { ...p.params, vref: "0.9" } }));
  b.edit((p) => ({ ...p, params: { ...p.params, iref: "10u" } }));

  a.editCell("c1", (c) => ({ ...c, sim: { ...c.sim, engine: "vacask" } }));
  b.editCell("c1", (c) => ({ ...c, sim: { ...c.sim, uic: false, ic: [{ net: "out", value: 0.45 }] } }));

  a.editCell("c1", (c) => ({
    ...c,
    views: [...(c.views ?? []), { id: "v_spice", name: "SPICE subckt", kind: "spice", code: ".subckt s a b\n.ends" }],
  }));
  b.editCell("c1", (c) => ({
    ...c,
    params: { ...c.params, bias_ratio: "4" },
    specs: {
      ...c.specs!,
      measurements: [...c.specs!.measurements, { id: "spec2", name: "S21", analysis: "sp", kind: "peak", min: 10 }],
    },
  }));

  syncDocs(a.doc, b.doc);
  assert.deepEqual(a.project, b.project);
  assert.equal(a.project.params?.vref, "0.9");
  assert.equal(a.project.params?.iref, "10u");
  assert.equal(a.project.cells[0].sim.engine, "vacask");
  assert.equal(a.project.cells[0].sim.uic, false);
  assert.deepEqual(a.project.cells[0].sim.ic, [{ net: "out", value: 0.45 }]);
  assert.equal(a.project.cells[0].params?.bias_ratio, "4");
  assert.equal(a.project.cells[0].views?.length, 3);
  assert.equal(a.project.cells[0].specs?.measurements.length, 2);
});
