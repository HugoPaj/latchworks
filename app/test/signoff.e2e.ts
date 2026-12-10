// Drives the real UI in headless Chromium: draws an inverter, generates its layout, and runs
// the PDK's own sign-off decks from the Verify ribbon. With Magic, KLayout and Netgen on PATH
// (and the decks installed by `npm run setup`) every check must come back clean; without
// them each check must say what to install. Needs `npm run dev` and `npm run backend`.
//
//   node test/signoff.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });

async function at(page: Page, x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
async function click(x: number, y: number) {
  const p = await at(page, x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
}
async function place(key: string, x: number, y: number) {
  await page.keyboard.press(key);
  await click(x, y);
  await page.keyboard.press("Escape");
}
async function wire(...pts: [number, number][]) {
  for (const [x, y] of pts) await click(x, y);
  // Still drawing: Enter keeps what was placed (Esc would throw it away); else Esc leaves the tool.
  await page.keyboard.press((await page.evaluate("window.latchworksWiring?.()")) ? "Enter" : "Escape");
}

const dir = tempDir("latchworks-e2e-");
const pdk = process.env.PDK_CARD ?? "SKY130";

await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();

// the tutorial inverter
await place("n", 0, 40);
await place("p", 0, -40);
await place("d", 0, -90);
await place("g", 0, 90);
await wire([0, -70], [0, -90]);
await wire([20, -40], [20, -80], [0, -80]);
await wire([0, 70], [0, 90]);
await wire([20, 40], [20, 80], [0, 80]);
await wire([-30, -40], [-30, 40]);
await wire([0, -10], [0, 10]);
await place("i", -50, 0);
await page.keyboard.press("w");
await wire([-50, 0], [-30, 0]);
await place("o", 40, 0);
await page.keyboard.press("w");
await wire([0, 0], [40, 0]);
await place("u", -90, 40);
await place("g", -90, 90);
await wire([-90, 10], [-90, 0], [-50, 0]);
await wire([-90, 70], [-90, 90]);
assert.equal(await page.locator(".checks li").count(), 0, "no design-check issues on the inverter");

// layout
await page.evaluate(`window.latchworks.actions.setWorkspace("layout")`);
await page.evaluate(`window.latchworks.layoutActions.generateFromSchematic()`);
await page.locator('[data-layout="drc"]').waitFor();
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
const built = (await page.evaluate(`(() => { const s = window.latchworks.useLayout.getState(); const l = Object.values(s.layouts)[0]; return { drc: s.drc.length, source: l.rules.source, devices: l.devices.length }; })()`)) as { drc: number; source: string; devices: number };
assert.equal(built.devices, 2);
assert.equal(built.source, "pdk", "rules come from the PDK package");
assert.equal(built.drc, 0, "built-in DRC is clean");

// the Verify tab has the sign-off group; run everything from it
await clickRibbon(page, "Verify", "lay-signoff");
await page.waitForFunction(`(() => { const s = window.latchworks.useLayout.getState(); return s.signoffBusy.length === 0 && Object.keys(s.signoff).length > 0; })()`, undefined, { timeout: 600_000 });
type Rep = { check: string; status: string; clean: boolean; findings: number; summary: string; fix?: string };
const reports = (await page.evaluate(`Object.values(window.latchworks.useLayout.getState().signoff).map((r) => ({ check: r.report.check, status: r.report.status, clean: r.report.clean, findings: r.report.findings.length, summary: r.report.summary, fix: r.report.fix }))`)) as Rep[];
assert.ok(reports.length >= 1, "the PDK package declares sign-off checks");
for (const r of reports) {
  console.log(`  ${r.summary}`);
  if (r.status === "missing") assert.match(r.fix ?? "", /Install|npm run setup/, `${r.check}: says what to install`);
  else assert.ok(r.status === "ran" && r.clean, `${r.check}: ${r.summary} ${r.fix ?? ""}`);
}
if (process.env.SIGNOFF_REQUIRED) assert.ok(reports.every((r) => r.status === "ran"), "every sign-off tool ran");

// Verify lists every check; there is one row per DRC deck
await page.evaluate(`window.latchworks.layoutActions.openDrawer("drc")`);
const rows = page.locator('[data-layout="verify"] .si-signoff-row[data-check^="drc-"]');
assert.equal(await rows.count(), reports.filter((r) => r.check.startsWith("drc-")).length);
assert.ok(!reports.some((r) => r.check.startsWith("density-")), "density is the whole chip's: Sign-off leaves it to the Density row");
await shot("signoff-drc");

// a real violation made by hand shows up in the same list, from the built-in check and from the decks
if (reports.some((r) => r.check.startsWith("drc-") && r.status === "ran")) {
  await page.evaluate(`(() => {
    const L = window.latchworks.useLayout; const s = L.getState(); const id = Object.keys(s.layouts)[0]; const l = s.layouts[id];
    const lam = l.lambda, y = l.bbox.y2 + 20 * lam;
    const extra = [
      { id: "e2e_a", layer: "MET1", x1: 0, y1: y, x2: 40 * lam, y2: y + 4 * lam, net: "ea" },
      { id: "e2e_b", layer: "MET1", x1: 0, y1: y + 4 * lam + 20, x2: 40 * lam, y2: y + 8 * lam + 20, net: "eb" },
    ];
    L.setState({ layouts: { ...s.layouts, [id]: { ...l, shapes: [...l.shapes, ...extra], bbox: { ...l.bbox, y2: y + 9 * lam } } } });
    window.latchworks.layoutActions.runDrcNow();
  })()`);
  await page.locator(".si-signoff-row", { hasText: "Out of date" }).first().waitFor();
  for (const run of await page.locator('[data-layout="verify"] [data-run-check^="drc-"]').all()) await run.click();
  await page.waitForFunction(`(() => { const s = window.latchworks.useLayout.getState(); const l = Object.values(s.layouts)[0]; return s.signoffBusy.length === 0 && Object.values(s.signoff).some((r) => r.layout === l && r.report.check.startsWith("drc-") && r.report.findings.length > 0); })()`, undefined, { timeout: 600_000 });
  const heads = await page.locator('[data-layout="verify"] .si-group-head').allTextContents();
  console.log(`  groups: ${heads.join(" | ")}`);
  assert.ok(heads.some((h) => /built-in/.test(h)), "built-in violation listed");
  assert.ok(heads.some((h) => /Magic|KLayout/.test(h)), "foundry-deck violation listed in the same panel");
  await shot("signoff-violations");
}

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${pdk}: sign-off from the Verify ribbon OK`);
