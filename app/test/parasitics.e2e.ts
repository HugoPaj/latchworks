// Layout parasitics back in the schematic, through the real UI in headless Chromium: the
// starter inverter with a delay spec is laid out; "Run specs with parasitics" measures it on
// the schematic and with the extracted layout in place of its transistors (the delay grows);
// (each net an RC network by default); "Rank nets" lists the nets by how much their parasitics
// alone move the spec; with the drawer's Lumped mode, Extract and the run take one R and C per net; the output
// wire's properties show its R, C and coupling; the analog lint shows the supply nets'
// static IR drop; and the layout exports as OASIS with the same cells as the GDSII.
// Needs `npm run dev` and `npm run backend`.
//
//   PDK_CARD="GF180MCU" node test/parasitics.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clickRibbon, launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { readOasis } from "../../core/oasis.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { inverterCell } from "../src/model/examples.ts";
import type { Cell } from "../../core/model/types.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, acceptDownloads: true });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `parasitics-${name}.png`) });
const L = <T>(fn: string): Promise<T> => page.evaluate(`(${fn})(window.latchworks.useLayout.getState())`) as Promise<T>;
const ribbon = (tab: string, id: string) => clickRibbon(page, tab, id);

const card = process.env.PDK_CARD ?? "SKY130";
const pdkId = ({ SKY130: "sky130", GF180MCU: "gf180mcu", "IHP SG13G2": "ihp-sg13g2" } as Record<string, string>)[card] ?? card.toLowerCase();
const pdk = loadPdk(pdkId);
const base = inverterCell(pdk);
const cell: Cell = {
  ...base,
  sim: { ...base.sim, tran: true, stop: 4e-9, step: 2e-12, op: true },
  specs: { measurements: [{ id: "m1", name: "tpd", analysis: "tran", kind: "delay", signal: "out", reference: "in", edge: "fall", refEdge: "rise" }], matrix: {} },
};
const dir = tempDir("latchworks-e2e-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.waitForFunction("!!window.latchworks && window.latchworks.useApp.getState().pdks.length > 0");
await page.evaluate(`window.latchworks.actions.createProject("rc", ${JSON.stringify(dir)}, ${JSON.stringify(pdkId)})`);
await page.evaluate(`(() => { const a = window.latchworks.actions; a.editProject((p) => ({ ...p, cells: [...p.cells, ${JSON.stringify(cell)}] })); a.openCell(${JSON.stringify(cell.id)}); window.latchworks.useApp.setState({ tutorial: false }); })()`);
await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();

// ---------- the specs with the parasitics ----------

await ribbon("Verify", "lay-post-specs");
await page.waitForFunction("!!window.latchworks.useLayout.getState().prePost && !window.latchworks.useLayout.getState().postLayoutBusy", undefined, { timeout: 120_000 });
const pp = await L<{ pre: Record<string, number>; post: Record<string, number> }>("(s) => ({ pre: s.preMetrics, post: s.postMetrics })");
assert.ok(pp.pre.tpd > 0, JSON.stringify(pp));
assert.ok(pp.post.tpd > pp.pre.tpd, `the delay grows with the parasitics: ${pp.pre.tpd} -> ${pp.post.tpd}`);
assert.equal(await L<string>("(s) => s.pex.mode"), "distributed", "each net is an RC network by default");
await page.locator('[data-layout="pex"]').waitFor();

// ---------- which nets matter ----------

await page.locator('[data-layout="rank-nets"]').click();
await page.waitForFunction("(() => { const r = window.latchworks.useLayout.getState().pexRank; return r && !r.running && r.rows.length > 0; })()", undefined, { timeout: 180_000 });
const rank = await L<{ rows: { net: string; worstPct: number; worstSpec: string | null }[] }>("(s) => s.pexRank");
assert.ok(rank.rows.some((r) => r.net === "out" && r.worstPct > 0 && r.worstSpec === "tpd"), JSON.stringify(rank.rows));
await page.locator('[data-net-impact="out"]').waitFor();
await shot("1-ranked");

// ---------- one R and C per net ----------

await page.locator('[data-pex-tab="extract"]').click();
await page.locator('[data-layout="pex-mode"]').click();
await page.locator(".select-menu [role=option]", { hasText: "Lumped per net" }).click();
await page.evaluate("window.latchworks.useLayout.setState({ pex: null })");
await page.locator('[data-layout="extract"]').click();
await page.waitForFunction("window.latchworks.useLayout.getState().pex?.mode === 'lumped'", undefined, { timeout: 60_000 });
const views = await page.evaluate(`window.latchworks.useApp.getState().project.cells.find((c) => c.id === ${JSON.stringify(cell.id)}).views ?? []`) as { id: string; code: string }[];
assert.match(views.find((v) => v.id === "extracted")?.code ?? "", /^\.subckt /m, "Extract writes the lumped nets into the extracted view");
await page.evaluate("window.latchworks.useLayout.setState({ prePost: null })");
await page.locator('[data-layout="simulate-parasitics"]').click();
await page.waitForFunction("!!window.latchworks.useLayout.getState().prePost && !window.latchworks.useLayout.getState().postLayoutBusy", undefined, { timeout: 120_000 });
const lumped = await L<{ pre: Record<string, number>; post: Record<string, number> }>("(s) => ({ pre: s.preMetrics, post: s.postMetrics })");
assert.equal(await L<string>("(s) => s.pex.mode"), "lumped", "the post-layout run extracts in the drawer's mode");
assert.ok(lumped.post.tpd > lumped.pre.tpd, `the delay grows with the lumped parasitics: ${lumped.pre.tpd} -> ${lumped.post.tpd}`);

// ---------- back in the schematic: the output wire's parasitics ----------

await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Schematic/ }).click();
const wire = await page.evaluate(`window.latchworks.useApp.getState().project.cells.find((c) => c.id === ${JSON.stringify(cell.id)}).wires.find((w) => w.x2 === 300 && w.y2 === 150).id`);
await page.evaluate(`window.latchworks.actions.select([], [${JSON.stringify(wire)}])`);
await page.locator("canvas").first().focus().catch(() => {});
await page.keyboard.press("q");
const props = page.locator('[data-props="parasitics"]');
await props.waitFor();
const text = await props.innerText();
assert.match(text, /Wire R/);
assert.match(text, /C to ground/);
assert.match(text, /Moves\s*tpd by/);
await shot("2-wire");

