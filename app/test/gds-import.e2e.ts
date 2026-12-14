// GDS import through the real UI in headless Chromium: Layout → Export → Import GDS (and
// Ctrl+Shift+G) picks a file, the dialog lists the layer the PDK has no layout layer for, one
// is read as metal 3, the import replaces the cell's layout, the live DRC flags the narrow strip
// that was added on purpose, LVS still matches, and Ctrl+Z brings the old layout back.
// Starts its own dev backend and Vite on spare ports.
//
//   node test/gds-import.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { chooseOption, launchBrowser, selectValue, shotsDir, tempDir } from "./e2e-env.ts";
import { toCircuit } from "../../core/model/circuit.ts";
import { inverterCell } from "../src/model/examples.ts";
import type { Project } from "../../core/model/types.ts";
import { readGds, writeGds } from "../../core/gds.ts";
import { exportGds, generateLayoutFromCell } from "../../core/layout.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { writeProjectDir } from "../../tools/cli.ts";

const shots = shotsDir();
const root = join(import.meta.dirname, "..", "..");
const work = tempDir("latchworks-gds-e2e-");
const uiPort = process.env.LATCHWORKS_GDS_UI_PORT ?? "5195";
const apiPort = process.env.LATCHWORKS_GDS_API_PORT ?? "5196";
const env = { ...process.env, LATCHWORKS_LIVE_DIR: join(work, "live"), LATCHWORKS_UI_PORT: uiPort, LATCHWORKS_API_PORT: apiPort };
const children: ChildProcess[] = [];
const stopAll = () => children.forEach((c) => c.kill());
process.on("exit", stopAll);
children.push(spawn(process.execPath, [join(root, "tools", "dev-backend.ts")], { env, stdio: "ignore" }));
children.push(spawn(process.execPath, [join(root, "app", "node_modules", "vite", "bin", "vite.js")], { cwd: join(root, "app"), env, stdio: "ignore" }));
for (let i = 0; ; i++) {
  const ok = await fetch(`http://localhost:${uiPort}/`).then((r) => r.ok).catch(() => false);
  const api = await fetch(`http://127.0.0.1:${apiPort}/api/listPdks`, { method: "POST", body: "{}" }).then((r) => r.ok).catch(() => false);
  if (ok && api) break;
  if (i > 120) throw new Error("the dev servers did not start");
  await new Promise((r) => setTimeout(r, 500));
}

// The inverter, its layout as our exporter writes it, plus a box on 81/4 (no sky130 layout
// layer) and a 50 nm met1 strip (68/20, too narrow).
const pdk = loadPdk("sky130");
const dir = join(work, "gds amp");
mkdirSync(dir, { recursive: true });
const cell = inverterCell(pdk);
const project: Project = { format: "latchworks.project/0", name: "gds amp", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
writeProjectDir(dir, project);
const lib = readGds(exportGds(generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }), { pdk }));
const top = lib.cells[lib.cells.length - 1];
top.boxes!.push({ layer: 81, datatype: 4, x1: 0, y1: -3000, x2: 1000, y2: -2000 }, { layer: 68, datatype: 20, x1: 20000, y1: -3000, x2: 20050, y2: -1000 });
const gds = writeGds(lib);

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
const L = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const a = window.latchworks.useApp.getState(); return (${fn})(s, s.layouts[a.cellId], a); })()`) as Promise<T>;

try {
  await page.goto(`http://localhost:${uiPort}/`);
  await page.waitForFunction(() => (window as any).latchworks?.useApp.getState().pdks.length > 0, null, { timeout: 30_000 });
  await page.evaluate((d) => (window as any).latchworks.actions.openProject(d), dir);
  await page.locator("canvas.sheet").waitFor();
  // A generated layout first, so the import has something to replace (and Ctrl+Z something to bring back).
  await page.evaluate(() => (window as any).latchworks.actions.setWorkspace("layout"));
  await page.evaluate(() => (window as any).latchworks.layoutActions.generateFromSchematic());
  const generated = await L<number>("(s, l) => l.shapes.length");

  // From the ribbon: Export → Import GDS.
  await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-tut-id="rb-lay-import-gds"]').click();
  await (await chooser).setFiles({ name: "inverter.gds", mimeType: "application/octet-stream", buffer: Buffer.from(gds) });
  const dialog = page.locator('[data-gds="dialog"]');
  await dialog.waitFor();
  assert.equal(await selectValue(dialog.locator('[data-gds="cell"]')), top.name, "the top cell is chosen");
  const row = dialog.locator('[data-gds-layer="81/4"]');
  assert.match(await row.innerText(), /81\/4[\s\S]*1[\s\S]*Keep as drawn[\s\S]*not one of the SKY130 layout layers/);
  await new Promise((r) => setTimeout(r, 400)); // the dialog's fade-in
  await page.screenshot({ path: join(shots, "gds-import-dialog.png") });
  await chooseOption(row.locator(".select"), "MET3");
  assert.match(await row.innerText(), /Read as Metal 3 \(met2\)/);
  await dialog.locator('[data-gds="import"]').click();
  await dialog.waitFor({ state: "detached" });

  const shapes = await L<{ layer: string; x1: number; x2: number }[]>("(s, l) => l.shapes.map((x) => ({ layer: x.layer, x1: x.x1, x2: x.x2 }))");
  assert.ok(shapes.some((x) => x.layer === "MET3" && x.x1 === 0 && x.x2 === 1000), "81/4 read as metal 3");
  assert.ok(shapes.some((x) => x.layer === "MET2" && x.x1 === 20000 && x.x2 === 20050), "the narrow strip");
  await page.waitForFunction(() => (window as any).latchworks.useLayout.getState().drc.some((v: any) => v.rule === "width" && v.bbox.x1 === 20000));
  await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
  assert.equal(await L<number>("(s) => s.drc.length"), 1, `only the narrow strip breaks a rule: the rest of the import is DRC-clean (${(await L<string[]>("(s) => s.drc.map((v) => v.message)")).join("; ")})`);
  assert.equal(await L<boolean>("(s) => s.drawerOpen && s.drawer === 'drc'"), true, "the DRC list opens");
  await page.evaluate(() => (window as any).latchworks.layoutActions.runLvsNow());
  assert.equal(await L<boolean>("(s) => s.lvs.clean"), true, "the imported shapes still match the schematic");
  await page.screenshot({ path: join(shots, "gds-import-done.png") });

  // Ctrl+Z: the generated layout again. Ctrl+Shift+G opens the picker too.
  await page.evaluate(() => (window as any).latchworks.layoutActions.undo());
  assert.equal(await L<number>("(s, l) => l.shapes.length"), generated);
  const again = page.waitForEvent("filechooser");
  await page.keyboard.press("Control+Shift+g");
  await (await again).setFiles({ name: "broken.gds", mimeType: "application/octet-stream", buffer: Buffer.from([0, 4, 5, 0]) });
  await page.getByText(/broken\.gds could not be read as GDSII or OASIS .* Export it again/).waitFor();
  assert.deepEqual(errors, [], errors.join("\n"));
  console.log(`gds import e2e passed; screenshots in ${shots}`);
} finally {
  await browser.close();
  stopAll();
  rmSync(work, { recursive: true, force: true });
}
