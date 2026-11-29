// Drives the real UI in headless Chromium through the device operating-point annotation:
// an operating-point run on the inverter with its input at mid-supply, the values beside
// the devices in every mode and both themes, the hover table, the properties section with
// copy as text, the browser's region tags, the table with sorting and CSV export, stale
// results, and a block looked at on its own sheet. Needs `npm run dev` and `npm run backend`.
//
//   node test/annotation.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { loadPdk } from "../../core/pdk-node.ts";
import { inverterCell, nand2BenchCell, nand2Cell } from "../src/model/examples.ts";

const shots = process.argv[2] ?? join(tmpdir(), "latchworks-shots");
mkdirSync(shots, { recursive: true });
const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, permissions: ["clipboard-read", "clipboard-write"], acceptDownloads: true });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;
const run = (code: string) => page.evaluate(`(() => { const { useApp, actions, useOp, opActions } = window.latchworks; const s = useApp.getState(); ${code} })()`);
/** The operating point as the open sheet shows it. */
const op = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const v = window.latchworks.opView(); return (${fn})(v, window.latchworks.useOp.getState()); })()`) as Promise<T>;
const opDone = () => page.waitForFunction("window.latchworks.useOp.getState().status === 'done' && !!window.latchworks.opView() && !window.latchworks.opView().stale", null, { timeout: 60_000 });

async function at(x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
async function click(x: number, y: number) {
  const p = await at(x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}
const annotateMenu = async (item: RegExp) => {
  await page.getByRole("tab", { name: "View" }).click();
  await page.locator('[data-tut-id="rb-annotate"]').click();
  await page.getByRole("menu").getByRole(item.source.includes("Compute") || item.source.includes("Table") ? "menuitem" : "menuitemradio", { name: item }).click();
};

const dir = mkdtempSync(join(tmpdir(), "latchworks-e2e-"));
const card = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: card }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
await run("useApp.setState({ tutorial: false });");

// The project: the inverter with its input held at half the supply, and a NAND gate used as a block in a bench.
const pdkId = await state<string>("(s) => s.project.pdk.id");
const pdk = loadPdk(pdkId);
const vdd = pdk.supplies[pdk.defaultSupply].nominal;
const first = await state<{ id: string; name: string }>("(s, c) => ({ id: c.id, name: c.name })");
const base = inverterCell(pdk);
const inverter = { ...base, id: first.id, name: first.name, parts: base.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: vdd / 2 } } : p)) };
const nand = nand2Cell(pdk);
const benchBase = nand2BenchCell(nand);
const bench = { ...benchBase, parts: benchBase.parts.map((p) => (p.kind === "vsource" ? { ...p, wave: { type: "dc", v: { supply: "default" } } } : p)) };
await run(`actions.editProject(p => ({ ...p, cells: ${JSON.stringify([inverter, nand, bench])} })); actions.zoomTo();`);
const [mp, mn] = inverter.parts.filter((p) => p.kind === "device").map((p) => p.name);

// ---- Nothing is annotated until asked for ----
assert.equal(await page.locator(".op-legend").count(), 0);
assert.equal(await state<string | undefined>("(s) => s.project.annotate"), undefined);
await shot("a0-before");

// ---- F6: compute the operating point; key values appear beside the devices ----
await page.locator("canvas.sheet").click({ position: { x: 20, y: 20 } });
await page.keyboard.press("F6");
await opDone();
assert.equal(await state<string>("(s) => s.project.annotate"), "key", "computing turns the annotation on");
assert.equal(await state<string>("(s) => s.sim.status"), "idle", "the simulation results are left alone");
const values = await op<Record<string, { region?: string; values: [string, number][]; kind: string }>>("(v) => Object.fromEntries(v.all.map(o => [o.path, o]))");
const val = (name: string, key: string) => {
  const v = values[name]?.values.find(([k]) => k === key)?.[1];
  assert.ok(v !== undefined, `${name} has ${key}`);
  return v;
};
assert.equal(values[mp].kind, "pmos");
assert.equal(values[mn].kind, "nmos");
for (const m of [mp, mn]) {
  assert.ok(["saturation", "triode"].includes(values[m].region ?? ""), `${m} conducts at mid-supply: ${values[m].region}`);
  for (const k of ["id", "vgs", "vds", "vth", "vdsat", "gm", "gds", "gm_id"]) val(m, k);
  assert.ok(Math.abs(val(m, "vgs") / (vdd / 2) - 1) < 0.01, `${m} sees half the supply on its gate`);
}
assert.ok(Math.abs(val(mp, "id") / val(mn, "id") - 1) < 0.01, "both transistors carry the same current");
assert.ok(Math.abs(val(`supply_${pdk.defaultSupply}`, "i") / val(mn, "id") - 1) < 0.01, "and the supply delivers it");
await page.locator(".op-legend").waitFor();
assert.match((await page.locator(".op-legend").textContent())!, /Operating point.*saturation.*triode.*subthreshold.*cutoff/);
assert.equal(await page.locator(".tree-row .region-tag").count(), 2, "the browser shows the region of each transistor");
await page.mouse.move(5, 5);
await shot("a1-key-light");

// ---- The View tab chooses what is shown; the ribbon stays one row ----
await annotateMenu(/All values/);
assert.equal(await state<string>("(s) => s.project.annotate"), "all");
await shot("a2-all-light");
await annotateMenu(/Region only/);
await shot("a3-region-light");
await page.getByRole("tab", { name: "View" }).click();
await page.locator('[data-tut-id="rb-annotate"]').click();
await shot("a4-menu");
await page.keyboard.press("Escape");
await page.setViewportSize({ width: 1280, height: 800 });
for (const tab of ["Draw", "Edit", "Simulate", "View", "Export", "Help"]) {
  await page.getByRole("tab", { name: tab }).click();
  // The ribbon re-measures after a tab change; give it a moment to settle on a density.
  await page.waitForFunction(() => { const e = document.querySelector(".rb-groups"); return !!e && e.scrollWidth <= e.clientWidth + 1; }, null, { timeout: 3000 }).catch(() => {});
  // One row: every button's top within a few pixels of the first (the Run button has a 1 px margin).
  // Buttons folded into a group's drop-down (or a hidden group) are not drawn; skip them.
  const tops = await page.locator(".rb-groups .rb-btn").evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0 && !e.closest(".rb-off")).map((e) => e.getBoundingClientRect().top));
  assert.ok(Math.max(...tops) - Math.min(...tops) < 8, `the ${tab} tab is one row at 1280 px (button tops ${Math.min(...tops)} to ${Math.max(...tops)})`);
  const [scrollW, clientW] = await page.locator(".rb-groups").evaluate((el) => [el.scrollWidth, el.clientWidth]);
  const groups = await page.locator(".rb-group").evaluateAll((els) => els.map((e) => `${e.querySelector(".rb-btn")?.textContent}=${Math.round(e.getBoundingClientRect().width)}`).join(" "));
  assert.ok(scrollW <= clientW + 1, `the ${tab} tab fits in 1280 px (needs ${scrollW} px, has ${clientW} px; groups ${groups})`);
}
await page.setViewportSize({ width: 1440, height: 900 });
await annotateMenu(/Key values/);

// ---- Hover: the full table of the device under the pointer ----
{
  const p = await at(190, 200);
  await page.mouse.move(p.x, p.y);
  await page.waitForTimeout(150);
  await shot("a5-hover");
}

// ---- Properties: every value, and copy as text ----
await click(190, 200);
assert.equal(await page.locator(".props").count(), 0, "selecting a part does not open its properties");
await page.keyboard.press("q");
await page.locator(".op-section").waitFor();
const section = (await page.locator(".op-section").textContent())!;
for (const k of ["region", "id", "vgs", "vds", "vth", "vov", "vdsat", "gm", "gds", "gm/id"]) assert.ok(section.includes(k), `the properties panel lists ${k}`);
await page.getByRole("button", { name: "Copy as text" }).click();
const copied = await page.evaluate("navigator.clipboard.readText()") as string;
assert.match(copied.split("\n")[0], new RegExp(`^${mn} \\(${pdk.defaultDevices.nmos}\\)  .*°C$`));
assert.match(copied, /^region +(saturation|triode)$/m);
assert.match(copied, /^gm\/id +[\d.]+ 1\/V$/m);
await shot("a6-properties");
// A p-channel device names its voltages in its own polarity.
await click(190, 100);
await page.locator(".op-section").getByText("vsg").waitFor();
await page.keyboard.press("Escape");

// ---- The table: every device, sorted, exported ----
await annotateMenu(/Table of all devices/);
await page.locator(".op-table").waitFor();
const names = () => page.locator(".op-table tbody tr td:first-child").allTextContents();
assert.deepEqual(await names(), [mp, mn].sort());
await page.locator(".op-table th button", { hasText: /^gm \(S\)/ }).click();
const byGm = await names();
assert.deepEqual(byGm, [mp, mn].sort((a, b) => val(b, "gm") - val(a, "gm")), "a first click on a quantity sorts from the largest down");
await page.locator(".op-table th button", { hasText: /^gm \(S\)/ }).click();
assert.deepEqual(await names(), [...byGm].reverse());
await page.locator(".op-table tbody tr", { has: page.locator("td:first-child", { hasText: new RegExp(`^${mn}$`) }) }).click();
assert.deepEqual(await state<string[]>("(s, c) => s.selection.parts.map(id => c.parts.find(p => p.id === id).name)"), [mn], "a row selects its part");
await shot("a7-table-light");
const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export CSV" }).click()]);
const csv = readFileSync((await download.path())!, "utf8").trim().split("\n");
assert.match(csv[0], /^device,kind,type,region,id \(A\),vgs \(V\),vds \(V\),vth \(V\),vov \(V\),vdsat \(V\),gm \(S\),gds \(S\)/);
assert.equal(csv.length, 3);
assert.ok(csv.some((l) => l.startsWith(`${mn},nmos,${pdk.defaultDevices.nmos},`)));
await page.locator(".seg button", { hasText: "Passives, diodes and sources" }).click();
assert.ok((await names()).includes("V1"));
await page.locator(".seg button", { hasText: "Transistors" }).click();
await page.keyboard.press("Escape");

// ---- A change to the drawing: the values are dimmed and said to be out of date ----
await run(`actions.edit(c => ({ ...c, parts: c.parts.map(p => p.name === ${JSON.stringify(mn)} ? { ...p, params: { ...p.params, m: 2 } } : p) }));`);
assert.equal(await op<boolean>("(v) => v.stale"), true);
await page.locator(".op-legend .op-note.warn", { hasText: "Out of date" }).waitFor();
await page.locator(".op-table-wrap .stale-note").waitFor();
await page.mouse.move(5, 5);
await shot("a8-stale");
await page.locator(".op-legend").getByRole("button", { name: "Update" }).click();
await opDone();
const doubled = await op<number>(`(v) => v.all.find(o => o.path === ${JSON.stringify(mn)}).values.find(([k]) => k === "id")[1]`);
// How much more depends on which transistor limits the branch.
assert.ok(doubled > val(mn, "id") * 1.005, `two transistors in parallel pull more current: ${doubled} against ${val(mn, "id")}`);

// ---- A Simulate brings the annotation up to date with it ----
await run(`actions.edit(c => ({ ...c, parts: c.parts.map(p => p.name === ${JSON.stringify(mn)} ? { ...p, params: { ...p.params, m: 1 } } : p) }));`);
assert.equal(await op<boolean>("(v) => v.stale"), true);
await page.keyboard.press("F5");
await page.waitForFunction("window.latchworks.useApp.getState().sim.status === 'done'", null, { timeout: 60_000 });
await opDone();
const back = await op<number>(`(v) => v.all.find(o => o.path === ${JSON.stringify(mn)}).values.find(([k]) => k === "id")[1]`);
assert.ok(Math.abs(back / val(mn, "id") - 1) < 1e-6, "after simulating, the values are those of the drawing again");

// ---- Dark theme ----
await run('actions.setTheme("dark"); useApp.setState({ bottomTab: "op", bottomOpen: true });');
await page.mouse.move(5, 5);
await page.waitForTimeout(200);
await shot("a9-key-dark");
await annotateMenu(/All values/);
{
  const p = await at(190, 100);
  await page.mouse.move(p.x, p.y);
  await page.waitForTimeout(150);
  await shot("a10-all-hover-dark");
}

// ---- Hierarchy: a block's devices, seen on the block's own sheet ----
await run(`actions.openCell(${JSON.stringify(bench.id)});`);
assert.equal(await page.locator(".op-legend").count(), 0, "nothing computed for this sheet: no legend in the way");
await page.keyboard.press("F6");
await opDone();
const block = bench.parts.find((p) => p.kind === "block")!;
const inside = await op<string[]>("(v) => v.all.map(o => o.path)");
for (const part of nand.parts.filter((p) => p.kind === "device")) assert.ok(inside.includes(`${block.name}/${part.name}`), `${block.name}/${part.name} is in the run`);
await page.mouse.move(5, 5);
await shot("a11-bench-dark");
// Double-click the block to look inside: its transistors carry the values of this run.
{
  const p = await at(block.x, block.y);
  await page.mouse.dblclick(p.x, p.y);
}
await page.waitForFunction(`window.latchworks.useApp.getState().cellId === ${JSON.stringify(nand.id)}`);
assert.equal(await op<string>("(v) => v.prefix"), `${block.name}/`);
await page.locator(".op-legend", { hasText: `block ${block.name}` }).waitFor();
assert.equal(await page.locator(".tree-row .region-tag").count(), 4, "all four transistors of the gate have a region");
const regions = await page.evaluate(`(() => { const { useApp, opView } = window.latchworks; const s = useApp.getState(); const c = s.project.cells.find(c => c.id === s.cellId); const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; return c.parts.filter(p => p.kind === "device").map(p => [pdk.devices.find(d => d.id === p.device).kind, opView().of(p).region]); })()`) as [string, string][];
// Both inputs are high: the pull-ups are off and the pull-downs are on with nothing across them.
for (const [kind, region] of regions) assert.equal(region, kind === "pmos" ? "cutoff" : "triode");
await page.waitForTimeout(200);
await shot("a12-inside-block-dark");
await run('actions.setTheme("light");');
await page.waitForTimeout(200);
await shot("a13-inside-block-light");

// ---- The choice is saved with the project ----
await page.waitForTimeout(1200);
const index = JSON.parse(readFileSync(join(dir, "my-first-inverter", "project.json"), "utf8"));
assert.equal(index.annotate, "all");
await annotateMenu(/^Off/);
assert.equal(await page.locator(".op-legend").count(), 0);
assert.equal(await page.locator(".tree-row .region-tag").count(), 4, "the browser keeps the regions of the last run");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`annotation e2e passed on ${pdkId}; screenshots in ${shots}`);
