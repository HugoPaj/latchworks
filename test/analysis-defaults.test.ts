// One source of analysis defaults (analysisDefaults in core/model/analyses.ts) for the app's
// settings dialog and MCP set_analyses: on every template of every PDK, an analysis switched on
// through MCP starts exactly where the dialog shows it. The two once disagreed (MCP took "out" and
// "IP1" for granted, the dialog the cell's own output pin and probe; the AC input differed).

import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisDefaults } from "../core/model/analyses.ts";
import { connectivity } from "../core/model/connectivity.ts";
import { createTemplateCell, STARTER_TEMPLATES } from "../core/model/templates.ts";
import type { Cell, Project, SimSettings } from "../core/model/types.ts";
import { patchProject } from "../core/agent-ops.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";

const KEYS = ["dc", "ac", "noise", "stb", "sp", "hb", "pz", "tranNoise", "pnoise", "loadPull"] as const;

for (const pdkId of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
  test(`${pdkId}: MCP set_analyses starts each analysis where the app's dialog does, on every template`, async () => {
    const pdk = loadPdk(pdkId);
    let compared = 0;
    const seen = new Set<string>();
    for (const t of STARTER_TEMPLATES) {
      let cell: Cell;
      try {
        cell = createTemplateCell(t.id, pdk, "top");
      } catch {
        continue; // a template the package cannot draw
      }
      cell = { ...cell, sim: { ...cell.sim, ...Object.fromEntries(KEYS.map((k) => [k, undefined])) } };
      const project: Project = { format: "latchworks.project/0", name: t.id, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
      const nets = connectivity(cell, { pdk, project }).nets.filter((n) => !n.isGround).map((n) => n.name);
      const server = await createMcpServer({ project, appLink: false, log: () => {} } as never);
      // One analysis at a time: a template with no source for one (no port to load-pull) refuses
      // that one and says so; the others are still compared.
      for (const k of KEYS) {
        const res = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_analyses", arguments: { cell: "top", [k]: true } } } as JsonRpcMessage)) as { result: { structuredContent?: { sim: SimSettings }; isError?: boolean; content: { text: string }[] } };
        if (res.result.isError) continue;
        const sim = res.result.structuredContent!.sim;
        const defs = analysisDefaults(cell, pdk, nets, sim);
        assert.deepEqual(sim[k], defs[k](), `${t.id} ${k}`);
        compared++;
        seen.add(k);
      }
    }
    assert.ok(compared >= (STARTER_TEMPLATES.length * KEYS.length) / 2, `only ${compared} of ${STARTER_TEMPLATES.length * KEYS.length} compared`);
    assert.deepEqual([...seen].sort(), [...KEYS].sort(), "some analysis was compared on no template");
  });
}

test("defaults read the cell: its output pin or out net, its probe, its first DC source, the source carrying AC", () => {
  const pdk = loadPdk("sky130");
  const r = patchProject({ format: "latchworks.project/0", name: "d", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }, "top", [
    { op: "add_part", kind: "vsource", name: "VCLK", props: { pulse: { v1: 0, v2: 1 } }, connections: { p: "clk", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VB", props: { dc: 0.5 }, connections: { p: "vb", n: "0" } },
    { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.5, ac: 1 }, connections: { p: "vin", n: "0" } },
    { op: "add_part", kind: "res", name: "R1", props: { value: "1k" }, connections: { p: "vb", n: "vout" } },
    { op: "add_part", kind: "iprobe", name: "IPL", connections: { p: "vout", n: "fb" } },
  ], pdk);
  assert.equal(r.ok, true, r.errors.join("; "));
  const cell = r.project.cells[0];
  const nets = connectivity(cell, { pdk, project: r.project }).nets.filter((n) => !n.isGround).map((n) => n.name);
  const d = analysisDefaults(cell, pdk, nets);
  assert.equal(d.output, "vout");
  assert.equal(d.input, "vin");
  assert.equal(d.probe, "IPL");
  assert.equal(d.dcSource, "VB");
  assert.equal(d.acSource, "VIN");
  assert.equal(d.noise().input, "VIN");
});

test("an AC input left empty while the cell had no source takes the default once a source is added", async () => {
  // A parent of blocks had AC switched on before it had a source (input ""); after an AC source was
  // added, set_analyses ac:{start,stop} kept the empty input and run_sim said "choose a source".
  const pdk = loadPdk("sky130");
  const empty: Project = { format: "latchworks.project/0", name: "e", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  const first = patchProject(empty, "top", [{ op: "add_part", kind: "res", name: "R1", props: { value: "1k" }, connections: { p: "a", n: "0" } }], pdk);
  const server = await createMcpServer({ project: first.project, appLink: false, log: () => {} } as never);
  const call = async (name: string, args: Record<string, unknown>) =>
    ((await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { structuredContent?: { sim: SimSettings; problems?: string[] }; isError?: boolean; content: { text: string }[] } }).result;
  const before = await call("set_analyses", { cell: "top", ac: { start: 1e3, stop: 1e9 } });
  assert.equal(before.structuredContent!.sim.ac!.input, "");
  assert.match(before.structuredContent!.problems!.join(" "), /AC: the drawing has no source to choose\. Add one with an AC value/);
  const added = await call("patch_schematic", { cell: "top", ops: [{ op: "add_part", kind: "isource", name: "IIN", props: { dc: 0, ac: 1 }, connections: { p: "0", n: "a" } }] });
  assert.ok(!added.isError, added.content[0].text);
  const after = await call("set_analyses", { cell: "top", ac: { start: 1e3, stop: 1e10 } });
  assert.equal(after.structuredContent!.sim.ac!.input, "IIN");
  assert.equal(after.structuredContent!.sim.ac!.stop, 1e10);
  assert.deepEqual(after.structuredContent!.problems ?? [], []);
});
