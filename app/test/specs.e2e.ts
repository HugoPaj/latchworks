// Drives the Specs tab in headless Chromium: saves a measurement from the waveform panel
// in one click, adds a second one with a limit through the form, runs every corner at
// three temperatures, reads the verdict line and the table, opens a run in the viewer,
// reopens the project to find the saved table, and takes pictures in both themes.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/specs.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";

const shots = process.argv[2] ?? join(tmpdir(), "latchworks-shots");
mkdirSync(shots, { recursive: true });
const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const state = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell); })()`) as Promise<T>;
const specs = <T>(fn: string): Promise<T> => page.evaluate(`(async () => { const m = await import("/src/specs-run.ts"); return (${fn})(m.useSpecs.getState(), m); })()`) as Promise<T>;
const sel = (name: string) => page.locator(`[data-specs="${name}"]`);
/** Chooses from one of the form's drop-downs. */
const pick = async (name: string, value: string) => {
  await sel(name).click();
  await page.locator(`.select-menu [data-value=${JSON.stringify(value)}]`).click();
};

const dir = mkdtempSync(join(tmpdir(), "latchworks-e2e-"));
const pdk = process.env.PDK_CARD ?? "SKY130";
const url = `http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`;

await page.goto(url);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
// The example inverter, drawn by the same code the tutorial's finished example uses.
await page.evaluate(`(async () => {
  const { useApp, actions } = window.latchworks;
  const { inverterCell } = await import("/src/model/examples.ts");
  const s = useApp.getState();
  const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk;
  useApp.setState({ tutorial: false, ribbonTab: "simulate" });
  actions.edit((c) => inverterCell(pdk, c));
  actions.zoomTo();
})()`);

// ---- The ribbon keeps to one row at 1280 px with the Specs group in it ----
await page.setViewportSize({ width: 1280, height: 800 });
// The ribbon re-measures after a resize; give it a moment to settle on a density.
// Wait for the settled state itself: mid-compaction the buttons can wrap to two rows without overflowing.
await page
  .waitForFunction(
    () => {
      const e = document.querySelector(".rb-groups");
      if (!e || e.scrollWidth > e.clientWidth + 1) return false;
      const tops = [...e.querySelectorAll(".rb-btn")].filter((b) => b.getClientRects().length > 0 && !b.closest(".rb-off")).map((b) => b.getBoundingClientRect().top);
      return tops.length > 0 && Math.max(...tops) - Math.min(...tops) < 8;
    },
    null,
    { timeout: 5000 },
  )
  .catch(() => {});
// One row: every button's top within a few pixels of the first (the Run button has a 1 px margin).
// Only visible buttons: a group's collapsed stand-in stays in the DOM, hidden, while the group fits.
const tops = await page.locator(".rb-groups .rb-btn").evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0 && !e.closest(".rb-off")).map((e) => e.getBoundingClientRect().top));
assert.ok(Math.max(...tops) - Math.min(...tops) < 8, `every ribbon button is on one row at 1280 px (tops ${Math.min(...tops)} to ${Math.max(...tops)})`);
const overflow = await page.locator(".rb-groups").evaluate((e) => e.scrollWidth - e.clientWidth);
assert.ok(overflow <= 1, `the Simulate tab fits at 1280 px (overflows by ${overflow} px)`);
await page.locator('[data-tut-id="rb-specs-run"]').waitFor();
await shot("s0-ribbon-1280");
await page.setViewportSize({ width: 1440, height: 900 });

// ---- Empty state, then one click on a figure in the waveform panel saves a measurement ----
await page.locator('[data-tut-id="rb-specs"]').click();
await page.locator(".wave-empty").getByText("No measurements yet", { exact: true }).waitFor();
assert.equal(await sel("verdict").count(), 0, "no verdict line until there is a measurement");
await shot("s1-empty");

await page.locator('[data-tut-id="rb-simulate"]').click();
await page.waitForFunction(`window.latchworks.useApp.getState().sim.status === "done"`);
await page.evaluate(`window.latchworks.useApp.setState({ traces: ["in", "out"] })`);
const delayCell = page.locator(".trace-table.meas tr", { hasText: /^Delay IN↑ → OUT↓/ }).locator("td.savable");
await delayCell.first().waitFor();
const shown = await delayCell.first().innerText();
await delayCell.first().click();
let saved = await state<{ name: string; kind: string; reference: string; signal: string; refEdge: string; edge: string }[]>("(s, c) => c.specs.measurements");
assert.equal(saved.length, 1, "one click saved one measurement");
assert.deepEqual([saved[0].kind, saved[0].reference, saved[0].refEdge, saved[0].signal, saved[0].edge], ["delay", "in", "rise", "out", "fall"]);
assert.equal(saved[0].name, "Delay IN↑→OUT↓");
await page.locator(".toast", { hasText: "as a measurement" }).waitFor();

// ---- Its limit, through the form: one that the slow, hot corner cannot meet is found below ----
await sel("tab").click();
await sel("summary").waitFor();
await sel(`edit-${saved[0].name}`).click();
await page.getByRole("dialog", { name: "Measurement" }).waitFor();
await page.getByText("In the simulation on screen:").waitFor();
const preview = await page.locator(".specs-form .sim-summary b").innerText();
assert.ok(Math.abs(parseFloat(preview) / parseFloat(shown) - 1) < 0.01 && preview.slice(-2) === shown.slice(-2), `the form shows the same figure as the waveform panel (${preview} against ${shown})`);
await sel("max").fill("5n");
await sel("max").blur();
await shot("s2-form");
await sel("save").click();

// ---- A second measurement from scratch: average power from the supply, with a limit ----
await sel("add").click();
await pick("kind", "power");
await page.getByText("Power a source delivers").waitFor();
assert.match(await sel("signal").innerText(), / supply$/);
await sel("max").fill("1m");
await sel("max").blur();
await sel("name").fill("Power");
await sel("save").click();
saved = await state("(s, c) => c.specs.measurements");
assert.deepEqual(saved.map((m) => m.name), ["Delay IN↑→OUT↓", "Power"]);

// ---- Conditions: every corner by default; add the coldest and hottest temperatures ----
await sel("conditions").click();
await page.getByRole("dialog", { name: "Conditions" }).waitFor();
const corners = await state<string[]>("(s) => Object.keys(s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.simulator.ngspice.corners)");
assert.equal(await page.locator('[data-specs^="cond-corner-"][aria-pressed="true"]').count(), corners.length, "every corner of the PDK is chosen by default");
assert.equal(await sel("cond-size").innerText(), `${corners.length} runs`);
await sel("cond-temp-all").click();
assert.equal(await sel("cond-size").innerText(), `${corners.length * 3} runs`);
await shot("s3-conditions");
await sel("cond-done").click();

// ---- Run all: progress, then the verdict line and the table ----
await sel("run").click();
await page.waitForFunction(`document.querySelector('[data-specs="note"]') !== null`, undefined, { timeout: 180_000 });
const runs = await specs<{ label: string; status: string; nominal: boolean; values: Record<string, number | null>; message?: string }[]>("(s) => s.runs");
assert.equal(runs.length, corners.length * 3);
assert.deepEqual(runs.filter((r) => r.status !== "ok").map((r) => `${r.label}: ${r.message}`), [], "every run simulated");
assert.equal(runs.filter((r) => r.nominal).length, 1);
const verdict = await sel("verdict").innerText();
assert.equal(verdict, `All 2 specs pass across ${runs.length} runs`);
assert.equal(await sel("tab").locator(".count.ok").count(), 1, "the tab shows a pass");
assert.equal(await sel("summary").locator("tbody tr").count(), 2);
assert.equal(await sel("summary").locator("tbody tr.pass").count(), 2);
await shot("s4-summary-pass");

// ---- Tighten the delay limit between the fastest and the slowest run: no simulation needed ----
const id = (await state<{ id: string }[]>("(s, c) => c.specs.measurements"))[0].id;
const delays = runs.map((r) => r.values[id] as number).sort((a, b) => a - b);
const slowest = runs.find((r) => r.values[id] === delays[delays.length - 1])!;
const limit = (delays[delays.length - 2] + delays[delays.length - 1]) / 2;
await page.evaluate(`(async () => { const m = await import("/src/specs-run.ts"); const { useApp } = window.latchworks; const s = useApp.getState(); const c = s.project.cells.find(c => c.id === s.cellId); m.saveMeasurement({ ...c.specs.measurements[0], max: ${limit} }); })()`);
await page.waitForFunction(`document.querySelector('[data-specs="verdict"]').innerText.includes("fails")`);
assert.equal(await sel("verdict").innerText(), `1 of 2 specs pass; Delay IN↑→OUT↓ fails at ${slowest.label}`);
assert.equal(await page.locator('[data-specs="note"].stale').count(), 0, "changing a limit does not make the results stale");
assert.equal(await sel("tab").locator(".count.error").innerText(), "1");
assert.match(await sel("summary").locator("tbody tr.fail").innerText(), new RegExp(`at ${slowest.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
await shot("s5-summary-light");
await sel("view-runs").click();
await sel("runs").waitFor();
assert.equal(await sel("runs").locator("tbody tr").count(), runs.length);
assert.equal(await sel("runs").locator("td.fail").count(), 1, "exactly the slowest run is red");
await shot("s6-runs-light");
await sel("view-spread").click();
await sel("spread").waitFor();
await shot("s7-spread-light");

await page.evaluate(`window.latchworks.actions.setTheme("dark")`);
await shot("s7-spread-dark");
await sel("view-runs").click();
await shot("s6-runs-dark");
await sel("view-summary").click();
await shot("s5-summary-dark");

// ---- Click the failing cell: that run's waveforms, with the cursors on the measured edges ----
await sel("view-runs").click();
await sel("runs").locator("td.fail").click();
await page.locator(".trace-table.meas").first().waitFor();
assert.equal(await state<string>("(s) => s.bottomTab"), "waves");
const span = await page.locator(".meas-head span").first().innerText();
assert.equal(span, "between cursors", "both cursors are placed on the measured points");
const between = await page.locator(".cursor-read", { hasText: /B.*A|Δ/ }).first().innerText().catch(() => "");
await shot("s8-run-opened-dark");
await page.evaluate(`window.latchworks.actions.setTheme("light")`);
await shot("s8-run-opened-light");
void between;

// ---- A new measurement after the run needs no simulation: the raw results are still in memory ----
await sel("tab").click();
await sel("add").click();
await pick("kind", "max");
await pick("signal", "out");
await sel("save").click();
await page.waitForFunction(`(() => { const s = window.latchworksSpecs.useSpecs.getState(); return s.status === "idle" && s.runs.length > 0 && s.runs.every(r => Object.keys(r.values).length === 3); })()`, undefined, { timeout: 30_000 });
assert.equal(await page.locator('[data-specs="note"].stale').count(), 0);

// ---- An edit that changes the circuit marks the table stale ----
await page.evaluate(`(() => { const { actions } = window.latchworks; actions.edit((c) => ({ ...c, sim: { ...c.sim, stop: c.sim.stop * 1.5 } })); })()`);
await page.locator('[data-specs="note"].stale').waitFor();
await shot("s9-stale");
await page.evaluate(`window.latchworks.actions.undo()`);
await page.waitForFunction(`document.querySelector('[data-specs="note"].stale') === null`);

// ---- Saved with the project: the file is there, and reopening shows the table with its date ----
await page.waitForTimeout(1500);
const projectDir = await state<string>("(s) => s.dir");
const files = readdirSync(join(projectDir, "results"));
assert.deepEqual(files, ["inverter.specs.json"]);
const onDisk = JSON.parse(readFileSync(join(projectDir, "results", files[0]), "utf8"));
assert.equal(onDisk.runs.length, runs.length);
await page.reload();
await page.evaluate(`window.latchworks.actions.openProject(${JSON.stringify(projectDir)})`);
await page.locator("canvas.sheet").waitFor();
await page.evaluate(`window.latchworks.useApp.setState({ tutorial: false, bottomTab: "specs", bottomOpen: true })`);
await sel("note").waitFor();
assert.match(await sel("verdict").innerText(), /^1 of 2 specs pass; Delay IN↑→OUT↓ fails at /);
assert.match(await sel("note").innerText(), /^Run .* · \d+ runs/);
assert.equal(await page.locator('[data-specs="note"].stale').count(), 0, "nothing changed since the saved run");
await shot("s10-reopened");

// ---- Live: an edit that changes the circuit re-runs the table by itself ----
const before = await page.evaluate(`window.latchworksSpecs.useSpecs.getState().print`);
await page.evaluate(`(() => { const { useApp, actions } = window.latchworks; useApp.setState({ autoRun: true }); actions.edit((c) => ({ ...c, sim: { ...c.sim, stop: c.sim.stop * 1.2 } })); })()`);
await page.waitForFunction(`(() => { const s = window.latchworksSpecs.useSpecs.getState(); return s.status === "idle" && s.print !== ${JSON.stringify(before)} && s.runs.length > 0 && s.runs.every(r => r.status === "ok"); })()`, undefined, { timeout: 180_000 });
await page.evaluate(`window.latchworks.useApp.setState({ autoRun: false, bottomTab: "specs", bottomOpen: true })`);
await sel("note").waitFor();
assert.equal(await page.locator('[data-specs="note"].stale').count(), 0, "Live brought the table up to date");

// ---- Stop: no further runs are launched, the ones that finished are kept ----
const stopped = await page.evaluate(`(async () => {
  const m = window.latchworksSpecs;
  m.setMatrix({ temperatures: [-40, -20, 0, 27, 50, 75, 100, 125] });
  const going = m.runAll();
  m.stop();
  await going;
  return m.useSpecs.getState().runs.map(r => r.status);
})()`) as string[];
assert.equal(stopped.length, corners.length * 8);
assert.ok(stopped.includes("stopped") && stopped.includes("ok"), `some runs finished and the rest were not launched (${[...new Set(stopped)].join(", ")})`);
assert.ok(!stopped.includes("pending") && !stopped.includes("running"));
assert.match(await sel("note").innerText(), /stopped early: \d+ not run/);
await sel("view-runs").click();
await page.getByText("Stopped before it ran").first().waitFor();
await shot("s11-stopped");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`specs e2e passed on ${pdk}: ${verdict}; ${runs.length} runs; screenshots in ${shots}`);
