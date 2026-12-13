// A saved hardened macro placed in an analog parent (core/layout-macro.ts), for the engine tests
// of each package's standard cells: an inverter block drives the macro's clock, the generator
// places both and routes to the macro's pins from outside its keep-out, and the parent is clean on
// the built-in checks and on every deck given, the macro compared at transistor level against its
// powered CDL; a schematic with two of the macro's inputs swapped fails every LVS deck given.

import assert from "node:assert/strict";
import { projectMacroCells, projectMacroPrechecks, provideMacroFiles } from "../core/digital-macro-node.ts";
import { macroPortName } from "../core/layout-macro.ts";
import { generatePadRing, suggestPads } from "../core/pad-ring.ts";
import { computeRatsnest, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { runSignoffJob } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, type SignoffCheck } from "../core/signoff.ts";
import { mos } from "./layout-fixtures.ts";

export function placeMacroInParent(pdk: LoadedPdk, proj: string, name: string, decks: SignoffCheck[], swap: [string, string] = ["rst_n", "en"], opts: { padRingDecks?: SignoffCheck[] } = {}): void {
  const { cells, skipped } = projectMacroCells(proj, pdk);
  const macro = cells[name];
  assert.ok(macro, skipped.join("\n"));
  const { powerNet, groundNet } = macro.foundry!.macro!;
  const ports = macro.ports;
  const model = `.subckt ${name} ${ports.map(macroPortName).join(" ")}\n* model\n.ends ${name}\n`;
  const netOf = (p: string) => (p === "clk" ? "clk" : p === powerNet ? "vdd" : p === groundNet ? "0" : macroPortName(p));
  const nets = ports.map(netOf);
  const circuit = (n: string[]): Circuit =>
    ({
      format: "latchworks.circuit/0",
      name: "top",
      ground: "0",
      globals: ["vdd"],
      ports: ["clkin", ...nets.filter((x) => x !== "clk" && x !== "vdd" && x !== "0")],
      instances: [
        { id: "XI", block: "inv", nets: ["clkin", "clk"] },
        { id: "XC", block: name, nets: n },
      ],
      subcircuits: [{ name: "inv", ports: ["in", "out"], instances: [mos(pdk, "MP", "pmos", { d: "out", g: "in", s: "vdd", b: "vdd" }, 1), mos(pdk, "MN", "nmos", { d: "out", g: "in", s: "0", b: "0" }, 0.5)] }],
      rawSubckts: [model],
      analyses: [],
    }) as unknown as Circuit;
  const good = circuit(nets);
  const parent = generateLayoutFromCell(good, { pdk }, { blockLayouts: cells });
  assert.ok(parent.refs?.some((r) => r.cell === name), parent.notes.join("\n"));
  assert.deepEqual(computeRatsnest(parent), [], parent.notes.join("\n"));
  assert.deepEqual(runDrc(parent).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  const lvsGood = runLvs(good, parent, { pdk });
  assert.equal(lvsGood.verdict, "clean", lvsGood.netMismatches.map((m) => m.message).join("\n"));
  provideMacroFiles(proj, parent, pdk);
  // The tapeout precheck reads the macro's own sign-off record (the caller signed it off).
  const pre = projectMacroPrechecks(proj, parent, pdk, "0");
  assert.deepEqual(pre.map((m) => [m.cellName, m.state, m.signoff?.state]), [[name, "ready", "signed-off"]], pre.map((m) => `${m.message} ${m.signoff?.message}`).join("\n"));
  const run = (check: SignoffCheck, c: Circuit, layout = parent) => {
    const job = buildSignoffJob(check, { pdk, layout, circuit: c });
    return { job, r: readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk), timeoutMs: 1_800_000 })) };
  };
  const decksClean = (c: Circuit, layout: typeof parent, what: string) => {
    for (const check of decks) {
      const { job, r } = run(check, c, layout);
      console.log(`# ${name} ${what}, ${check}: ${r.summary}`);
      assert.equal(r.clean, true, `${check}: ${r.summary}\n${r.findings.slice(0, 5).map((f) => f.rule + " " + f.message).join("\n")}\n${r.clean ? "" : r.log.slice(-2000)}`);
      if (check.startsWith("lvs")) assert.deepEqual(job.macros, [name]);
    }
  };
  decksClean(good, parent, "in an analog parent");
  const a = nets.indexOf(swap[0]), b = nets.indexOf(swap[1]);
  assert.ok(a >= 0 && b >= 0, ports.join(" "));
  const swapped = [...nets];
  [swapped[a], swapped[b]] = [swapped[b], swapped[a]];
  assert.equal(runLvs(circuit(swapped), parent, { pdk }).verdict, "mismatch", "the built-in LVS checks the macro's pins");
  for (const check of decks.filter((d) => d.startsWith("lvs"))) assert.equal(run(check, circuit(swapped)).r.clean, false, `${check}: ${swap.join(" and ")} swapped at the macro`);

  // The parent in the package's pad ring: the chip, macro and pads together, through the decks
  // given (KLayout LVS runs such a chip in the deck's own mode, the macro's standard cells too).
  if (opts.padRingDecks?.length) {
    const ring = generatePadRing(parent, pdk, { pads: suggestPads(parent, pdk) });
    const chip = ring.layout;
    assert.ok(chip.chip?.pads.length, ring.notes?.join("\n"));
    provideMacroFiles(proj, chip, pdk);
    for (const check of opts.padRingDecks) {
      const { job, r } = run(check, good, chip);
      console.log(`# ${name} in an analog parent in the pad ring, ${check}: ${r.summary}`);
      assert.equal(r.clean, true, `${check}: ${r.summary}\n${r.note ?? ""}\n${r.findings.slice(0, 5).map((f) => f.rule + " " + f.message).join("\n")}\n${r.clean ? "" : r.log.slice(-2000)}`);
      if (check.startsWith("lvs")) {
        assert.deepEqual(job.macros, [name]);
        assert.equal(run(check, circuit(swapped), chip).r.clean, false, `${check} on the chip: ${swap.join(" and ")} swapped at the macro`);
      }
    }
  }

  // The inverter's transistors in the cell itself, beside the macro: laid out as a block of their own.
  const flat = { ...good, instances: [...good.subcircuits![0].instances.map((d) => ({ ...d, conn: Object.fromEntries(Object.entries((d as { conn: Record<string, string> }).conn).map(([k, v]) => [k, v === "in" ? "clkin" : v === "out" ? "clk" : v])) })), good.instances[1]], subcircuits: [] } as unknown as Circuit;
  const mixed = generateLayoutFromCell(flat, { pdk }, { blockLayouts: cells });
  assert.ok(mixed.refs?.some((r) => r.cell === name) && mixed.refs.some((r) => r.cell === "top_devices"), mixed.notes.join("\n"));
  assert.deepEqual(computeRatsnest(mixed), [], mixed.notes.join("\n"));
  assert.deepEqual(runDrc(mixed).map((v) => `${v.rule} ${v.layer}: ${v.message}`), []);
  assert.equal(runLvs(flat, mixed, { pdk }).verdict, "clean");
  decksClean(flat, mixed, "beside the cell's own transistors");
}
