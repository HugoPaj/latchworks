// Drives a hardened macro through the real UI in headless Chromium: a project with a saved macro
// (macros/<cell>/ and its record in project.json) lists it in the layout's Place a cell dialog (I),
// which places it beside the drawing with its access wiring as one undo step; turning the
// placement takes the wiring along; the Foundry tab shows its sign-off with the package's decks
// (Not signed off, then Signed off once signoff.json holds a clean record of its files) and the
// Macro tab offers Sign off and Place in layout, which opens the layout with one more placement.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/macro-place.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { importHardenedMacro, projectMacroEntry } from "../../core/digital-macro.ts";
import { macroSignoffChecks } from "../../core/macro-signoff.ts";
import { writeMacroDir } from "../../core/digital-macro-node.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { nand2Cell } from "../src/model/examples.ts";
import { CELL, LEF, VERILOG, base } from "../../test/macro-fixture.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `macro-place-${name}.png`) });

type Lay = { refs?: { id: string; cell: string; rot: number }[]; shapes: { owner?: string; layer: string; x1: number; y1: number }[]; terminals?: { device: string; pin: string }[] };
const layout = () => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); return s.layouts[a.cellId]; })()`) as Promise<Lay>;
const owned = (l: Lay, id: string) => l.shapes.filter((s) => s.owner === id);

// ---------- a SKY130 project with the NAND2 open and a saved macro ----------

const pdk = loadPdk("sky130");
const nand = nand2Cell(pdk);
const made = importHardenedMacro({ ...base, pdkId: pdk.id, behavioralVerilog: VERILOG });
assert.ok(made.ok, JSON.stringify(made));
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("macros", ${JSON.stringify(dir)}, "sky130")`);
writeMacroDir(dir, made.manifest, made.files);
const entry = projectMacroEntry(made.manifest, LEF);
assert.ok(entry.abstract, "the LEF gives the placement abstract");
await page.evaluate(`(() => { const a = window.latchworks.actions; const cell = ${JSON.stringify(nand)}; a.editProject((p) => ({ ...p, cells: [...p.cells, cell], macros: { ${JSON.stringify(CELL)}: ${JSON.stringify(entry)} } })); a.openCell(${JSON.stringify(nand.id)}); })()`);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
const start = await layout();

// ---------- place it from the dialog: access wiring, one undo step ----------

await page.keyboard.press("i");
await page.locator('[data-layout="place-dialog"]').waitFor();
await page.locator(`[data-place-macro="${CELL}"]`).click();
const placed = await layout();
const ref = placed.refs?.find((r) => r.cell === CELL);
assert.ok(ref, "the macro is placed");
const wires = owned(placed, ref.id).length;
assert.ok(wires > 0, "with access wiring that belongs to the placement");
assert.ok((placed.terminals ?? []).filter((t) => t.device === ref.id).length > 0, "and access terminals for the ratsnest and the router");
assert.equal(await page.evaluate("window.latchworks.useLayout.getState().selectedRef"), ref.id, "the new placement is selected");
await shot("1-placed");
await page.keyboard.press("Control+z");
assert.equal((await layout()).refs?.length ?? 0, start.refs?.length ?? 0, "one undo takes the macro and its wiring out");
assert.equal(owned(await layout(), ref.id).length, 0);
await page.keyboard.press("Control+Shift+z");
assert.equal(owned(await layout(), ref.id).length, wires, "redo brings both back");

// ---------- turning it takes the wiring along ----------

await page.evaluate(`window.latchworks.layoutActions.selectRef(${JSON.stringify(ref.id)})`);
await page.keyboard.press("r");
const turned = await layout();
assert.equal(turned.refs!.find((r) => r.id === ref.id)!.rot, 90, "R turns it");
assert.equal(owned(turned, ref.id).length, wires, "its access wiring is drawn again for the turned macro");
const key = (l: Lay) => owned(l, ref.id).map((s) => `${s.layer} ${s.x1} ${s.y1}`).sort().join("|");
assert.notEqual(key(turned), key(placed), "at the turned pins");

// ---------- its sign-off in the Foundry and Macro tabs ----------

await page.evaluate(`(window.latchworks.actions.setWorkspace("digital"), window.latchworks.useDigitalRun.setState({ dockTab: "foundry" }))`);
await page.locator('[data-digital="macros"]').waitFor({ timeout: 30000 });
await page.locator(`[data-macro="${CELL}"] [data-macro-signoff="missing"]`).waitFor();
assert.equal(await page.locator(`[data-macro="${CELL}"] [data-macro-signoff]`).innerText(), "Not signed off");
const decks = macroSignoffChecks(pdk);
const record = { contentHash: made.manifest.contentHash, pdk: pdk.id, at: "2026-12-12T00:00:00Z", checks: decks.map((check) => ({ check, title: check, status: "ran", clean: true, findings: 0, summary: "clean" })) };
writeFileSync(join(dir, "macros", CELL, "signoff.json"), JSON.stringify(record));
await page.evaluate(`window.latchworks.useDigitalRun.setState((s) => ({ macrosRev: s.macrosRev + 1 }))`);
await page.locator(`[data-macro="${CELL}"] [data-macro-signoff="signed-off"]`).waitFor();
await page.locator(`[data-macro="${CELL}"] .dg-macro-open`).click();
await page.locator('[data-digital="macro-decks"] [data-macro-signoff="signed-off"]').waitFor();
assert.equal(await page.locator('[data-digital="signoff-macro"]').innerText(), "Sign off again");
await shot("2-signed-off");

// ---------- Place in layout from the Macro tab: no schematic uses it, so the open cell's layout ----------

const before = (await layout()).refs?.filter((r) => r.cell === CELL).length ?? 0;
const place = page.locator('[data-digital="place-macro"]');
assert.equal(await place.innerText(), "Place in layout");
await place.click();
await page.locator('[data-layout="canvas"]').waitFor();
assert.equal(await page.evaluate("window.latchworks.useApp.getState().workspace"), "layout", "it opens the layout");
const again = await layout();
assert.equal(again.refs?.filter((r) => r.cell === CELL).length, before + 1, "with one more placement of the macro");
await shot("3-placed-from-foundry");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`SKY130: ${CELL} placed with ${wires} access shapes, turned with its wiring, signed off in the Foundry tab, placed again from the Macro tab: OK`);