// ---------- static IR drop in the analog lint ----------

await page.keyboard.press("Escape");
await page.evaluate(`window.latchworks.useApp.setState({ modal: "verification" })`);
await page.getByRole("tab", { name: "SOA & analog lint" }).click();
await page.getByRole("button", { name: "Simulate and lint" }).click();
const ir = page.locator('[data-lint="ir-drop"]');
await ir.waitFor({ timeout: 120_000 });
assert.ok((await ir.locator("[data-ir-net]").count()) >= 2, await ir.innerText());
assert.match(await ir.innerText(), /IR drop within the limit/);
await shot("3-ir-drop");
await page.evaluate(`window.latchworks.useApp.setState({ modal: null })`);

// ---------- OASIS ----------

await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="canvas"]').waitFor();
await page.locator(".rb-tab", { hasText: /^Export$/ }).click();
const download = page.waitForEvent("download");
await page.locator('[data-tut-id="rb-lay-oasis"]').click();
const d = await download;
assert.match(d.suggestedFilename(), /\.oas$/);
const lib = readOasis(new Uint8Array(readFileSync(await d.path())));
assert.equal(lib.cells.length, 1);
assert.ok((lib.cells[0].boxes?.length ?? 0) > 20, "the layout's shapes");

assert.deepEqual(errors, [], "no errors in the browser console");
await browser.close();
console.log(`${card}: parasitics through the UI OK (tpd ${(pp.pre.tpd * 1e12).toFixed(1)} -> ${(pp.post.tpd * 1e12).toFixed(1)} ps; top net ${rank.rows[0].net})`);
