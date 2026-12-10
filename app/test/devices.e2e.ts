// Drives the real UI in headless Chromium through the full device and source set: the
// All Devices and All Sources menus, the passives, the properties of each new kind of part,
// a picture of every symbol, and a sine source simulated through a divider drawn by hand.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/devices.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { join } from "node:path";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;
const run = (code: string) => page.evaluate(`(() => { const { useApp, actions } = window.latchworks; const s = useApp.getState(); const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; ${code} })()`);

async function at(x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
/** Selects the part at (x, y) and ensures the docked Properties panel is open. */
async function inspect(x: number, y: number) {
  await click(x, y);
  if (!(await page.locator('[data-panel="properties"]').isVisible())) await page.keyboard.press("q");
}
async function click(x: number, y: number) {
  const p = await at(x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}
/** Clicks a ribbon button, then the sheet, then leaves the placing tool. */
async function placeFromRibbon(id: string, x: number, y: number) {
  await clickRibbon(page, "Draw", id);
  await click(x, y);
  await page.keyboard.press("Escape");
}
async function wire(...pts: [number, number][]) {
  await page.keyboard.press("w");
  for (const [x, y] of pts) await click(x, y);
  // Still drawing: Enter keeps what was placed (Esc would throw it away); else Esc leaves the tool.
  await page.keyboard.press((await page.evaluate("window.latchworksWiring?.()")) ? "Enter" : "Escape");
}
const names = () => state<string[]>("(s, c) => c.parts.map(p => p.name)");

const dir = tempDir("latchworks-e2e-");
const pdk = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
await run("useApp.setState({ tutorial: false, ribbonTab: 'draw' });");

// ---- All Devices: one menu, grouped by kind, everything the PDK package lists ----
const devices = await state<{ id: string; kind: string; label: string }[]>("(s) => s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.devices.map(d => ({ id: d.id, kind: d.kind, label: d.label }))");
const kinds = [...new Set(devices.map((d) => d.kind))];
for (const k of ["nmos", "pmos", "resistor", "capacitor", "diode", "npn", "pnp"]) assert.ok(kinds.includes(k), `${pdk} lists a ${k}`);
await page.getByRole("button", { name: /All devices/i }).click();
assert.equal(await page.getByRole("menuitem").count(), devices.length, "the menu offers every device of the PDK");
for (const title of ["Transistors (MOS)", "Bipolar transistors", "Resistors", "Capacitors", "Diodes"]) await page.locator(".menu-title", { hasText: title }).first().waitFor();
await shot("d1-all-devices");
const pick = async (kind: string, x: number, y: number) => {
  const dev = devices.find((d) => d.kind === kind && !["nmos", "pmos"].includes(kind))!;
  if (!(await page.getByRole("menu").count())) await page.getByRole("button", { name: /All devices/i }).click();
  await page.getByRole("menuitem", { name: dev.label }).first().click();
  assert.equal(await state<string>("(s) => s.tool.proto.device"), dev.id);
  await click(x, y);
  await page.keyboard.press("Escape");
};
await pick("resistor", -200, -100);
await pick("capacitor", -120, -100);
await pick("diode", -40, -100);
await pick("npn", 60, -100);
await pick("pnp", 160, -100);
assert.deepEqual(await names(), ["R1", "C1", "D1", "Q1", "Q2"], "devices are named by what they are");

// ---- Passives and sources from the ribbon ----
await placeFromRibbon("res", -200, 20);
await placeFromRibbon("cap", -120, 20);
await placeFromRibbon("ind", -40, 20);
await placeFromRibbon("sine", 60, 20);
await page.getByRole("button", { name: /All sources/i }).click();
assert.equal(await page.getByRole("menuitem").count(), 8, "four voltage and four current sources");
await shot("d2-all-sources");
await page.getByRole("menuitem", { name: /DC current source/ }).click();
await click(160, 20);
await page.keyboard.press("Escape");
await page.getByRole("button", { name: /All sources/i }).click();
await page.getByRole("menuitem", { name: /Piecewise-linear voltage source/ }).click();
await click(260, 20);
await page.keyboard.press("Escape");
assert.deepEqual((await names()).slice(5), ["R2", "C2", "L1", "V1", "I1", "V2"]);
await run("actions.zoomTo();");
await shot("d3-placed");

// ---- Properties of each new kind ----
const body = () => page.locator(".props-body");
const field = (label: string) => page.locator(".props-body .field", { has: page.locator(".field-label", { hasText: label }) }).first().locator("input, select, textarea");
await click(260, 20); // the PWL source
await page.keyboard.press("q"); // properties open when asked for, then follow the selection
await body().getByText("Points (time").waitFor();
await field("Points").fill("0 0\n1n 0.5\n3n 0.2");
await field("Points").blur();
assert.deepEqual(await state<number[][]>("(s, c) => c.parts.find(p => p.name === 'V2').wave.points"), [[0, 0], [1e-9, 0.5], [3 * 1e-9, 0.2]]);
await field("Points").fill("0 0\n3n 1\n2n 0");
await field("Points").blur();
await body().getByText("Line 3 must be later than line 2").waitFor();
await field("AC magnitude").fill("1");
await field("AC magnitude").blur();
assert.deepEqual(await state<object>("(s, c) => c.parts.find(p => p.name === 'V2').ac"), { mag: 1, phase: 0 });
await shot("d4-props-pwl");

await inspect(60, 20); // the sine source
await body().getByText("Swings between").waitFor();
await field("Frequency").fill("10meg");
await field("Frequency").blur();
assert.equal(await state<number>("(s, c) => c.parts.find(p => p.name === 'V1').wave.freq"), 10e6);
await shot("d5-props-sine");

await inspect(160, 20); // the current source
await body().getByText("Current source").waitFor();
await field("Current").fill("25u");
await field("Current").blur();
assert.equal(await state<number>("(s, c) => c.parts.find(p => p.name === 'I1').wave.v"), 25 * 1e-6);

await inspect(-200, 20); // the ideal resistor
await field("Resistance").fill("4.7k");
await field("Resistance").blur();
assert.equal(await state<number>("(s, c) => c.parts.find(p => p.name === 'R2').value"), 4700);

await inspect(-200, -100); // the PDK resistor: limits from the package
await body().getByText("Rated voltage").waitFor();
const res = devices.find((d) => d.kind === "resistor")!;
assert.equal(await body().locator("h3").innerText(), res.label);
await field("Length").fill("0.0001");
await field("Length").blur();
await body().getByText(/Minimum is/).waitFor();
await shot("d6-props-pdk-resistor");
await page.keyboard.press("Escape");

// ---- Sign-off standing: a mark and the reason in the device menu, the note in the properties ----
type Dev = { id: string; label: string; params: Record<string, { choices?: number[]; withheld?: { values: number[] } }> };
const pk = await state<{ devices: Dev[]; layout?: { devices?: Record<string, { signoff?: boolean; signoffNote?: string; cell?: string }>; cells?: Record<string, { params?: Record<string, number>; upright?: string }>; lvsBlackBox?: { fromPins?: string[] } } }>("(s) => s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk");
const standing = (d: Dev) => pk.layout?.devices?.[d.id];
const notReady = pk.devices.filter((d) => !standing(d)?.signoff);
await page.getByRole("button", { name: /All devices/i }).click();
for (const d of notReady) {
  const item = page.locator(`[role=menuitem][data-device="${d.id}"]`);
  const note = standing(d)!.signoffNote!;
  assert.equal(await item.getAttribute("data-signoff"), "not-ready", d.id);
  assert.equal((await item.locator("[data-signoff-mark]").innerText()).toLowerCase(), "not sign-off ready", d.id);
  assert.equal(await item.locator("[data-signoff-why]").innerText(), note, `${d.id}: the reason under the name`);
  assert.ok((await item.getAttribute("title"))!.includes(`Not sign-off ready: ${note}`), `${d.id}: the reason on hover`);
}
for (const d of pk.devices.filter((x) => standing(x)?.signoff)) assert.equal(await page.locator(`[data-device="${d.id}"] [data-signoff-mark]`).count(), 0, `${d.id} is ready: no mark`);
if (notReady.length) await shot("d6b-not-signoff-ready");
await page.keyboard.press("Escape");
/** Places a device off to the side and selects it, so the properties show it. */
const placeAndSelect = async (id: string) => {
  await run(`actions.place({ kind: "device", device: "${id}", name: "Z?", x: 520, y: -100, rot: 0, flip: false });`);
  const pid = await state<string>("(s, c) => c.parts[c.parts.length - 1].id");
  await run(`actions.select(["${pid}"]);`);
  // Escape closed the properties: Q opens them on the selection again.
  if (!(await body().isVisible())) await page.keyboard.press("q");
  await body().locator("h3", { hasText: pk.devices.find((d) => d.id === id)!.label }).waitFor();
  return pid;
};
const removePart = (pid: string) => run(`actions.select(["${pid}"]); actions.deleteSelection();`);
if (notReady.length) {
  const d = notReady[0];
  const pid = await placeAndSelect(d.id);
  const note = body().locator('.signoff-note[data-signoff="not-ready"]');
  assert.equal(await note.innerText(), `Not sign-off ready. ${standing(d)!.signoffNote}`);
  await shot("d6c-props-not-ready");
  await removePart(pid);
}
// A ready device checked as the foundry's closed cell says so; its fixed sizes are read-only.
const boxed = pk.devices.find((d) => standing(d)?.signoff && (pk.layout?.lvsBlackBox?.fromPins ?? []).includes(standing(d)?.cell ?? ""));
if (boxed) {
  const pid = await placeAndSelect(boxed.id);
  assert.match(await body().locator('.signoff-note[data-signoff="ready"]').innerText(), /closed box/);
  for (const k of Object.keys(pk.layout!.cells![standing(boxed)!.cell!].params ?? {})) assert.equal(await body().locator(`[data-fixed-param="${k}"]`).getAttribute("readonly"), "", `${boxed.id}.${k} is fixed`);
  await shot("d6d-props-foundry-cell");
  await removePart(pid);
}
// A parameter with values the package withholds offers only the others.
const withheld = pk.devices.find((d) => Object.values(d.params).some((p) => p.withheld));
if (withheld) {
  const pid = await placeAndSelect(withheld.id);
  const [k, def] = Object.entries(withheld.params).find(([, p]) => p.withheld)!;
  await body().locator(`[data-param="${k}"] [role=combobox]`).click();
  const options = await page.locator(".select-menu [role=option]").allInnerTexts();
  await page.keyboard.press("Escape");
  assert.equal(options.length, def.choices!.length, `${withheld.id}.${k}: only the offered values`);
  for (const v of def.withheld!.values) assert.ok(!options.some((o) => o.startsWith(`${v} `)), `${v} is not offered`);
  await removePart(pid);
}
// A foundry cell a deck reads by its orientation says, before any turn, that it cannot be turned 90°, why, and what works instead.
const uprightOf = (d: Dev) => pk.layout?.cells?.[standing(d)?.cell ?? ""]?.upright;
const upright = pk.devices.find((d) => uprightOf(d));
const orientationOk = (text: string, d: Dev) =>
  assert.ok(text.includes("Cannot be turned 90° in the layout:") && text.includes(uprightOf(d)!) && text.includes("Mirror it, or turn it 180°, instead"), `${d.id}: ${text}`);
if (upright) {
  const pid = await placeAndSelect(upright.id);
  orientationOk(await body().locator(`[data-orientation-note="${upright.id}"]`).innerText(), upright);
  await shot("d6e-props-upright");
  await removePart(pid);
}
// Devices that turn freely say nothing about it.
if (withheld) {
  const pid = await placeAndSelect(withheld.id);
  assert.equal(await body().locator("[data-orientation-note]").count(), 0, `${withheld.id}: no orientation note`);
  await removePart(pid);
}
await page.keyboard.press("Escape");

// ---- Every symbol of this PDK, one per device, with the ideal parts and sources ----
await run(`
  const letter = { nmos: "M", pmos: "M", resistor: "R", capacitor: "C", diode: "D", npn: "Q", pnp: "Q" };
  actions.selectAll(); actions.deleteSelection();
  const order = ["nmos", "pmos", "npn", "pnp", "resistor", "capacitor", "diode"];
  let row = 0;
  for (const kind of order) {
    const list = pdk.devices.filter(d => d.kind === kind);
    list.forEach((d, i) => actions.place({ kind: "device", device: d.id, name: letter[kind] + "?", x: (i % 8) * 110, y: row * 100 + Math.floor(i / 8) * 100, rot: 0, flip: false }));
    row += Math.ceil(list.length / 8);
  }
  const ideal = [
    { kind: "res", value: 10e3 }, { kind: "cap", value: 2.2e-12 }, { kind: "ind", value: 4.7e-9 },
    { kind: "vsource", wave: { type: "dc", v: { supply: "default" } } },
    { kind: "vsource", wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 1e-10, fall: 1e-10, width: 5e-9, period: 1e-8 } },
    { kind: "vsource", wave: { type: "sine", offset: 0.9, amplitude: 0.5, freq: 1e6, delay: 0, damping: 0, phase: 0 } },
    { kind: "vsource", wave: { type: "pwl", points: [[0, 0], [1e-9, 1], [2e-9, 0]] } },
    { kind: "isource", wave: { type: "dc", v: 10e-6 } },
  ];
  ideal.forEach((p, i) => actions.place({ ...p, x: i * 110, y: row * 100, rot: 0, flip: false }));
  // The same symbols turned and mirrored.
  ["npn", "pnp", "diode", "resistor"].forEach((kind, i) => {
    const d = pdk.devices.find(x => x.kind === kind);
    actions.place({ kind: "device", device: d.id, name: letter[kind] + "?", x: i * 220, y: (row + 1) * 100, rot: 1, flip: false });
    actions.place({ kind: "device", device: d.id, name: letter[kind] + "?", x: i * 220 + 110, y: (row + 1) * 100, rot: 0, flip: true });
  });
  actions.select([], []);
  useApp.setState({ bottomOpen: false, browserOpen: false });
`);
await page.waitForTimeout(200);
await run("actions.zoomTo();");
await page.waitForTimeout(200);
await shot("d7-every-symbol");
// Close-ups, so the line work and the text beside each symbol can be judged.
const rows = await state<number>("(s, c) => Math.max(...c.parts.map(p => p.y))");
const fitZoom = ((await page.evaluate("window.latchworksView()")) as { zoom: number }).zoom;
await run(`actions.zoomBy(${2.4 / fitZoom});`);
for (const [i, y] of [140, rows - 160].entries()) {
  await run(`actions.zoomTo({ x: 250, y: ${y} });`);
  await page.waitForTimeout(200);
  await shot(`d7-close-${i + 1}`);
}
await run("actions.zoomTo();");
await page.waitForTimeout(200);
await run("actions.setTheme(s.theme === 'dark' ? 'light' : 'dark');");
await shot("d8-every-symbol-other-theme");
await run("actions.setTheme(s.theme === 'dark' ? 'light' : 'dark'); useApp.setState({ bottomOpen: true, browserOpen: true });");
await page.waitForTimeout(200);

// ---- A sine source into a resistor divider, drawn with the mouse, then simulated ----
await run("actions.selectAll(); actions.deleteSelection();");
// A zoom at which the whole divider is on the sheet above the results panel.
const zoomNow = ((await page.evaluate("window.latchworksView()")) as { zoom: number }).zoom;
await run(`actions.zoomBy(${1 / zoomNow});`);
await page.waitForTimeout(200);
await run("actions.zoomTo({ x: 0, y: 0 });");
await page.waitForTimeout(200);
// Kept between y = -100 and 70 so that every click lands on the sheet above the results panel.
await placeFromRibbon("sine", -100, -10);
await placeFromRibbon("res", 0, -60);
await placeFromRibbon("res", 0, 10);
await page.keyboard.press("g");
await click(-100, 50);
await page.keyboard.press("Escape");
await page.keyboard.press("g");
await click(0, 70);
await page.keyboard.press("Escape");
await wire([-100, -40], [-100, -100], [0, -100], [0, -90]);
await wire([0, -30], [0, -20]);
await wire([0, 40], [0, 70]);
await wire([-100, 20], [-100, 50]);
await page.keyboard.press("o");
await click(60, -20);
await page.keyboard.press("Escape");
await wire([0, -20], [60, -20]);
await page.keyboard.press("l");
await click(-60, -100);
await page.keyboard.press("Escape");
await run("useApp.setState({ bottomTab: 'checks', bottomOpen: true }); actions.zoomTo();");
await shot("d9-divider");
assert.deepEqual(await page.locator(".checks li").allInnerTexts(), [], "the divider has no design-check issues");
await page.getByRole("tab", { name: "Simulate" }).click();
await page.locator('[data-tut-id="rb-simulate"]').click();
await page.locator(".wave-canvas").waitFor({ timeout: 60_000 });
const sim = await state<{ lo: number; hi: number; inLo: number; inHi: number; out: string }>(`(s, c) => {
  const plot = s.sim.plots.find(p => p.vars[0].name === "time");
  const out = c.parts.find(p => p.kind === "pin").name;
  const col = n => plot.data[plot.vars.findIndex(v => v.name === "v(" + n + ")")];
  const src = c.parts.find(p => p.kind === "label").name;
  return { out, lo: Math.min(...col(out)), hi: Math.max(...col(out)), inLo: Math.min(...col(src)), inHi: Math.max(...col(src)) };
}`);
// Two equal resistors: the output swings half as far as the source (100 MHz, so several periods in 40 ns).
assert.ok(sim.inHi - sim.inLo > 0.1, `the source swings (${JSON.stringify(sim)})`);
assert.ok(Math.abs((sim.hi - sim.lo) / (sim.inHi - sim.inLo) - 0.5) < 0.02 && Math.abs(sim.hi / sim.inHi - 0.5) < 0.02, `the divider halves the sine (${JSON.stringify(sim)})`);
await shot("d10-divider-simulated");

// ---- In the layout: the selected upright foundry cell shows the same orientation note ----
if (upright) {
  await run(`actions.place({ kind: "device", device: "${upright.id}", name: "Q?", x: 200, y: -60, rot: 0, flip: false }); actions.select([], []);`);
  await page.locator(".workspace").click();
  await page.getByRole("menuitem", { name: /Layout/ }).click();
  await page.locator('[data-layout="generate"]').click();
  await page.locator('[data-layout="canvas"]').waitFor();
  const inst = await page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const cellId = window.latchworks.useApp.getState().cellId; const l = s.layouts[cellId]; const r = (l.refs ?? []).find((r) => l.library?.[r.cell]?.foundry?.upright); return r ? r.device : null; })()`) as string | null;
  assert.ok(inst, "the layout places the upright foundry cell");
  assert.equal(await page.locator('[data-layout="orientation-note"]').count(), 0, "nothing selected: no note");
  await page.evaluate(`window.latchworks.useLayout.setState({ selectedInstance: ${JSON.stringify(inst)} })`);
  const note = page.locator('[data-layout="orientation-note"]');
  await note.waitFor();
  orientationOk(await note.innerText(), upright);
  await shot("d11-layout-upright");
}

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`devices e2e passed on ${pdk}; screenshots in ${shots}`);
