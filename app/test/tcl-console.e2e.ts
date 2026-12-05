// The Tcl console through the real UI in headless Chromium: Layout → Edit → Script opens it under the canvas,
// Add file puts Tiny Tapeout's tile DEF in its folder, the template (examples/scripts/
// tt_analog_init.tcl, unchanged) runs on the open cell, the layout becomes the tile with its two
// supply stripes as one undo step, the written GDS, LEF and .mag are listed to save, an error
// names its line, and Ctrl+Z brings the generated layout back. Starts its own dev backend and Vite.
//
//   node test/tcl-console.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { inverterCell } from "../src/model/examples.ts";
import type { Project } from "../../core/model/types.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { writeProjectDir } from "../../tools/cli.ts";

const shots = shotsDir();
const root = join(import.meta.dirname, "..", "..");
const work = tempDir("latchworks-tcl-e2e-");
const uiPort = process.env.LATCHWORKS_TCL_UI_PORT ?? "5197";
const apiPort = process.env.LATCHWORKS_TCL_API_PORT ?? "5198";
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

const pdk = loadPdk("sky130");
const dir = join(work, "tile");
mkdirSync(dir, { recursive: true });
const project: Project = { format: "latchworks.project/0", name: "tile", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [inverterCell(pdk)] };
writeProjectDir(dir, project);
const script = readFileSync(join(root, "examples/scripts/tt_analog_init.tcl"), "utf8");
const def = readFileSync(join(root, "test/fixtures/harness/sky130-tt_analog_1x2.def"));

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
  await page.evaluate(() => (window as any).latchworks.actions.setWorkspace("layout"));
  await page.evaluate(() => (window as any).latchworks.layoutActions.generateFromSchematic());
  const generated = await L<number>("(s, l) => l.shapes.length");

  // Edit → Script.
  await page.locator(".rb-tab", { hasText: /^Edit$/ }).click();
  await page.locator('[data-tut-id="rb-lay-script"]').click();
  const con = page.locator('[data-tcl="console"]');
  await con.waitFor();
  const chooser = page.waitForEvent("filechooser");
  await con.getByRole("button", { name: "Add file" }).click();
  await (await chooser).setFiles({ name: "tt_analog_1x2.def", mimeType: "text/plain", buffer: def });
  await con.getByText("Added tt_analog_1x2.def to the console's folder.").waitFor();
  await con.locator('[data-tcl="input"]').fill(script);
  await con.locator('[data-tcl="run"]').click();
  await con.getByText("Drawing power stripe VGND at 4um").waitFor();
  await con.getByText(/Applied to the layout of .* as one step; Ctrl\+Z undoes it\./).waitFor();
  const tile = await L<{ name: string; pins: number; stripes: string[]; bbox: number[] }>("(s, l) => ({ name: l.name, pins: l.pins.length, stripes: l.pins.filter((p) => /^V/.test(p.name)).map((p) => `${p.name} ${p.layer} ${p.x1} ${p.x2}`), bbox: [l.bbox.x1, l.bbox.y1, l.bbox.x2, l.bbox.y2] })");
  assert.deepEqual(tile, { name: "tt_um_analog_example", pins: 53, stripes: ["VDPWR MET5 1000 3000", "VGND MET5 4000 6000"], bbox: [0, 0, 161000, 225760] });
  for (const f of ["gds/tt_um_analog_example.gds", "lef/tt_um_analog_example.lef", "tt_um_analog_example.mag"]) await con.locator(".tcl-file-name", { hasText: f }).waitFor();
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: join(shots, "tcl-console.png") });

  // An error says its line and what to do, and changes nothing.
  await con.locator('[data-tcl="input"]').fill("box 0 0 1um 1um\n\npaint met9");
  await con.locator('[data-tcl="input"]').press("Control+Enter");
  await con.getByText(/Line 3: "met9" is not a layer of SKY130/).waitFor();
  await con.getByText("Fix line 3, then run it again.").waitFor();
  assert.equal(await L<string>("(s, l) => l.name"), "tt_um_analog_example");

  // One undo step: the generated layout again.
  await page.evaluate(() => (window as any).latchworks.layoutActions.undo());
  assert.equal(await L<number>("(s, l) => l.shapes.length"), generated);
  assert.deepEqual(errors, [], errors.join("\n"));
  console.log(`tcl console e2e passed; screenshots in ${shots}`);
} finally {
  await browser.close();
  stopAll();
  rmSync(work, { recursive: true, force: true });
}
