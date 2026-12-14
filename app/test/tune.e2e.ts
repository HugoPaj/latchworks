// Interactive tuning in headless Chromium: simulates an inverter, opens Simulate → Tune with the
// NMOS selected (its W and L), drags W with the keyboard and checks that one debounced run
// simulates the new width while the drawing keeps its own, that the previous run is ghosted in
// the viewer, that a newer value cancels a tuning run in flight, then Revert (the design's run
// again), Apply (one undo step) and Ctrl+Z. Needs `npm run dev` and `npm run backend`.
//
//   node test/tune.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const app = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); return (${fn})(s); })()`) as Promise<T>;
const tune = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworksTune.useTuning.getState(); return (${fn})(s); })()`) as Promise<T>;
const nmosW = () => app<number>(`(s) => { const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk; const nmos = pdk.defaultDevices.nmos; const part = s.project.cells.find(c => c.id === s.cellId).parts.find(p => p.device === nmos); return part.params?.w ?? pdk.devices.find(d => d.id === (pdk.defaultDevices[nmos] ?? nmos)).params.w.default; }`);
const idle = () => page.waitForFunction(`window.latchworksTune.useTuning.getState().phase === "idle" && window.latchworks.useApp.getState().sim.status === "done"`, null, { timeout: 60_000 });

try {
  const dir = tempDir("latchworks-e2e-");
  const pdk = process.env.PDK_CARD ?? "SKY130";
  await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
  await page.getByText("Guided tour").click();
  await page.locator(".pdk-card", { hasText: pdk }).first().click();
  await page.locator(".new-form .grow input").fill(dir);
  await page.getByRole("button", { name: "Start the tutorial" }).click();
  await page.locator("canvas.sheet").waitFor();
  await page.evaluate(`(async () => {
    const { useApp, actions } = window.latchworks;
    const { inverterCell } = await import("/src/model/examples.ts");
    const s = useApp.getState();
    const pdk = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk;
    useApp.setState({ tutorial: false, ribbonTab: "simulate" });
    actions.edit((c) => inverterCell(pdk, c));
  })()`);
  await page.locator('[data-tut-id="rb-simulate"]').click();
  await page.waitForFunction(`window.latchworks.useApp.getState().sim.status === "done"`, null, { timeout: 60_000 });
  await page.evaluate(`window.latchworks.useApp.setState({ traces: ["out"] })`);
  const w0 = await nmosW();
  const netlist0 = await app<string>("(s) => s.sim.netlist");

  // ---- Simulate → Tune with the NMOS selected: its W and L ----
  await page.evaluate(`(() => {
    const { useApp, actions } = window.latchworks;
    const s = useApp.getState();
    const nmos = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.defaultDevices.nmos;
    actions.select([s.project.cells.find(c => c.id === s.cellId).parts.find(p => p.device === nmos).id]);
  })()`);
  await page.locator('[data-tut-id="rb-sim-tune"]').click();
  const panel = page.locator('[data-panel="tune"]');
  await panel.waitFor();
  const ids = await tune<string[]>("(s) => s.items.map((t) => t.id)");
  assert.equal(ids.length, 2, `the NMOS's W and L: ${ids}`);
  const wId = ids.find((id) => id.endsWith(".w"))!;
  const row = panel.locator(`[data-tune="${wId}"]`);
  await row.waitFor();

  // ---- Dragging W: one run after the moves settle, the drawing unchanged ----
  const slider = row.locator('input[type="range"]');
  await slider.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await page.waitForFunction(`window.latchworksTune.useTuning.getState().phase !== "idle"`);
  await idle();
  const w1 = await tune<number>(`(s) => s.values["${wId}"]`);
  assert.ok(w1 > w0, `W moved up: ${w0} -> ${w1}`);
  assert.equal(await nmosW(), w0, "the drawing keeps its own width while tuning");
  assert.equal(await app<boolean>("(s) => s.sim.stale"), false);
  const netlist1 = await app<string>("(s) => s.sim.netlist");
  assert.notEqual(netlist1, netlist0, "the run simulated the tuned width");
  assert.ok(await tune<boolean>("(s) => s.shown !== null"));
  assert.match(await panel.locator(".tune-status").innerText(), /1 changed/);
  assert.equal(await panel.locator(".tune-foot .primary").isEnabled(), true);

  // ---- A second move: the previous run is ghosted under the new one ----
  await slider.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
  await page.waitForFunction(`window.latchworksTune.useTuning.getState().phase !== "idle"`);
  await idle();
  const ghost = await tune<{ runId: string } | null>("(s) => s.ghost");
  assert.ok(ghost, "the previous tuning run is ghosted");
  await page.waitForFunction(`document.querySelector(".trace-table") && document.querySelector(".trace-table").innerText.includes("Now")`);
  // The row's range settings open in place.
  await row.locator(".tune-disc").click();
  await row.locator(".tune-more").waitFor();
  await shot("t1-ghost");

  // ---- Latest wins: a move while a tuning run is in flight cancels it ----
  await page.evaluate(`window.latchworksTune.tuneActions.setValue("${wId}", ${w1 * 2})`);
  await page.waitForFunction(`window.latchworksTune.useTuning.getState().phase === "running"`);
  await page.evaluate(`window.latchworksTune.tuneActions.setValue("${wId}", ${w1 * 3})`);
  await idle();
  const last = await tune<number>(`(s) => s.values["${wId}"]`);
  const shown = await tune<string | null>("(s) => s.shown");
  assert.ok(shown && shown.includes(String(last)), `the results on screen are the latest value's (${last}): ${shown}`);

  // ---- Revert: values back to the design's, which runs again ----
  await panel.getByRole("button", { name: "Revert" }).click();
  await page.waitForFunction(`window.latchworksTune.useTuning.getState().phase !== "idle"`);
  await idle();
  assert.equal(await tune<number>(`(s) => s.values["${wId}"]`), w0);
  assert.equal(await tune<string | null>("(s) => s.shown"), null, "the results are the design's again");
  assert.equal(await app<string>("(s) => s.sim.netlist"), netlist0);
  assert.equal(await panel.locator(".tune-foot .primary").isEnabled(), false, "nothing to apply");

  // ---- Apply writes the tuned value, one undo step ----
  const valueField = row.locator(".tune-value input");
  await valueField.fill(String(w0 * 2));
  await valueField.press("Enter");
  await page.waitForFunction(`window.latchworksTune.useTuning.getState().phase !== "idle"`);
  await idle();
  const pastBefore = await app<number>("(s) => s.past.length");
  await panel.getByRole("button", { name: "Apply" }).click();
  assert.equal(await nmosW(), w0 * 2, "Apply writes the value into the design");
  assert.equal(await app<number>("(s) => s.past.length"), pastBefore + 1, "one undo step");
  assert.equal(await app<boolean>("(s) => s.sim.stale"), false, "the results on screen were these values");
  assert.equal(await tune<number>(`(s) => s.items.find((t) => t.id === "${wId}").base`), w0 * 2);
  await shot("t2-applied");
  await page.locator("canvas.sheet").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  await page.waitForFunction(`(() => { const s = window.latchworks.useApp.getState(); return s.past.length === ${pastBefore}; })()`);
  assert.equal(await nmosW(), w0, "Ctrl+Z takes the applied value back");

  // ---- Close hides the panel ----
  await page.locator('[data-tune="close"]').click();
  assert.equal(await tune<boolean>("(s) => s.open"), false);
  assert.equal(await panel.count(), 0);
  assert.deepEqual(errors, [], "no errors in the page");
  console.log("tune.e2e: ok");
} finally {
  await browser.close();
}
