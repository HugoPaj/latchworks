// Run history in headless Chromium: simulates an inverter, widens the NMOS, simulates again,
// opens Run history with its shortcut, overlays the first run on the waveforms (legend shows
// both), pins and renames a run, then runs the specs before and after the change and reads
// the comparison. Then reloads the page, opens the project again and checks that the runs
// came back from the project folder with their values.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/runs.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const runsState = <T>(fn: string): Promise<T> => page.evaluate(`(() => { const s = window.latchworksRuns.useRuns.getState(); return (${fn})(s); })()`) as Promise<T>;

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

const simulate = async () => {
  await page.locator('[data-tut-id="rb-simulate"]').click();
  await page.waitForFunction(`window.latchworks.useApp.getState().sim.status === "done"`);
};
await simulate();
await page.evaluate(`window.latchworks.useApp.setState({ traces: ["out"] })`);
// Widen the NMOS: the change the history should explain.
await page.evaluate(`(() => {
  const { useApp, actions } = window.latchworks;
  const s = useApp.getState();
  const nmos = s.pdks.find(p => p.pdk.id === s.project.pdk.id).pdk.defaultDevices.nmos;
  actions.edit((c) => ({ ...c, parts: c.parts.map((p) => p.device === nmos ? { ...p, params: { ...p.params, w: (p.params?.w ?? 1) * 4 } } : p) }));
})()`);
await page.waitForFunction(`window.latchworks.useApp.getState().sim.stale === true`);
await simulate();
assert.equal(await runsState<number>("(s) => s.waves.length"), 2, "both simulations are kept");

// ---- Ctrl+Shift+H opens Run history; the older run says what changed since ----
await page.locator("canvas.sheet").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Control+Shift+H");
const dialog = page.locator('[data-runs="dialog"]');
await dialog.waitFor();
const rows = dialog.locator('[data-runs="waves"] tbody tr');
assert.equal(await rows.count(), 2);
assert.match(await rows.nth(0).innerText(), /on screen/);
assert.match(await rows.nth(1).innerText(), /→/, "the earlier run lists the size change made since");
await shot("r1-history");

// ---- Pin and rename the earlier run, then overlay it ----
await rows.nth(1).locator('[data-runs="pin"]').click();
await rows.nth(1).locator('[data-runs="rename"]').click();
await rows.nth(1).locator("input").fill("narrow NMOS");
await rows.nth(1).locator("input").press("Enter");
assert.deepEqual(await runsState<[string, boolean][]>("(s) => s.waves.map((w) => [w.name, w.pinned])").then((x) => x[1]), ["narrow NMOS", true]);
await rows.nth(1).locator('[data-runs="overlay"]').click();
await page.keyboard.press("Escape");
await page.locator(".dialog .x").click().catch(() => {});
const legend = page.locator(".wave-legend, .trace-table").first();
await legend.waitFor();
await page.waitForFunction(`document.body.innerText.includes("narrow NMOS") && document.body.innerText.includes("Now")`);
assert.match(await page.locator('[data-runs="overlay-menu"]').innerText(), /vs narrow NMOS/);
await shot("r2-overlay");

// ---- Spec tables before and after a change, compared ----
await page.evaluate(`(async () => {
  const m = window.latchworks.specs;
  m.saveMeasurement({ id: "m_max_out", name: "Max OUT", analysis: "tran", kind: "max", signal: "out" });
  m.saveMeasurement({ id: "m_min_out", name: "Min OUT", analysis: "tran", kind: "min", signal: "out", max: 1 });
  const { useApp } = window.latchworks;
  const s = useApp.getState();
  const c = s.project.cells.find(c => c.id === s.cellId);
  m.setMatrix({ corners: [s.project.corner] });
})()`);
const runSpecs = async () => {
  await page.evaluate(`(async () => { const m = window.latchworks.specs; await m.runAll(); })()`);
};
await runSpecs();
await page.evaluate(`(() => {
  const { actions } = window.latchworks;
  actions.edit((c) => ({ ...c, sim: { ...c.sim, stop: c.sim.stop * 1.2 } }));
})()`);
await runSpecs();
assert.equal(await runsState<number>("(s) => s.specs.length"), 2, "both spec tables are kept");
await page.locator('[data-specs="tab"]').click();
await page.locator('[data-runs="spec-compare-menu"]').click();
await page.locator('.menu [role="menuitemradio"]').first().click();
const deltas = page.locator('[data-runs="spec-deltas"]');
await deltas.waitFor();
assert.equal(await deltas.locator("tbody tr").count(), 2);
assert.match(await deltas.innerText(), /Against Specs 1/);
await shot("r3-spec-compare");

// ---- The runs are kept in the project folder and come back after a restart ----
const projectDir = await page.evaluate(`window.latchworks.useApp.getState().dir`) as string;
const runsDir = join(projectDir, ".latchworks", "runs");
const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(ok(), what);
};
const indexed = () => {
  try {
    const index = JSON.parse(readFileSync(join(runsDir, "index.json"), "utf8"));
    return index.waves.length === 2 && index.specs.length === 2 && index.waves.every((w: { data: boolean }) => w.data);
  } catch {
    return false;
  }
};
await until("the index lists both runs and both spec tables", indexed);
assert.match(readFileSync(join(projectDir, ".latchworks", ".gitignore"), "utf8"), /^\*$/m, "the local data is kept out of git");
assert.equal(readdirSync(runsDir).filter((f) => f.endsWith(".bin")).length, 2, "both runs' values are on disk");
await page.reload();
await page.waitForFunction(`window.latchworks?.useApp.getState().pdks.length > 0`);
await page.evaluate((d) => (window as any).latchworks.actions.openProject(d), projectDir);
await page.locator("canvas.sheet").waitFor();
await page.waitForFunction(`window.latchworksRuns.useRuns.getState().waves.filter((w) => w.plots.length > 0).length === 2`);
assert.deepEqual(await runsState<[string, boolean][]>("(s) => s.waves.map((w) => [w.name, w.pinned])").then((x) => x[1]), ["narrow NMOS", true], "name and pin survive");
assert.equal(await runsState<number>("(s) => s.specs.length"), 2, "both spec tables survive");
await page.locator("canvas.sheet").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("Control+Shift+H");
await dialog.waitFor();
assert.equal(await rows.count(), 2);
assert.equal(await dialog.locator('[data-runs="overlay"]').count(), 2, "both restored runs can be overlaid");
await shot("r4-restored");
await page.keyboard.press("Escape");

assert.deepEqual(errors, [], "no errors in the console");
await browser.close();
console.log("run history e2e: ok");
