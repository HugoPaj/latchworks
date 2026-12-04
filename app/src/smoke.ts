// Self-check of the real desktop window, started with LATCHWORKS_UI_SMOKE=<report file>.
// For every bundled PDK it creates a project, builds an inverter and a NAND2 block test
// bench, simulates both through the real backend, and re-opens the project from disk.

import { backend, hostLocalRelay } from "./bridge.ts";
import { useCollab } from "./collab/session.ts";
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
      await actions.createProject(`Smoke ${pdk.id}`, folder, pdk.id);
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
      await actions.closeProject();
      await new Promise((r) => setTimeout(r, 300));
      await actions.openProject(folder);
      const after = useApp.getState().project!;
      entry.cells = after.cells.map((c) => `${c.name}:${c.parts.length}p/${c.wires.length}w`);
      const shape = (p: typeof before) => JSON.stringify(p.cells.map((c) => [c.name, c.parts.length, c.wires.length]));
      if (shape(after) !== shape(before) || after.pdk.version !== pdk.version) throw new Error("the project read back from disk differs");
      await actions.closeProject();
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

/**
 * The agent self-check (LATCHWORKS_UI_SMOKE_MODE=agent), with tools/ci-check.ts on the other
 * side: open a project whose folder has a space in its name, wait for an MCP server started as
 * `latchworks mcp --project <folder>` to set CC to 2 pF, then undo it here and check that the
 * saved file follows both.
 */
export async function runAgentSmoke(dir: string): Promise<{ ok: boolean; results: unknown[] }> {
  const entry: Record<string, unknown> = { check: "agent live edit" };
  const recent = localStorage.getItem("latchworks.recent");
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms: number) => {
    const end = Date.now() + ms;
    while (!(await ok())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const cc = () => useApp.getState().project?.cells[0].parts.find((p) => p.name === "CC")?.value;
  const saved = async () => {
    const files = await (await backend()).readProject(folder);
    return files?.["cells/miller_opamp.cell.json"] ?? "";
  };
  const folder = `${dir}/agent project`;
  try {
    const pdk = useApp.getState().pdks.find((p) => p.pdk.id === "sky130")?.pdk ?? useApp.getState().pdks[0].pdk;
    // Written to disk before the window advertises it, so the agent's edit is the first change.
    await actions.createProject("agent smoke", folder, pdk.id, { template: "miller_opamp" });
    const before = await saved();
    if (!before.includes('"CC"')) throw new Error("the template project was not written");
    entry.waiting = Date.now();
    await until("an agent to set CC to 2 pF", () => cc() === 2e-12, 120_000);
    entry.agents = useCollab.getState().peers.filter((p) => p.agent).map((p) => p.name);
    entry.status = useCollab.getState().status;
    entry.change = useCollab.getState().agentChanges[0]?.text;
    if (!(entry.agents as string[]).length) throw new Error("the edit arrived but no agent is listed");
    await until("the agent's edit to be saved", async () => (await saved()) !== before, 10_000);
    const lines = (await saved()).split("\n").filter((l, i) => l !== before.split("\n")[i]);
    entry.diff = lines;
    if (lines.length !== 1 || !lines[0].includes("2e-12")) throw new Error(`the saved file changed in ${lines.length} lines, not just CC's value: ${lines.join(" | ")}`);
    actions.undo();
    if (cc() !== 1e-12) throw new Error(`undo left CC at ${cc()}`);
    await until("the undo to be saved", async () => (await saved()) === before, 10_000);

    // Share → Host a session from this computer: the app starts the bundled relay.
    const relay = await hostLocalRelay();
    entry.relay = relay;
    const answer = await new Promise<string>((resolve) => {
      const ws = new WebSocket(relay);
      const t = setTimeout(() => (ws.close(), resolve("no answer")), 10_000);
      ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: 1, room: "smokeroom1", key: "smoke-key-0123456789" }));
      ws.onmessage = (e) => (clearTimeout(t), ws.close(), resolve(String(e.data)));
      ws.onerror = () => (clearTimeout(t), resolve("connection failed"));
    });
    if (!answer.includes('"ok"')) throw new Error(`the hosted relay at ${relay} answered: ${answer}`);
    if ((await hostLocalRelay()) !== relay) throw new Error("hosting again started a second relay");
    entry.pass = true;
  } catch (e) {
    entry.pass = false;
    entry.error = String((e as Error).message ?? e);
    entry.cc = cc();
  }
  await actions.closeProject();
  if (recent === null) localStorage.removeItem("latchworks.recent");
  else localStorage.setItem("latchworks.recent", recent);
  return { ok: entry.pass === true, results: [entry] };
}
