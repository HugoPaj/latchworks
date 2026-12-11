// Drives the pad ring through the real UI in headless Chromium. On IHP SG13G2: opens the
// inverter with a layout saved before supply pins (and a hand-drawn wire), checks that the
// supply pins were added without redrawing, opens Pad Ring from the Verify ribbon (a pad per core port and the supply
// pads are suggested), shows the generator's message when a required supply pad is taken out,
// generates the ring with a seal ring on a chosen die, checks the built-in DRC and LVS (ring
// check included) and the foundry LVS with Magic and Netgen (pad cells as closed boxes; when
// Magic and Netgen are not installed, that it says what to install), undoes and redoes it, exports the GDS with the foundry's pad structures and
// the seal ring, saves the chip as the cell's layout, and removes the ring from the ribbon. On
// SKY130 the same with its own library (pads that carry their bond pad, no seal ring: the switch
// is off and the GDS has none). On GF180MCU (no pad library in the package) the dialog opens
// on the shuttle harness, and its I/O Pad Ring tab says what to do instead. The ring preview, the
// problems listed before Generate and the harness's pin search are checked on the way. Needs `npm run dev` and `npm run backend`
// (LATCHWORKS_UI_PORT, default 5173).
//
//   PDK_CARD="IHP SG13G2" node test/pad-ring.e2e.ts [screenshot-dir]     (or SKY130, GF180MCU)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clickRibbon, launchBrowser, selectValue, shotsDir, tempDir } from "./e2e-env.ts";
import { inverterCell } from "../src/model/examples.ts";
import type { Project } from "../../core/model/types.ts";
import { readGds, validateGds } from "../../core/gds.ts";
import { generateLayoutFromCell, supplyNets, type LayoutCell } from "../../core/layout.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import { chipFinishing } from "../../core/pad-ring.ts";
import { harnessesOf } from "../../core/harness.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { writeProjectDir } from "../../tools/cli.ts";

const shots = shotsDir();
const card = process.env.PDK_CARD ?? "IHP SG13G2";
const pdkId = card === "SKY130" ? "sky130" : card === "GF180MCU" ? "gf180mcu" : "ihp-sg13g2";
const pdk = loadPdk(pdkId);
const info = chipFinishing(pdk);
const dir = tempDir("latchworks-padring-e2e-");
const cell0 = inverterCell(pdk);
const project: Project = { format: "latchworks.project/0", name: "pad ring", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell0] };
// The cell's layout as saved before layouts carried supply pins (the schematic's "out" pin
// only), with a wire drawn by hand on vdd: opening it must add the supply pins and keep the edit.
const circuit0 = toCircuit(cell0, { pdk, project }).circuit;
const fresh = generateLayoutFromCell(circuit0, { pdk }, { ports: ["out"], name: cell0.name });
const supplies0 = supplyNets(circuit0);
const vddMetal = fresh.shapes.find((sh) => sh.net === "vdd" && sh.layer === "MET1")!;
const handWire = { id: "hand1", layer: "MET1" as const, x1: vddMetal.x1, y1: vddMetal.y1, x2: vddMetal.x2, y2: vddMetal.y2, net: "vdd", role: "user" as const };
const saved: LayoutCell = { ...fresh, pins: fresh.pins.filter((p) => !supplies0.includes(p.net)), ports: fresh.ports.filter((p) => !supplies0.includes(p)), shapes: [...fresh.shapes, handWire] };
writeProjectDir(dir, { ...project, cells: [{ ...cell0, layout: saved }] });

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `padring-${name}.png`) });
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const ribbon = (tab: string, id: string) => clickRibbon(page, tab, id);

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction(() => (window as any).latchworks?.useApp.getState().pdks.length > 0, null, { timeout: 30_000 });
await page.evaluate((d) => (window as any).latchworks.actions.openProject(d), dir);
await page.locator("canvas.sheet").waitFor();
await page.evaluate(`window.latchworks.actions.setWorkspace("layout")`);
await page.locator('[data-layout="drc"]').waitFor();
// The saved layout came in with pins on its supply and ground rails, nothing redrawn.
assert.deepEqual((await S<string[]>("(s, l) => l.ports")).sort(), ["0", "out", "vdd"].sort(), "supply pins added to the saved layout");
assert.deepEqual(await S<string[]>("(s, l) => l.shapes.map((x) => x.id)"), saved.shapes.map((x) => x.id), "every saved shape kept, the hand-drawn wire included");
const coreShapes = await S<number>("(s, l) => l.shapes.length");

