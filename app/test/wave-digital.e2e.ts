// Logic and bus lanes in the result viewer, in headless Chromium: a transient result with a
// 3-bit counter (D_2..D_0), a clock and an analog net is put in the viewer; the trace menu groups
// D[2:0] as a bus by name, the bus row reads the value at both cursors, the lane menu changes the
// radix and renames it, CLK is shown as logic, the overlay view keeps both digital lanes, and
// Ungroup brings the bits back. Screenshots in light and dark.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/wave-digital.e2e.ts [screenshot-dir]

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

try {
  const dir = tempDir("latchworks-e2e-");
  await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
  await page.getByText("Guided tour").click();
  await page.locator(".pdk-card", { hasText: process.env.PDK_CARD ?? "SKY130" }).first().click();
  await page.locator(".new-form .grow input").fill(dir);
  await page.getByRole("button", { name: "Start the tutorial" }).click();
  await page.locator("canvas.sheet").waitFor();

  // A transient result: 0..80 ns, a counter stepping every 10 ns, a 100 MHz clock, a sine, and the supply.
  await page.evaluate(`(() => {
    const { useApp } = window.latchworks;
    const n = 801;
    const t = new Float64Array(n), vdd = new Float64Array(n), clk = new Float64Array(n), out = new Float64Array(n);
    const d = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
    for (let i = 0; i < n; i++) {
      t[i] = i * 1e-10;
      vdd[i] = 1.8;
      const count = Math.min(7, Math.floor((i - 1) / 100));
      for (let b = 0; b < 3; b++) d[b][i] = i === 0 ? 0 : ((count >> b) & 1) * 1.8;
      clk[i] = Math.floor(i / 50) % 2 ? 1.8 : 0;
      out[i] = 0.9 + 0.6 * Math.sin(2 * Math.PI * t[i] / 40e-9);
    }
    const vars = ["time", "v(vdd)", "v(d_0)", "v(d_1)", "v(d_2)", "v(clk)", "v(out)"].map((name, k) => ({ name, type: k ? "voltage" : "time" }));
    const plot = { name: "Transient Analysis", vars, points: n, data: [t, vdd, d[0], d[1], d[2], clk, out] };
    const s = useApp.getState();
    useApp.setState({
      tutorial: false,
      traces: ["out", "d_0", "d_1", "d_2", "clk"],
      bottomTab: "waves",
      bottomOpen: true,
      sim: { status: "done", cellId: s.cellId, plots: [plot], error: null, netlist: "", log: "", seconds: 0, stale: false },
    });
  })()`);
  const table = page.locator(".wave-side .trace-table").first();
  await table.waitFor();
  const row = (name: string) => table.locator("tbody tr", { hasText: new RegExp(`^\\s*${name}(?![A-Za-z_])`) }).first();
  await row("D_0").waitFor();

  // ---- Group D[2:0] as a bus from one bit's menu: the other bits are found by name ----
  await row("D_0").click({ button: "right" });
  const group = page.locator('[data-wave="trace-menu"] [data-menu-id="group-bus"]');
  assert.match(await group.innerText(), /Group D\[2:0\] as bus/);
  await group.click();
  const bus = table.locator('tr[data-wave-digital="bus"]');
  await bus.waitFor();
  assert.match(await bus.innerText(), /D\[2:0\]/);
  assert.equal(await table.locator("tbody tr", { hasText: /^\s*D_1\b/ }).count(), 0, "the bits leave the analog rows");

  // ---- The value at both cursors ----
  await page.evaluate(`(async () => {
    const { useApp } = window.latchworks;
    const m = await import("/src/model/wave-view-store.ts");
    const s = useApp.getState();
    m.setWaveViewField(m.waveViewKey(s.project.cells.find((c) => c.id === s.cellId)), "cursors", { a: 25e-9, b: 65e-9 });
  })()`);
  await page.waitForFunction(`document.querySelector('tr[data-wave-digital="bus"]').innerText.includes("0x6")`);
  const cells = async () => (await bus.locator("td").allInnerTexts()).map((x) => x.trim());
  assert.deepEqual((await cells()).slice(1, 4), ["0x2", "0x6", "+4"]);
  await shot("d1-bus-light");

  // ---- Lane menu on the plot: radix, rename ----
  const canvas = page.locator("canvas.wave-canvas");
  const box = (await canvas.boundingBox())!;
  // Find the bus lane by right-clicking down the plot until its menu opens.
  let opened = false;
  for (let y = 30; y < box.height - 30 && !opened; y += 6) {
    await canvas.click({ button: "right", position: { x: box.width / 2, y } });
    const menu = page.locator('[data-wave="digital-menu"]');
    if (await menu.count()) {
      opened = true;
      break;
    }
    await page.keyboard.press("Escape");
  }
  assert.ok(opened, "right-clicking the bus lane opens its menu");
  await page.locator('[data-wave="digital-menu"] [data-menu-id="radix"]').click();
  await page.locator('[data-menu-id="radix-signed"]').click();
  await page.waitForFunction(`document.querySelector('tr[data-wave-digital="bus"]').innerText.includes("-2")`);
  assert.deepEqual((await cells()).slice(1, 4), ["2", "-2", "-4"]);
  await bus.click({ button: "right" });
  await page.locator('[data-wave="digital-menu"] [data-menu-id="rename"]').click();
  await page.locator('[data-prompt="name"]').fill("code");
  await page.locator('[data-prompt="ok"]').click();
  await page.waitForFunction(`document.querySelector('tr[data-wave-digital="bus"]').innerText.includes("code")`);

  // ---- CLK as logic, with its threshold dialog ----
  await row("CLK").click({ button: "right" });
  await page.locator('[data-wave="trace-menu"] [data-menu-id="show-logic"]').click();
  const logic = table.locator('tr[data-wave-digital="logic"]');
  await logic.waitFor();
  assert.deepEqual((await logic.locator("td").allInnerTexts()).map((x) => x.trim()).slice(1, 3), ["1", "1"]);
  await logic.click({ button: "right" });
  await page.locator('[data-wave="digital-menu"] [data-menu-id="threshold"]').click();
  const settings = page.locator('[data-wave="digital-settings"]');
  await settings.waitFor();
  assert.match(await settings.locator("input").first().inputValue(), /900 mV/, "the supply's midpoint");
  await shot("d2-logic-settings");
  await page.locator(".dg-dialog .x, .dialog .x").first().click();

  // ---- Ctrl+click two rows and group them ----
  await row("OUT").click({ modifiers: ["Control"] });
  await logic.click({ modifiers: ["Control"] });
  assert.equal(await table.locator("tr.sel").count(), 2);
  await row("OUT").click({ button: "right" });
  assert.match(await page.locator('[data-wave="trace-menu"] [data-menu-id="group-bus"]').innerText(), /Group 2 signals as bus/);
  await page.keyboard.press("Escape");

  // ---- Overlay keeps the digital lanes; dark theme ----
  await page.getByRole("button", { name: "Overlay" }).click();
  await page.evaluate(`window.latchworks.actions.setTheme("dark")`);
  await page.waitForTimeout(200);
  await shot("d3-overlay-dark");
  assert.equal(await table.locator("tr[data-wave-digital]").count(), 2);

  // ---- Ungroup brings the bits back ----
  await bus.locator("button.x").click();
  await row("D_2").waitFor();
  assert.equal(await table.locator('tr[data-wave-digital="bus"]').count(), 0);
  assert.deepEqual(errors, []);
  await page.evaluate(`window.latchworks.actions.setTheme("light")`);
  console.log(`wave-digital e2e passed${process.argv[2] ? `; screenshots in ${shots}` : ""}`);
} catch (e) {
  await shot("failed").catch(() => {});
  if (errors.length) console.error(errors.join("\n"));
  throw e;
} finally {
  await browser.close();
}
