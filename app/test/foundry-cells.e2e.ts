// Drives fixed foundry cells through the real UI in headless Chromium: the bandgap starter's
// PNPs are laid out as the foundry's own bipolar cells (placements with their outline and
// label), the built-in DRC is clean, a bipolar is turned with its foundry placement, Descend (X)
// opens the foundry's geometry read-only and Return (Shift+X) comes back, and the GDSII export
// carries the foundry's structure byte for byte (read through the backend from the installed
// PDK). Needs `npm run dev` and `npm run backend`, and the PDK installed (`npm run setup`).
//
//   PDK_CARD="GF180MCU" node test/foundry-cells.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { gdsStructureTree, readGds, validateGds } from "../../core/gds.ts";
import { loadPdk, techDir } from "../../core/pdk-node.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `foundry-${name}.png`) });

type Ref = { id: string; cell: string; x: number; y: number; rot: number; mirror?: boolean; device?: string };
type Lay = { name: string; refs?: Ref[]; library?: Record<string, { name: string; foundry?: { structure: string; file: string; label?: string } }> };
const S = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); const l = s.layouts[a.cellId]; return (${fn})(s, l, a); })()`) as Promise<T>;
const layout = () => S<Lay>("(s, l) => l");

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const pdk = loadPdk(pdkId);
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("bg", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)}, { template: "bandgap" })`);
await page.waitForFunction("!!window.latchworks.useApp.getState().project?.cells.length");
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();

// ---------- the PNPs are placements of the foundry's cell ----------

const gen = await layout();
const fixed = (gen.refs ?? []).filter((r) => gen.library?.[r.cell]?.foundry);
assert.ok(fixed.length >= 2, `foundry placements: ${(gen.refs ?? []).map((r) => r.cell).join(", ")}`);
const structure = gen.library![fixed[0].cell].foundry!.structure;
const file = gen.library![fixed[0].cell].foundry!.file;
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
assert.deepEqual(await S<string[]>("(s) => s.drc.map((v) => v.message)"), [], "built-in DRC clean");
await shot("1-generated");

// ---------- turn one bipolar: its foundry placement turns with it ----------

const q = fixed[0].device!;
await page.evaluate(`window.latchworks.layoutActions.rotateInstance(${JSON.stringify(q)})`);
const turned = (await layout()).refs!.find((r) => r.id === fixed[0].id)!;
assert.equal(turned.rot, 270, "the placement turned a quarter clockwise");
await page.keyboard.press("Control+z");
assert.equal((await layout()).refs!.find((r) => r.id === fixed[0].id)!.rot, 0, "undo turns it back");

// ---------- descend read-only, return ----------

await page.evaluate(`window.latchworks.useLayout.setState({ selectedRef: ${JSON.stringify(fixed[0].id)} })`);
await page.evaluate(`window.latchworks.layoutActions.descend()`);
await page.locator('[data-layout="foundry-peek"]').waitFor();
assert.match(await page.locator('[data-layout="hierarchy"]').innerText(), /foundry cell, read-only/);
const peek = await S<{ cell: string; shapes: number; refs: number }>("(s) => ({ cell: s.foundryPeek.cell, shapes: s.foundryPeek.layout.shapes.length, refs: (s.foundryPeek.layout.refs ?? []).length })");
assert.equal(peek.cell, structure);
assert.ok(peek.shapes + peek.refs > 0, "the foundry's geometry is shown");
assert.equal((await layout()).name, gen.name, "the layout being edited is unchanged");
await shot("2-foundry-cell");
await page.locator('[data-layout="return"]').click();
assert.equal(await S<unknown>("(s) => s.foundryPeek"), null, "Return closes it");
assert.equal(await S<string | null>("(s) => s.selectedRef"), fixed[0].id);

// ---------- the GDSII holds the foundry's structure byte for byte ----------

await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download");
await page.locator('[data-tut-id="rb-lay-gds"]').click();
const bytes = new Uint8Array(readFileSync(await (await download).path()));
assert.ok(validateGds(bytes).ok, "valid GDSII");
const installed = gdsStructureTree(new Uint8Array(readFileSync(join(techDir(pdk), file))), structure).cells;
const written = gdsStructureTree(bytes, structure).cells;
assert.deepEqual(written.map((c) => c.name), installed.map((c) => c.name));
for (let i = 0; i < written.length; i++) assert.deepEqual(written[i].raw, installed[i].raw, `${written[i].name} written unchanged`);
const lib = readGds(bytes);
assert.equal(lib.cells.filter((c) => c.name === structure).length, 1, "written once");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: foundry cells through the UI OK (${fixed.length} placements of ${structure})`);