await ribbon("Verify", "lay-padring");
const dialog = page.locator('[data-layout="padring-dialog"]');
await dialog.waitFor();

if (!info.padRing) {
  // No pad library. With a shuttle harness declared the dialog opens on it; the I/O Pad Ring tab
  // says why there is no ring and what to do, and nothing changes.
  const harnessed = harnessesOf(pdk).length > 0;
  if (harnessed) {
    await page.locator('[data-layout="padring-dialog"][data-harness="form"]').waitFor();
    assert.match(await dialog.locator('[data-padring="title"]').innerText(), /^Chip finishing/);
    await dialog.locator('[data-padring-mode="io"]').click();
  }
  assert.match(await dialog.locator('[data-padring="no-pads"]').innerText(), /declares no pad library.*shuttle that supplies the pad ring/s);
  await shot(`${pdkId}-none`);
  assert.equal(await S<number>("(s, l) => l.shapes.length"), coreShapes, "the layout is unchanged");
  if (harnessed) {
    // The refusal offers the harness, and Place puts the core in it.
    await dialog.locator('[data-padring="to-harness"]').click();
    await page.locator('[data-layout="padring-dialog"][data-harness="form"]').waitFor();
    // The pin list: the analog pins first, the others under All, found by name.
    const h0 = harnessesOf(pdk)[0];
    assert.equal(await dialog.locator("[data-harness-pin]").count(), h0.analogPins.length, "opens on the analog pins");
    assert.equal(await dialog.locator('[data-harness-count="all"]').innerText(), String(h0.analogPins.length + h0.otherPins.length));
    await dialog.locator('[data-harness-view="all"]').click();
    await dialog.locator('[data-harness="search"]').fill("clk");
    assert.ok(await dialog.locator('[data-harness-pin="clk"]').count(), "a digital pin found by name");
    assert.equal(await dialog.locator('[data-harness-pin="ua[0]"]').count(), 0, "the others filtered out");
    await dialog.locator('[data-harness="search"]').fill("");
    await dialog.locator('[data-harness-view="analog"]').click();
    assert.equal(await selectValue(dialog.locator('[data-harness-pin="ua[0]"] [data-field="net"]')), "out", "the core's output on the first analog pin");
    assert.equal(await selectValue(dialog.locator('[data-harness-power="VPWR"]')), "vdd");
    assert.equal(await selectValue(dialog.locator('[data-harness-power="VGND"]')), "0");
    await shot(`${pdkId}-harness-form`);
    await dialog.locator('[data-harness="place"]').click();
    await page.waitForFunction(() => !document.querySelector('[data-layout="padring-dialog"]'));
    const h = await S<{ id: string; connections: Record<string, string>; power: Record<string, string> } | null>("(s, l) => l.harness ?? null");
    assert.ok(h, "the cell's layout is the harness");
    assert.deepEqual(h!.connections, { "ua[0]": "out" });
    assert.deepEqual(h!.power, { VPWR: "vdd", VGND: "0" });
    assert.ok(await S<boolean>("(s, l) => l.pins.some((p) => p.name === 'clk') && l.refs.length === 1"), "every frame pin drawn, the core placed once");
    await shot(`${pdkId}-harness`);
    await page.keyboard.press("Control+z");
    await page.waitForFunction(() => { const w = (window as any).latchworks; return !w.useLayout.getState().layouts[w.useApp.getState().cellId].harness; });
    assert.equal(await S<number>("(s, l) => l.shapes.length"), coreShapes, "one undo step takes the core out again");
  } else {
    await dialog.getByRole("button", { name: "Close" }).click();
  }
  assert.deepEqual(errors, [], "no errors in the browser console");
  await browser.close();
  console.log(`${card}: the Pad Ring dialog says the package has no pad library and what to do${harnessed ? ", and places the core in its shuttle harness" : ""}`);
  process.exit(0);
}

// The example's schematic has a pin on its output only, but the core carries its supply and
// ground pins: the dialog picks them, with no warning and nothing to regenerate.
assert.equal(await dialog.locator('[data-padring="no-supply"]').count(), 0, "no missing-supply warning");
assert.equal(await dialog.locator('[data-padring="supply-pins"]').count(), 0, "no regenerate detour");
const ports = await S<string[]>("(s, l) => l.ports");
const supply = await selectValue(dialog.locator('[data-field="supply"]'));
const ground = await selectValue(dialog.locator('[data-field="ground"]'));
assert.ok(supply && ports.includes(supply), `core supply ${supply} among the ports ${ports.join(", ")}`);
assert.equal(ground, "0");

