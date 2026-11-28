// Self-check of the real desktop window, started with LATCHWORKS_UI_SMOKE=<report file>.
// For every bundled PDK it creates a project, builds an inverter and a NAND2 block test
// bench, simulates both through the real backend, and re-opens the project from disk.

import { inverterCell, nand2BenchCell, nand2Cell } from "./model/examples.ts";
import { actions, simData, useApp } from "./store.ts";

function sample(net: string, at: number): number {
  const tran = simData(useApp.getState()).tran;
  if (!tran) throw new Error("no transient results");
  const col = tran.vars.findIndex((v) => v.name === `v(${net})`);
  if (col < 0) throw new Error(`no trace for ${net}`);
  const i = tran.data[0].findIndex((t) => t >= at);
  return tran.data[col][i];
}

async function simulated(): Promise<void> {
  await actions.simulate();
  const sim = useApp.getState().sim;
  if (sim.status !== "done") throw new Error(sim.error ? `${sim.error.title} | ${sim.error.log.slice(-600)}` : `simulation ended as ${sim.status}`);
}

const near = (v: number, target: number, vdd: number) => Math.abs(v - target) < 0.05 * vdd;

export async function runSmoke(dir: string): Promise<{ ok: boolean; results: unknown[] }> {
  const results: unknown[] = [];
  let ok = true;
  // Leave the user's list of recent projects as it was.
  const recent = localStorage.getItem("latchworks.recent");
  const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
  for (const { pdk } of useApp.getState().pdks) {
    const entry: Record<string, unknown> = { pdk: pdk.id };
    try {
      const vdd = pdk.supplies[pdk.defaultSupply].nominal;
      const folder = `${dir}/${pdk.id}`;
      await actions.createProject(`Smoke ${pdk.id}`, folder, pdk.id, false);
      actions.edit((c) => inverterCell(pdk, c));
      await simulated();
      const inv = [sample("out", 2.5e-9), sample("out", 7.5e-9)];
      entry.inverter = inv;
      if (!near(inv[0], 0, vdd) || !near(inv[1], vdd, vdd)) throw new Error(`inverter output wrong: ${inv}`);

      const nand = nand2Cell(pdk);
      const bench = nand2BenchCell(nand);
      actions.editProject((p) => ({ ...p, cells: [...p.cells, nand, bench] }));
      actions.openCell(bench.id);
      await simulated();
      // a, b = 11, 01, 10, 00 in successive 5 ns windows.
      const y = [2.5e-9, 7.5e-9, 12.5e-9, 17.5e-9].map((t) => sample("y", t));
      entry.nand2 = y;
      if (!near(y[0], 0, vdd) || !y.slice(1).every((v) => near(v, vdd, vdd))) throw new Error(`NAND2 block output wrong: ${y}`);

      await frame();
      const canvas = document.querySelector("canvas");
      entry.canvas = canvas ? [canvas.width, canvas.height] : null;
      if (!canvas || canvas.width < 100) throw new Error("the schematic canvas did not appear");

      // Wait for the autosave, then read everything back from disk.
      await new Promise((r) => setTimeout(r, 1500));
      const before = useApp.getState().project!;
      actions.closeProject();
      await new Promise((r) => setTimeout(r, 300));
      await actions.openProject(folder);
      const after = useApp.getState().project!;
      entry.cells = after.cells.map((c) => `${c.name}:${c.parts.length}p/${c.wires.length}w`);
      const shape = (p: typeof before) => JSON.stringify(p.cells.map((c) => [c.name, c.parts.length, c.wires.length]));
      if (shape(after) !== shape(before) || after.pdk.version !== pdk.version) throw new Error("the project read back from disk differs");
      actions.closeProject();
      entry.pass = true;
    } catch (e) {
      ok = false;
      entry.pass = false;
      entry.error = String((e as Error).message ?? e);
    }
    results.push(entry);
  }
  if (recent === null) localStorage.removeItem("latchworks.recent");
  else localStorage.setItem("latchworks.recent", recent);
  if (results.length === 0) ok = false;
  return { ok, results };
}
