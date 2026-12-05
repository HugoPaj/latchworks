// The Tcl console through the real UI in headless Chromium: Layout → Edit → Run script picks
// Tiny Tapeout's template (examples/scripts/tt_analog_init.tcl, unchanged) with the tile's DEF and
// sources it in the console under the canvas; the layout becomes the tile with its two supply
// stripes as one undo step, each written GDS, LEF and .mag is a transcript row with Save, a typed
// command runs on Enter and comes back with Up, an error names its line, and Ctrl+Z brings the
// generated layout back. Starts its own dev backend and Vite.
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

  // Edit → Run script: the script and the tile DEF picked together, sourced at once in the console.
  await page.locator(".rb-tab", { hasText: /^Edit$/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.locator('[data-tut-id="rb-lay-script"]').click();
  await (await chooser).setFiles([
    { name: "tt_analog_init.tcl", mimeType: "text/plain", buffer: Buffer.from(script) },
    { name: "tt_analog_1x2.def", mimeType: "text/plain", buffer: def },
  ]);
  const con = page.locator('[data-tcl="console"]');
  await con.waitFor();
  await con.getByText("source tt_analog_init.tcl").waitFor();
  await con.getByText("Drawing power stripe VGND at 4um").waitFor();
  const tile = await L<{ name: string; pins: number; stripes: string[]; bbox: number[] }>("(s, l) => ({ name: l.name, pins: l.pins.length, stripes: l.pins.filter((p) => /^V/.test(p.name)).map((p) => `${p.name} ${p.layer} ${p.x1} ${p.x2}`), bbox: [l.bbox.x1, l.bbox.y1, l.bbox.x2, l.bbox.y2] })");
  assert.deepEqual(tile, { name: "tt_um_analog_example", pins: 53, stripes: ["VDPWR MET5 1000 3000", "VGND MET5 4000 6000"], bbox: [0, 0, 161000, 225760] });
  // Each written file is a transcript row with Save; the Files menu lists the folder.
  for (const f of ["gds/tt_um_analog_example.gds", "lef/tt_um_analog_example.lef", "tt_um_analog_example.mag"]) await con.locator(".tcl-row", { hasText: `Wrote ${f}` }).getByRole("button", { name: "Save" }).waitFor();
  await con.getByRole("button", { name: /Files/ }).waitFor();

  // A typed command runs on Enter and is recalled with Up.
  const input = con.locator('[data-tcl="input"]');
  await input.fill("box 0 0 1um 1um");
  await input.press("Enter");
  await con.locator(".tcl-row.in", { hasText: "box 0 0 1um 1um" }).waitFor();
  assert.equal(await input.inputValue(), "");
  await input.press("ArrowUp");
  assert.equal(await input.inputValue(), "box 0 0 1um 1um");
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: join(shots, "tcl-console.png") });

  // An error says its line and what to do, and changes nothing.
  await con.locator('[data-tcl="input"]').fill("box 0 0 1um 1um\n\npaint met9");
  await con.locator('[data-tcl="input"]').press("Control+Enter");
  await con.getByText(/Line 3: "met9" is not a layer of SKY130/).waitFor();
  await con.getByText("Fix line 3, then run it again.").waitFor();
  assert.equal(await L<string>("(s, l) => l.name"), "tt_um_analog_example");

  // The panel toggles beside the command search hide and show each panel, as do Ctrl+J, Ctrl+B
  // and Ctrl+Shift+B.
  const left = page.locator("aside.si-left"), right = page.locator("aside.si-right");
  await page.locator('[data-panel-toggle="left"]').click();
  await left.waitFor({ state: "detached" });
  await page.locator('[data-panel-toggle="right"]').click();
  await right.waitFor({ state: "detached" });
  await page.locator('[data-panel-toggle="bottom"]').click();
  await con.waitFor({ state: "detached" });
  await page.locator("canvas.si-overlay").first().click({ position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press("Control+j");
  await con.waitFor();
  await page.keyboard.press("Control+b");
  await left.waitFor();
  await page.keyboard.press("Control+Shift+b");
  await right.waitFor();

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