// The suggested plan: a signal pad on each other core port, the core supply and ground pads and the I/O supplies.
const rows = dialog.locator("[data-pad-row]");
const suggested = await rows.count();
const plan = await rows.evaluateAll((els) => els.map((e) => [...e.querySelectorAll(".select")].map((x) => x.getAttribute("data-value") ?? "").join(":")));
const nets = await dialog.locator('[data-field="net"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-value") ?? ""));
assert.deepEqual([...nets].sort(), ports.filter((p) => p !== supply && p !== ground).sort(), `a signal pad per core port: ${plan.join(", ")}`);
assert.equal(suggested, nets.length + info.required.length, `plus the core and I/O supply pads: ${plan.join(", ")}`);
const coreShapes2 = await S<number>("(s, l) => l.shapes.length");
// The preview draws every pad of the plan on its side, and the plan has nothing to fix.
assert.match(await dialog.locator('[data-padring="title"]').innerText(), /^Chip finishing/);
assert.equal(await dialog.locator("[data-preview-pad]").count(), suggested, "a pad in the preview per row");
assert.equal(await dialog.locator('[data-padring="issues"]').count(), 0, "nothing to fix on the suggested plan");
assert.match(await dialog.locator('[data-padring="die"]').innerText(), /µm \(smallest\)/);
const side0 = await selectValue(rows.nth(0).locator('[data-field="side"]'));
assert.equal(await dialog.locator('[data-preview-pad="0"]').getAttribute("data-side"), side0);
await shot(`${pdkId}-dialog`);

// Without the core supply pad the generator refuses and says what to add.
const coreSupply = info.kinds.find((k) => k.role === "core-supply")!.id;
const vddRow = await dialog.locator('[data-field="kind"]').evaluateAll((els, kind) => els.findIndex((e) => e.getAttribute("data-value") === kind), coreSupply);
assert.ok(vddRow >= 0, "a core supply pad is suggested");
await dialog.locator(`[data-pad-remove="${vddRow}"]`).click();
// The dialog says so before Generate (and still lets it run).
assert.match(await dialog.locator(`[data-padring-issue="required:${coreSupply}"]`).innerText(), /needs at least one .* pad\. Add one on any side/);
assert.equal(await dialog.locator("[data-preview-pad]").count(), suggested - 1, "the preview follows the plan");
await dialog.locator('[data-padring="generate"]').click();
assert.match(await dialog.locator('[data-padring="error"]').innerText(), /needs at least one Core supply.*Add one on any side/);
assert.equal(await S<boolean>("(s, l) => !!l.chip"), false, "nothing generated");
await dialog.locator('[data-padring="suggest"]').click();
assert.equal(await rows.count(), suggested, "Suggest restores the plan");
// A die too small for the plan is said inline, as is the fix from the list (Add).
await dialog.locator('[data-field="die-width"]').fill("50");
assert.match(await dialog.locator('[data-padring-issue^="side:"], [data-padring-issue="die"]').first().innerText(), /too small|for pads/);
await dialog.locator(`[data-pad-remove="${vddRow}"]`).click();
await dialog.locator(`[data-padring-add="${coreSupply}"]`).click();
assert.equal(await rows.count(), suggested, "Add from the list puts the missing pad back");
assert.equal(await dialog.locator(`[data-padring-issue="required:${coreSupply}"]`).count(), 0);
await dialog.locator('[data-padring="suggest"]').click();

// Generate on a 1000 × 900 µm die, with the seal ring when the package describes one.
await dialog.locator('[data-field="die-width"]').fill("1000");
await dialog.locator('[data-field="die-height"]').fill("900");
assert.equal(await dialog.locator('[data-field="seal-ring"]').isChecked(), info.sealRing);
const undoBefore = await S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length");
await dialog.locator('[data-padring="generate"]').click();
await dialog.waitFor({ state: "detached" });
type Chip = { die: { x1: number; y1: number; x2: number; y2: number }; sealRing: boolean; pads: { kind: string; bond: string }[] };
const chip = await S<Chip>("(s, l) => l.chip");
assert.deepEqual([chip.die.x2 - chip.die.x1, chip.die.y2 - chip.die.y1], [1_000_000, 900_000]);
assert.equal(chip.sealRing, info.sealRing);
assert.equal(chip.pads.length, suggested);
assert.equal(await S<number>("(s, l, a) => (s.past[a.cellId] ?? []).length"), undoBefore + 1, "the ring is one undo step");
await page.evaluate(`window.latchworks.layoutActions.runDrcNow()`);
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
assert.deepEqual(await S<string[]>("(s) => s.drc.map((v) => v.message)"), [], "built-in DRC clean on the chip");
await ribbon("Verify", "lay-lvs");
await page.waitForFunction(`!!window.latchworks.useLayout.getState().lvs`);
const lvs = await S<{ clean: boolean; summary: string }>("(s) => s.lvs");
assert.ok(lvs.clean, `LVS clean with the ring check: ${lvs.summary}`);

// Foundry LVS with Magic and Netgen: the pad, corner and filler cells compared as closed boxes
// (the app loads the pad library's LEF from the installed package for it).
if (pdk.layout?.lvsBlackBox) {
  await page.evaluate(`window.latchworks.layoutActions.runSignoff("lvs-netgen")`);
  await page.waitForFunction(`(() => { const s = window.latchworks.useLayout.getState(); return s.signoffBusy.length === 0 && !!s.signoff["lvs-netgen"]; })()`, undefined, { timeout: 600_000 });
  const rep = await S<{ status: string; clean: boolean; summary: string; note?: string; fix?: string; log: string; findings: { message: string }[] }>(`(s) => s.signoff["lvs-netgen"].report`);
  console.log(`  ${rep.summary}`);
  if (rep.status === "missing" && !process.env.SIGNOFF_REQUIRED) assert.match(rep.fix ?? "", /Install|npm run setup/, "says what to install");
  else {
    assert.equal(rep.status, "ran", `${rep.summary} ${rep.fix ?? ""}\n${rep.log.slice(-3000)}`);
    assert.ok(rep.clean, `${rep.summary} ${JSON.stringify(rep.findings.slice(0, 5))}\n${rep.log.slice(-3000)}`);
    assert.match(rep.summary, /the core and the ring's wiring match the schematic \(pad cells compared as closed boxes\)/);
    await page.evaluate(`window.latchworks.layoutActions.openDrawer("lvs")`);
    const note = page.locator('[data-signoff-note="lvs-netgen"]');
    await note.waitFor();
    assert.match(await note.innerText(), /compared as closed boxes: each must be present, of the right kind and wired to the right nets/);
    assert.match(await note.innerText(), /does not see a wire of yours drawn through a pad, corner or filler/);
    await shot(`${pdkId}-chip-lvs-netgen`);
  }
}
await page.evaluate(`window.latchworks.layoutActions.zoomTo()`);
await page.waitForTimeout(300);
await shot(`${pdkId}-chip`);

// The chip is the cell's layout in the project (saved with it).
await page.waitForFunction(`!!window.latchworks.useApp.getState().project.cells[0].layout?.chip`);

// Undo takes the ring away in one step, redo puts it back.
await page.keyboard.press("Control+z");
assert.equal(await S<boolean>("(s, l) => !!l.chip"), false, "undo removes the ring");
await page.evaluate(`window.latchworks.layoutActions.redo()`);
assert.equal(await S<boolean>("(s, l) => !!l.chip"), true, "redo restores it");

// GDS export: the foundry's pad structures, the bond pads and the seal ring.
await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download", { timeout: 120_000 });
await page.locator('[data-tut-id="rb-lay-gds"]').click();
const bytes = new Uint8Array(readFileSync(await (await download).path()));
assert.ok(validateGds(bytes).ok, "valid GDSII");
const names = readGds(bytes).cells.map((c) => c.name);
for (const kind of new Set(chip.pads.map((p) => p.kind))) {
  const structure = pdk.layout!.cells![pdk.layout!.padRing!.kinds[kind].cell].structure;
  assert.ok(names.includes(structure), `${structure} in the GDS`);
}
assert.equal(names.some((n) => /sealring/i.test(n)), info.sealRing, `a seal ring structure only when the package draws one: ${names.join(", ")}`);

// Remove from the ribbon: the core is the cell's layout again.
await ribbon("Verify", "lay-padring-remove");
assert.equal(await S<boolean>("(s, l) => !!l.chip"), false, "ring removed");
assert.equal(await S<number>("(s, l) => l.shapes.length"), coreShapes2, "the core is back as it was");
assert.ok(await S<boolean>("(s, l) => l.shapes.some((x) => x.id === 'hand1')"), "the hand-drawn wire is still there");

// A freshly generated layout brings the supply and ground out as pins too.
await page.evaluate(`window.latchworks.layoutActions.generateFromSchematic()`);
assert.deepEqual((await S<string[]>("(s, l) => l.ports")).sort(), ["0", "out", "vdd"].sort(), "generated with supply pins");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: pad ring${info.sealRing ? " and seal ring" : ""} from the Verify ribbon OK (${chip.pads.length} pads, ${bytes.length} byte GDS)`);
