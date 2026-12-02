// Drives every analysis once through the real UI in headless Chromium: the settings dialog
// of each (filled in with mouse and keyboard), the run, and the result view, in both themes.
// Also a simulation stopped half-way, and a result large enough to arrive in parts.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/analyses.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator } from "playwright-core";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
// The document model lives in core/model/, outside the Vite root; the dev server serves it under /@fs/.
const coreEdit = fileURLToPath(new URL("../../core/model/edit.ts", import.meta.url)).replaceAll("\\", "/").replace(/^\//, "");
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const api = `http://127.0.0.1:${process.env.LATCHWORKS_API_PORT ?? 5174}/api`;
const backend = (method: string, args: unknown) => fetch(`${api}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });

const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;
const run = (code: string) => page.evaluate(`(async () => { const { useApp, actions } = window.latchworks; const s = useApp.getState(); const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; ${code} })()`);
/** A picture in the dark theme and one in the light theme. */
async function shot(name: string) {
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(shots, `${name}.png`) });
  await page.evaluate(`window.latchworks.actions.setTheme("light")`);
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(shots, `${name}-light.png`) });
  await page.evaluate(`window.latchworks.actions.setTheme("dark")`);
}

// ---- the settings dialog, used the way a person does ----
const dialog = page.locator(".dialog");
// The dialog is one page of sections; helpers act on the section last opened or ticked.
let current = "tran";
const sec = () => dialog.locator(`.sim-sec[data-sec="${current}"]`);
const field = (label: string, nth = 0) => sec().locator("label.field", { has: page.locator(`.field-label:text-is("${label}")`) }).nth(nth);
async function type(label: string, text: string, nth = 0) {
  const input = field(label, nth).locator("input");
  await input.fill(text);
  await input.press("Enter");
}
const choose = async (label: string, value: string, nth = 0) => {
  await field(label, nth).locator(".select").click();
  await page.locator(`.select-menu [data-value=${JSON.stringify(value)}]`).click();
};
/** A field's value once it has had up to 3 s to become `want`: choices apply a render later. */
const settledValue = async (input: Locator, want: string) => {
  await input.evaluate((el, want) => new Promise<void>((done) => {
    const t0 = Date.now();
    const tick = () => ((el as HTMLInputElement).value === want || Date.now() - t0 > 3000 ? done() : setTimeout(tick, 50));
    tick();
  }), want);
  return input.inputValue();
};
/** Opens a drop-down, reads its choices and closes it again. */
const choices = async (label: string, nth = 0) => {
  await field(label, nth).locator(".select").click();
  const all = await page.locator(".select-menu [role=option]").evaluateAll((os) => os.map((o) => ({ value: o.getAttribute("data-value") ?? "", label: (o.textContent ?? "").replace(/^✓/, "") })));
  await page.keyboard.press("Escape");
  return all;
};
const options = async (label: string, nth = 0) => (await choices(label, nth)).map((c) => c.label);
/** Opens the dialog on one tab from the ribbon and switches that analysis on or off. */
async function open(ribbon: string, on?: boolean) {
  await page.getByRole("tab", { name: "Simulate" }).click();
  // Individual analyses and options sit in the ribbon's Analyses menu.
  if (ribbon !== "sim-setup" && ribbon !== "sim-vars") await page.locator('[data-tut-id="rb-more-analyses"]').click();
  await page.locator(`[data-tut-id="rb-${ribbon}"]`).click();
  await dialog.waitFor();
  current = ({ "sim-setup": "tran", "sim-options": "options" } as Record<string, string>)[ribbon] ?? ribbon.replace("sim-", "");
  if (on !== undefined) await sec().locator(".sim-check").setChecked(on);
}
/** Switches an analysis on or off from inside the open dialog. */
async function tab(name: string, on?: boolean) {
  const s = dialog.locator(".sim-sec", { has: page.locator(`.sim-name:text-is("${name}")`) });
  current = (await s.getAttribute("data-sec"))!;
  if (on !== undefined) await s.locator(".sim-check").setChecked(on);
}
let runs = 0;
/** Presses Simulate in the dialog and waits for the run to finish. */
async function simulate() {
  assert.equal(await dialog.locator(".sim-problems li").count(), 0, `no problems listed: ${(await dialog.locator(".sim-problems").allTextContents()).join(" ")}`);
  // A finished run replaces the list of plots, so wait for a new list (two runs can take
  // exactly the same time, so the elapsed time is not a safe signal).
  await page.evaluate("window.__plotsBefore = window.latchworks.useApp.getState().sim.plots");
  await dialog.locator(".dialog-foot .primary").click();
  await page.waitForFunction(`(() => { const s = window.latchworks.useApp.getState().sim; return s.status !== "running" && (s.status === "error" || s.plots !== window.__plotsBefore); })()`, null, { timeout: 180_000 });
  runs++;
  const sim = await state<{ status: string; error: string | null }>("(s) => ({ status: s.sim.status, error: s.sim.error && s.sim.error.title + ' ' + s.sim.error.log })");
  assert.equal(sim.status, "done", `the run finished: ${sim.error}`);
}
/** Shows one result view, with every measurement it offers, and returns the text of its side panel. */
async function view(name: string): Promise<string> {
  const tabs = page.locator(".wave-views button", { hasText: new RegExp(`^${name}$`) });
  if (await tabs.count()) await tabs.click();
  await page.locator(".wave-canvas").waitFor();
  const more = page.locator(".add-meas");
  if (await more.count()) {
    await more.click();
    const all = page.locator(".wave-side .menu button", { hasText: "All measurements" });
    if (await all.count()) await all.click();
    else await more.click();
  }
  return (await page.locator(".wave-side").innerText()).replace(/\s+/g, " ");
}
/** Values of one variable of the first plot with that name (run index optional). */
const column = (plot: string, variable: string, index = 0) =>
  state<number[]>(`(s) => { const p = s.sim.plots.filter(p => p.name === ${JSON.stringify(plot)})[${index}]; const i = p ? p.vars.findIndex(v => v.name === ${JSON.stringify(variable)}) : -1; return i < 0 ? [] : Array.from(p.data[i]); }`);
const plotNames = () => state<string[]>("(s) => s.sim.plots.map(p => p.name)");
const noWrap = async (what: string) => {
  // Every header of the signal table stays on one line.
  const heights = await page.locator(".trace-table").first().locator("th").evaluateAll((ths) => ths.map((th) => th.getBoundingClientRect().height));
  assert.ok(Math.max(...heights) < 34, `${what}: table headers are one line high (${heights.join(", ")})`);
  // Nothing in the signal table is cut off: it fits its panel without scrolling sideways.
  const overflow = await page.locator(".trace-scroll").first().evaluate((el) => el.scrollWidth - el.clientWidth);
  assert.ok(overflow <= 0, `${what}: the signal table fits the side panel (${overflow} px over)`);
};

const dir = tempDir("latchworks-e2e-");
const pdk = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
// The example inverter (source V1, nets in and out), with a current source I1 on the output.
await run(`
  useApp.setState({ tutorial: false });
  const { inverterCell } = await import("/src/model/examples.ts");
  const { addPart, addWires } = await import("/@fs/${coreEdit}");
  actions.edit((c) => {
    let cell = inverterCell(pdk, c);
    cell = addPart(cell, { kind: "isource", rot: 0, flip: false, x: 360, y: 180, wave: { type: "dc", v: 0 } }).cell;
    cell = addPart(cell, { kind: "gnd", rot: 0, flip: false, x: 360, y: 210 }).cell;
    return addWires(cell, [{ x1: 300, y1: 150, x2: 360, y2: 150 }]);
  }, "e2e");
  actions.zoomTo();
`);
const vdd = await state<number>("(s) => { const p = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; return p.supplies[p.defaultSupply].nominal; }");
const temp = await state<{ min: number; max: number; default: number }>("(s) => s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.simulator.ngspice.temperature");
const canMc = await state<boolean>("(s) => !!s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.simulator.ngspice.monteCarlo");
assert.deepEqual(await state<string[]>("(s, c) => c.parts.filter(p => p.kind === 'vsource' || p.kind === 'isource').map(p => p.name)"), ["V1", "I1"]);
assert.equal(await page.locator(".checks li").count(), 0, "no design-check issues");
const halfSupply = Number((vdd / 2).toFixed(3));
const bias = (v: number) => run(`actions.edit(c => ({ ...c, parts: c.parts.map(p => p.name === "V1" ? { ...p, wave: { type: "dc", v: ${v} } } : p) }), "e2e");`);

// ---- 1. Transient: the inverter inverts ----
{
  await open("sim-setup");
  await tab("Transient");
  await type("Simulate for", "20n");
  await simulate();
  const text = await view("Transient");
  const t = await column("Transient Analysis", "time");
  const out = await column("Transient Analysis", "v(out)");
  const at = (when: number) => out[t.findIndex((x) => x >= when)];
  assert.ok(at(2.5e-9) < 0.1 * vdd && at(7.5e-9) > 0.9 * vdd, `the output is the inverse of the input: ${at(2.5e-9)}, ${at(7.5e-9)}`);
  assert.ok(Math.abs(t[t.length - 1] - 20e-9) < 1e-15, "the run covers the 20 ns asked for");
  assert.match(text, /Rise/);
  await noWrap("transient");
  await shot("a1-transient");
}

// ---- 2. DC sweep of the input: the transfer curve ----
await bias(halfSupply);
{
  await open("sim-dc", true);
  await tab("Transient", false);
  await tab("DC sweep");
  assert.deepEqual(await options("Sweep"), ["V1", "I1 (current)", `${await state<string>("(s) => { const p = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; return p.supplies[p.defaultSupply].label ?? p.defaultSupply; }")} supply`, "Temperature"], "voltage sources, current sources, supplies and the temperature can be swept");
  await choose("Sweep", "V1");
  await type("From", "0");
  await type("To", String(vdd));
  await type("Step", String(Number((vdd / 60).toPrecision(2))));
  await page.screenshot({ path: join(shots, "a2-dc-setup.png") });
  await simulate();
  const text = await view("DC sweep");
  assert.deepEqual(await plotNames(), ["DC transfer characteristic"]);
  const x = await column("DC transfer characteristic", "v(v-sweep)");
  const out = await column("DC transfer characteristic", "v(out)");
  assert.ok(x.length >= 60 && x[0] === 0 && Math.abs(x[x.length - 1] - vdd) < vdd / 50, `the sweep runs from 0 V to the supply (${x.length} points, to ${x[x.length - 1]})`);
  assert.ok(out[0] > 0.95 * vdd && out[out.length - 1] < 0.05 * vdd, "the output falls from the supply to ground");
  assert.match(text, /Steepest slope/);
  assert.match(text, /against V1/, "the sweep is named after the swept source");
  await noWrap("DC sweep");
  await shot("a2-dc");
}

// ---- 3. DC sweep with a second variable: one curve per temperature ----
{
  await open("sim-dc");
  await dialog.locator("label.switch-row", { hasText: "Repeat for a second variable" }).locator("input").check();
  assert.equal(await field("Second variable").locator(".select").getAttribute("data-value"), "temp");
  await type("From", String(temp.min), 1);
  await type("To", String(temp.max), 1);
  await type("Step", String((temp.max - temp.min) / 2), 1);
  await page.screenshot({ path: join(shots, "a3-dc2-setup.png") });
  await simulate();
  const text = await view("DC sweep");
  for (const t of [temp.min, (temp.min + temp.max) / 2, temp.max]) assert.ok(text.includes(`${t} °C`), `a curve for ${t} °C is in the legend: ${text}`);
  const x = await column("DC transfer characteristic", "v(v-sweep)");
  assert.equal(x.filter((v) => v === 0).length, 3, "the sweep was run three times");
  await noWrap("DC sweep, two variables");
  await shot("a3-dc2");
  await open("sim-dc");
  await dialog.locator("label.switch-row", { hasText: "Repeat for a second variable" }).locator("input").uncheck();
  await dialog.locator(".dialog-head .x").click();
}

// ---- 4. DC sweep of a current source: the axis is in amperes ----
{
  await open("sim-dc");
  await choose("Sweep", "I1");
  // Choosing a current source resets the range to currents.
  assert.equal(await settledValue(field("To").locator("input"), "100 µA"), "100 µA");
  await type("From", "-20u");
  await type("To", "20u");
  await type("Step", "1u");
  await page.screenshot({ path: join(shots, "a4-dc-current-setup.png") });
  await simulate();
  const text = await view("DC sweep");
  const x = await column("DC transfer characteristic", "i(i-sweep)");
  assert.ok(x.length === 41 && Math.abs(x[0] + 20e-6) < 1e-12 && Math.abs(x[40] - 20e-6) < 1e-12, `the current is swept from -20 µA to 20 µA: ${x[0]} .. ${x[40]}`);
  const out = await column("DC transfer characteristic", "v(out)");
  assert.ok(out[0] > out[40], "pulling more current out of the output lowers it");
  assert.match(text, /V\/A/, "slopes are per ampere");
  assert.doesNotMatch(text, /µV at|mV at/);
  await shot("a4-dc-current");
  await open("sim-dc");
  await choose("Sweep", "V1");
  assert.equal(await settledValue(field("To").locator("input"), String(vdd)), String(vdd), "back to a voltage range");
  await sec().locator(".sim-check").uncheck();
  await dialog.locator(".dialog-head .x").click();
}

// ---- 5. AC: gain and phase, from the voltage source and from the current source ----
{
  await open("sim-ac", true);
  assert.deepEqual((await options("Input source")).slice(0, 2), ["V1", "I1 (current)"]);
  await choose("Input source", "V1");
  await page.screenshot({ path: join(shots, "a5-ac-setup.png") });
  await simulate();
  const text = await view("AC");
  assert.match(text, /Low-freq gain -?[\d.]+ dB/);
  assert.match(text, /−3 dB bandwidth [\d.]+ [kMG]?Hz/);
  const f = await column("AC Analysis", "frequency");
  assert.ok(f[0] === 1 && Math.abs(f[f.length - 1] / 10e9 - 1) < 1e-9);
  const complex = await state<boolean>("(s) => !!s.sim.plots[0].imag && s.sim.plots[0].imag[1].length === s.sim.plots[0].points");
  assert.ok(complex, "AC results carry imaginary parts");
  const box = (await page.locator(".wave-canvas").boundingBox())!;
  await page.locator(".wave-canvas").click({ position: { x: box.width * 0.35, y: 80 } });
  await page.locator(".wave-canvas").click({ position: { x: box.width * 0.7, y: 80 }, modifiers: ["Shift"] });
  await noWrap("AC");
  await shot("a5-ac");
  const gainV = Number(/Low-freq gain (-?[\d.]+) dB/.exec(text)![1]);

  await open("sim-ac");
  await choose("Input source", "I1");
  await simulate();
  const textI = await view("AC");
  const gainI = Number(/Low-freq gain (-?[\d.]+) dB/.exec(textI)![1]);
  // From the current source the reading is the output resistance in dB-ohms: far above the voltage gain.
  assert.ok(gainI > gainV + 20, `transimpedance from the current source (${gainI} dB) differs from the voltage gain (${gainV} dB)`);
  await shot("a5-ac-current");
  await open("sim-ac");
  await choose("Input source", "V1");
  await dialog.locator(".dialog-head .x").click();
}

// ---- 6. Noise, together with AC ----
{
  await open("sim-noise", true);
  await choose("Output net", "out");
  await choose("Input source", "V1");
  await page.screenshot({ path: join(shots, "a6-noise-setup.png") });
  await simulate();
  const text = await view("Noise");
  assert.match(text, /RMS, whole run [\d.]+ [µmn]?V/);
  const names = await plotNames();
  assert.ok(names.includes("Noise Spectral Density Curves") && names.includes("Integrated Noise") && names.includes("AC Analysis"), names.join(", "));
  const density = await column("Noise Spectral Density Curves", "onoise_spectrum");
  assert.ok(density.length > 50 && density.every((v) => v > 0), "the output noise density is positive everywhere");
  await noWrap("noise");
  await shot("a6-noise");
  await open("sim-noise", false);
  await tab("AC", false);
  await dialog.locator(".dialog-head .x").click();
}

// ---- 7. Parameter sweep of the temperature over a transient run and an operating point ----
await run(`actions.edit(c => ({ ...c, parts: c.parts.map(p => p.name === "V1" ? { ...p, wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } } : p) }), "e2e");`);
{
  await open("sim-sweep", true);
  await choose("Step this", "temp");
  await type("From", String(temp.min));
  await type("To", String(temp.max));
  await type("Number of values", "5");
  await tab("Transient", true);
  await tab("Operating point", true);
  await tab("Parameter sweep");
  await page.screenshot({ path: join(shots, "a7-sweep-setup.png") });
  await simulate();
  const text = await view("Transient");
  assert.equal((await plotNames()).filter((n) => n === "Transient Analysis").length, 5, "five transient runs");
  assert.ok(text.includes(`${temp.min} °C`) && text.includes(`${temp.max} °C`), `the legend names the temperatures: ${text}`);
  await noWrap("temperature sweep, transient");
  await shot("a7-sweep-temperature");
  const op = await view("Operating point");
  assert.match(op, /against temperature/);
  const first = await column("Operating Point", "v(out)", 0);
  assert.equal(first.length, 1);
  await noWrap("temperature sweep, operating points");
  await shot("a7-sweep-op");
}

// ---- 8. Parameter sweep of a transistor width over a DC sweep ----
await bias(halfSupply);
{
  await open("sim-sweep");
  const steps = await choices("Step this");
  assert.ok(steps.some((c) => c.value === "I1" && /current/.test(c.label)), "a current source can be stepped");
  const width = steps.find((c) => /^M\d+\.w$/.test(c.value));
  assert.ok(width, `a transistor width can be stepped: ${steps.map((c) => c.value).join(", ")}`);
  await choose("Step this", width.value);
  await type("Number of values", "4");
  await tab("Transient", false);
  await tab("Operating point", false);
  await tab("DC sweep", true);
  await tab("Parameter sweep");
  await page.screenshot({ path: join(shots, "a8-sweep-width-setup.png") });
  await simulate();
  const text = await view("DC sweep");
  assert.equal((await plotNames()).length, 4, "four DC sweeps");
  assert.match(text, /µm/, "the legend gives the widths in microns");
  // A different width moves the switching point: the curves differ.
  const a = await column("DC transfer characteristic", "v(out)", 0);
  const b = await column("DC transfer characteristic", "v(out)", 3);
  assert.ok(a.some((v, i) => Math.abs(v - b[i]) > 0.02 * vdd), "the transfer curve moves with the width");
  await noWrap("width sweep");
  await shot("a8-sweep-width");
  await open("sim-sweep", false);
  await dialog.locator(".dialog-head .x").click();
}

// ---- 9. Monte Carlo ----
{
  await open("sim-mc");
  if (canMc) {
    await sec().locator(".sim-check").check();
    await type("Runs", "8");
    await type("Seed", "3");
    await tab("Operating point", true);
    await tab("Monte Carlo");
    await page.screenshot({ path: join(shots, "a9-mc-setup.png") });
    await simulate();
    const text = await view("DC sweep");
    assert.equal((await plotNames()).filter((n) => n === "DC transfer characteristic").length, 8, "eight runs");
    const a = await column("DC transfer characteristic", "v(out)", 0);
    const b = await column("DC transfer characteristic", "v(out)", 5);
    assert.ok(a.some((v, i) => v !== b[i]), "runs differ from each other");
    assert.match(text, /Monte Carlo run|8 curves|run 1/);
    await noWrap("Monte Carlo");
    await shot("a9-mc");
    const op = await view("Operating point");
    assert.match(op, /Std dev/);
    await shot("a9-mc-op");
    // The same seed gives the same runs.
    await open("sim-mc");
    await simulate();
    assert.deepEqual(await column("DC transfer characteristic", "v(out)", 5), b, "the same seed reproduces the runs");
    await open("sim-mc", false);
    await tab("Operating point", false);
    await dialog.locator(".dialog-head .x").click();
  } else {
    assert.ok(await sec().locator(".sim-check").isDisabled(), "Monte Carlo cannot be switched on without variation models");
    assert.match(await dialog.innerText(), /do not describe manufacturing variation/);
    await page.screenshot({ path: join(shots, "a9-mc-unavailable.png") });
    await dialog.locator(".dialog-head .x").click();
  }
}

// ---- 10. Simulator options: temperature and tolerances reach the netlist and change the answer ----
{
  const cold = await column("DC transfer characteristic", "v(out)", 0);
  await open("sim-options");
  await type("Temperature", String(temp.max));
  await type("reltol", "1e-4");
  await type("vntol", "100n");
  await choose("Method", "gear");
  await page.screenshot({ path: join(shots, "a10-options-setup.png") });
  await simulate();
  const netlist = await state<string>("(s) => s.sim.netlist");
  assert.match(netlist, /\.options[^\n]*reltol=0?\.0001|\.options[^\n]*reltol=1e-0?4/i, "reltol is in the netlist");
  assert.match(netlist, /method=gear/i);
  assert.match(netlist, new RegExp(`\\.(temp|options[^\\n]*temp=) ?${temp.max}`, "i"), `the temperature is in the netlist:\n${netlist.split("\n").filter((l) => /temp|option/i.test(l)).join("\n")}`);
  const hot = await column("DC transfer characteristic", "v(out)", 0);
  assert.ok(hot.length === cold.length && hot.some((v, i) => Math.abs(v - cold[i]) > 1e-4), "the temperature changes the transfer curve");
  await view("DC sweep");
  await shot("a10-options");
  await open("sim-options");
  await type("Temperature", "");
  await type("reltol", "");
  await type("vntol", "");
  await choose("Method", "");
  assert.equal(await state<boolean>("(s, c) => c.sim.options === undefined && c.sim.temperature === undefined"), true, "emptied fields remove the options");
  await tab("DC sweep", false);
  await tab("Transient", true);
  await dialog.locator(".dialog-head .x").click();
}

// ---- 11. Stop a long transient: progress while it runs, partial results afterwards ----
await run(`actions.edit(c => ({ ...c, parts: c.parts.map(p => p.name === "V1" ? { ...p, wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: 5e-9, period: 10e-9 } } : p) }), "e2e");`);
{
  await open("sim-setup");
  await tab("Transient");
  await type("Simulate for", "2m");
  await type("Time step", "10p");
  await dialog.locator(".dialog-foot .primary").click();
  const stop = page.locator(".tb-run.stop");
  await stop.waitFor();
  assert.equal(await page.locator('[data-tut-id="rb-simulate"]').innerText(), "Stop", "the ribbon button stops the run too");
  // Progress: simulated time against the 2 ms asked for.
  await page.waitForFunction(`(() => { const l = window.latchworks.useApp.getState().sim.live; return l && l.value > 0 && l.seconds > 0.5; })()`, null, { timeout: 60_000 });
  const reading = await page.locator(".run-status").innerText();
  assert.match(reading, /Simulating… [\d.]+ [pnµm]?s of 2 ms \([\d.]+ %\) · [\d.]+ s/, `progress is shown: ${reading}`);
  await page.screenshot({ path: join(shots, "a11-running.png") });
  await page.evaluate(`window.latchworks.actions.setTheme("light")`);
  await page.screenshot({ path: join(shots, "a11-running-light.png") });
  await page.evaluate(`window.latchworks.actions.setTheme("dark")`);
  // Esc with the focus in the results panel stops it.
  await page.locator(".waves, .wave-empty").first().click({ position: { x: 20, y: 5 } });
  await page.keyboard.press("Escape");
  await page.waitForFunction(`window.latchworks.useApp.getState().sim.status !== "running"`, null, { timeout: 30_000 });
  const sim = await state<{ status: string; partial: boolean; points: number; last: number; error: string | null }>("(s) => { const p = s.sim.plots[0]; return { status: s.sim.status, partial: !!s.sim.partial, points: p ? p.points : 0, last: p ? p.data[0][p.points - 1] : 0, error: s.sim.error && s.sim.error.title }; }");
  assert.equal(sim.status, "done", `stopping leaves results, not an error: ${sim.error}`);
  assert.ok(sim.partial && sim.points > 100 && sim.last > 0 && sim.last < 2e-3, `partial results up to where it was stopped: ${JSON.stringify(sim)}`);
  assert.match(await view("Transient"), /Stopped early/);
  assert.equal(await page.locator(".tb-run").innerText(), "Simulate", "the Simulate button is back");
  const out = await column("Transient Analysis", "v(out)");
  assert.equal(out.length, sim.points);
  assert.ok(Math.max(...out.slice(0, 5000)) > 0.9 * vdd, "the partial waveform is real data");
  await shot("a11-stopped");

  // Stopping from the title bar before anything was written leaves the previous results in place.
  await page.locator(".tb-run").click();
  await page.locator(".tb-run.stop").click();
  await page.waitForFunction(`window.latchworks.useApp.getState().sim.status !== "running"`, null, { timeout: 30_000 });
  // Either the previous results are still there, or (on a fast computer) the new run had already
  // written its first points and those are shown as a partial result. Never an error, never empty.
  const after = await state<{ status: string; points: number; partial: boolean; error: string | null }>("(s) => ({ status: s.sim.status, points: s.sim.plots[0] ? s.sim.plots[0].points : 0, partial: !!s.sim.partial, error: s.sim.error && s.sim.error.title })");
  assert.equal(after.status, "done", `stopping at once is not an error: ${after.error}`);
  assert.ok(after.points > 100 || (after.partial && after.points > 0), `results are still shown: ${JSON.stringify(after)}`);
}

// ---- 11b. Stop a sweep: every run in flight is stopped at once ----
{
  const before = await state<{ points: number; seconds: number }>("(s) => ({ points: s.sim.plots[0].points, seconds: s.sim.seconds })");
  await open("sim-sweep", true);
  await choose("Step this", "temp");
  await type("Number of values", "6");
  await dialog.locator(".dialog-foot .primary").click();
  await page.locator(".tb-run.stop").waitFor();
  await page.waitForFunction(`(() => { const s = window.latchworks.useApp.getState().sim; return s.progress && s.progress.total === 6 && s.live && s.live.seconds > 1; })()`, null, { timeout: 30_000 });
  assert.match(await page.locator(".run-status").innerText(), /0 of 6 runs · [\d.]+ s/);
  const started = Date.now();
  await page.locator(".run-status .run-stop").click();
  await page.waitForFunction(`window.latchworks.useApp.getState().sim.status !== "running"`, null, { timeout: 30_000 });
  assert.ok(Date.now() - started < 10_000, "the runs stop promptly");
  // No run had finished, so the earlier results stay on screen.
  assert.deepEqual(await state<{ points: number; seconds: number }>("(s) => ({ points: s.sim.plots[0].points, seconds: s.sim.seconds })"), before);
  assert.equal(await state<string>("(s) => s.sim.status"), "done");
  await open("sim-sweep", false);
  await dialog.locator(".dialog-head .x").click();
}

// ---- 12. A result large enough to arrive in parts: signals are fetched when plotted ----
{
  await backend("setEagerBytes", { bytes: 20_000 });
  try {
    await open("sim-setup");
    await tab("Transient");
    await type("Simulate for", "40n");
    await type("Time step", "10p");
    const before = await state<number>("(s) => s.sim.seconds");
    await dialog.locator(".dialog-foot .primary").click();
    await page.waitForFunction(`(() => { const s = window.latchworks.useApp.getState().sim; return s.status === "done" && s.seconds !== ${before} && !s.partial; })()`, null, { timeout: 60_000 });
    await page.locator(".wave-canvas").waitFor();
    // The signals on the plot have been fetched; the others have not.
    await page.waitForFunction(`(() => { const p = window.latchworks.useApp.getState().sim.plots[0]; const i = p.vars.findIndex(v => v.name === "v(out)"); return p.data[i].length === p.points; })()`, null, { timeout: 30_000 });
    const got = await state<{ traces: string[]; pending: string[]; fetched: string[]; points: number }>("(s) => { const p = s.sim.plots[0]; const missing = p.pending ? p.pending.missing : []; return { traces: s.traces, points: p.points, pending: missing.map(i => p.vars[i].name), fetched: p.vars.filter((v, i) => !missing.includes(i)).map(v => v.name) }; }");
    assert.ok(got.fetched.includes("time") && got.fetched.includes("v(out)"), `time and the plotted signal are here: ${JSON.stringify(got)}`);
    assert.ok(got.pending.length > 0 && !got.pending.includes("v(out)"), `signals that are not plotted stay with the backend: ${JSON.stringify(got)}`);
    const text = await view("Transient");
    assert.match(text, /Max [\d.]+ m?V/, "measurements work on fetched signals");
    // Adding a signal fetches it.
    const other = got.pending.find((n) => /^v\(/.test(n))!;
    await page.locator(".add-signal").click();
    await page.locator(".wave-side .menu button").first().click();
    await page.waitForFunction(`(() => { const p = window.latchworks.useApp.getState().sim.plots[0]; return ${JSON.stringify(got.pending)}.some(n => p.data[p.vars.findIndex(v => v.name === n)].length === p.points); })()`, null, { timeout: 30_000 });
    assert.ok(other);
    await shot("a12-large-result");
    // A new run keeps the earlier result for the run history (overlay); removing those runs
    // releases it: asking for its columns again then fails.
    const id = await state<number | null>("(s) => s.sim.plots[0].pending ? s.sim.plots[0].pending.result : null");
    await backend("setEagerBytes", { bytes: null });
    await page.locator(".tb-run").click();
    await page.waitForFunction(`(() => { const s = window.latchworks.useApp.getState().sim; return s.status === "done" && !s.plots[0].pending; })()`, null, { timeout: 60_000 });
    if (id !== null) {
      await page.waitForTimeout(300);
      const kept = await backend("columns", { result: id, plot: 0, vars: [1] });
      assert.equal(kept.ok, true, "the run history still holds the superseded result");
      await page.evaluate(`(() => { const r = window.latchworksRuns; for (const w of r.useRuns.getState().waves) r.remove("waves", w.id); })()`);
      await page.waitForTimeout(300);
      const res = await backend("columns", { result: id, plot: 0, vars: [1] });
      assert.equal(res.ok, false, "the superseded result has been released");
    }
  } finally {
    await backend("setEagerBytes", { bytes: null });
  }
}

// Zoomed all the way out, a click on a transistor selects it; it does not start a wire from one of its pins.
{
  await page.getByRole("tab", { name: "Draw" }).click();
  await page.keyboard.press("Escape");
  await run(`actions.zoomBy(0.01);`);
  await page.waitForTimeout(250);
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  assert.ok(v.zoom < 0.31, `zoomed out as far as it goes (${v.zoom})`);
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const on = (x: number, y: number) => ({ x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom });
  const wires = await state<number>("(s, c) => c.wires.length");
  for (const name of ["M1", "M2", "V1"]) {
    const part = await state<{ id: string; x: number; y: number }>(`(s, c) => { const p = c.parts.find(p => p.name === "${name}"); return { id: p.id, x: p.x, y: p.y }; }`);
    const at = on(part.x, part.y);
    await page.mouse.move(at.x, at.y);
    await page.mouse.click(at.x, at.y);
    assert.deepEqual(await state<string[]>("(s) => s.selection.parts"), [part.id], `a click on ${name} selects it`);
    // Had a wire been started, this second click would draw it.
    const away = on(part.x + 300, part.y - 200);
    await page.mouse.move(away.x, away.y);
    await page.mouse.click(away.x, away.y);
    await page.keyboard.press("Escape");
    assert.equal(await state<number>("(s, c) => c.wires.length"), wires, `no wire was drawn from ${name}`);
  }
  await run(`actions.zoomTo();`);
}

// The ribbon stays on one row at a 1280 px wide window.
await page.setViewportSize({ width: 1280, height: 800 });
await page.getByRole("tab", { name: "Simulate" }).click();
const ribbon = (await page.locator(".ribbon").boundingBox())!;
assert.ok(ribbon.height < 130, `the ribbon is one row high at 1280 px (${ribbon.height} px)`);
await page.screenshot({ path: join(shots, "a13-1280.png") });

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`analyses e2e passed on ${pdk}; screenshots in ${shots}`);
