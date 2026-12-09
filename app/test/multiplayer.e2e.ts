// Two people editing one project through a relay, driven through the real UI in two
// separate browser contexts. Needs the dev servers (see run-multiplayer-e2e.sh); the relay
// is started, stopped and restarted from here.
//
//   node test/multiplayer.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright-core";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const uiPort = process.env.LATCHWORKS_UI_PORT ?? "5173";
const relayPort = process.env.LATCHWORKS_RELAY_PORT ?? "5245";
const relayUrl = `ws://localhost:${relayPort}`;
const relayScript = fileURLToPath(new URL("../../relay/server.js", import.meta.url));

let relay: ChildProcess | null = null;
async function startRelay() {
  relay = spawn(process.execPath, [relayScript, "--port", relayPort], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    relay!.stdout!.on("data", (d) => String(d).includes("listening") && resolve());
    relay!.on("exit", (code) => reject(new Error(`the relay stopped with code ${code}`)));
  });
}
async function stopRelay() {
  const r = relay;
  relay = null;
  if (!r) return;
  r.removeAllListeners("exit");
  await new Promise<void>((resolve) => {
    r.on("exit", () => resolve());
    r.kill("SIGTERM");
  });
}

const browser = await launchBrowser();
const errors: string[] = [];

async function person(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  // A dropped connection is expected while the relay is down; anything else is a failure.
  page.on("console", (m) => m.type() === "error" && !/WebSocket connection|ERR_CONNECTION_REFUSED/.test(m.text()) && errors.push(m.text()));
  await page.goto(`http://localhost:${uiPort}/`);
  return page;
}

const state = <T>(page: Page, fn: string): Promise<T> =>
  page.evaluate(`(() => { const s = window.latchworks.useApp.getState(); const cell = s.project?.cells.find(c => c.id === s.cellId); return (${fn})(s, cell, window.latchworks.useCollab.getState()); })()`) as Promise<T>;
const projectJson = (page: Page) => state<string>(page, "(s) => JSON.stringify(s.project)");
const partAt = (page: Page, name: string) => state<{ x: number; y: number } | null>(page, `(s, cell) => { const p = cell.parts.find(p => p.name === ${JSON.stringify(name)}); return p ? { x: p.x, y: p.y } : null; }`);
const names = (page: Page) => state<string[]>(page, "(s, cell) => cell.parts.map(p => p.name).sort()");

async function at(page: Page, x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  const p = { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
  // A point off the visible sheet would click the ribbon or a panel instead, and fail much later.
  assert.ok(p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height, `sheet point (${x}, ${y}) is on the visible canvas`);
  return p;
}
async function place(page: Page, key: string, x: number, y: number) {
  await page.keyboard.press(key);
  const p = await at(page, x, y);
  await page.mouse.move(p.x, p.y);
  await page.mouse.click(p.x, p.y);
  await page.keyboard.press("Escape");
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  const a = await at(page, ...from);
  const b = await at(page, ...to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 3 });
  await page.mouse.move(b.x, b.y, { steps: 3 });
  await page.mouse.up();
}
async function until(what: string, check: () => Promise<boolean>, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  // Leave what each page showed, and what went wrong in it, for whoever reads the CI log.
  let i = 0;
  for (const page of browser.contexts().flatMap((c) => c.pages())) {
    await page.screenshot({ path: join(shots, `timeout-${++i}.png`) }).catch(() => {});
    console.log(`page ${i}: ${(await page.locator(".field-note.bad, .toast").allInnerTexts().catch(() => [])).join(" | ")}`);
  }
  throw new Error(`Timed out waiting for: ${what}${errors.length ? `\nbrowser errors: ${errors.join("\n")}` : ""}`);
}
const converged = (a: Page, b: Page, what: string) => until(what, async () => (await projectJson(a)) === (await projectJson(b)));

try {
  await startRelay();

  // ----- Ana makes a project and shares it -----
  const ana = await person();
  const anaDir = join(tempDir("latchworks-mp-"), "shared-amp");
  await ana.getByText("New project").click();
  await ana.locator(".pdk-card", { hasText: "SKY130" }).first().click();
  await ana.locator(".new-form .field input").first().fill("shared-amp");
  await ana.locator(".new-form .grow input").fill(join(anaDir, ".."));
  await ana.getByRole("button", { name: "Create project" }).click();
  await ana.locator("canvas.sheet").waitFor();
  await place(ana, "n", 0, 40);
  await place(ana, "p", 0, -40);
  assert.deepEqual(await names(ana), ["M1", "M2"]);

  // Undo before sharing works as always.
  await ana.keyboard.press("Control+z");
  assert.deepEqual(await names(ana), ["M1"]);
  await ana.keyboard.press("Control+Shift+z");
  assert.deepEqual(await names(ana), ["M1", "M2"]);

  await ana.getByRole("button", { name: "Share", exact: true }).click();
  await ana.getByLabel("Your name").fill("Ana");
  await ana.getByText("Use another relay").click();
  await ana.getByLabel("Relay address").fill(relayUrl);
  await ana.getByRole("button", { name: "Start a session" }).click();
  const link = await ana.getByLabel("Session link").inputValue();
  assert.match(link, /^ws:\/\/localhost:\d+#[A-Za-z0-9]{16}\.[A-Za-z0-9]{32}$/);
  await ana.locator(".share-status.connected").waitFor();
  await ana.screenshot({ path: join(shots, "1-ana-sharing.png") });
  await ana.getByRole("button", { name: "Done" }).click();

  // ----- Ben joins with the link -----
  const ben = await person();
  await ben.getByRole("button", { name: "Join session", exact: true }).click();
  await ben.getByLabel("Your name").fill("Ben");
  await ben.getByLabel("Session link").fill(link);
  await ben.getByRole("button", { name: "Join", exact: true }).click();
  await ben.locator("canvas.sheet").waitFor();
  assert.deepEqual(await names(ben), ["M1", "M2"]);
  assert.equal(await projectJson(ben), await projectJson(ana));
  assert.equal(await state(ben, "(s) => s.dir"), null, "a joined project has no folder yet");

  // A wrong key is refused, in words.
  const stranger = await person();
  await stranger.getByRole("button", { name: "Join session", exact: true }).click();
  await stranger.getByLabel("Session link").fill(link.slice(0, -4) + "XXXX");
  await stranger.getByRole("button", { name: "Join", exact: true }).click();
  await stranger.getByText("This link does not match the session").waitFor();
  await stranger.context().close();

  // ----- edits appear on both sides -----
  // The checks panel opens below the sheet; close it and centre the view on both sides so every
  // point placed is on screen.
  for (const page of [ana, ben]) {
    await page.evaluate("window.latchworks.useApp.setState({ bottomOpen: false }); window.latchworks.actions.zoomTo({ x: 0, y: 0 })");
    await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  }
  await place(ben, "g", 0, 100);
  await until("Ana sees Ben's ground", async () => (await names(ana)).length === 3);
  await place(ana, "d", 0, -100);
  await until("Ben sees Ana's supply", async () => (await names(ben)).length === 4);
  await converged(ana, ben, "the same project after one edit each");

  // ----- presence: pointers, selections, names -----
  const benAt = await at(ben, 60, 20);
  await ben.mouse.move(benAt.x, benAt.y);
  await until("Ana sees Ben's pointer", () => state<boolean>(ana, "(s, c, k) => k.peers.length === 1 && k.peers[0].name === 'Ben' && !!k.peers[0].pointer && Math.abs(k.peers[0].pointer.x - 60) < 2 && Math.abs(k.peers[0].pointer.y - 20) < 2"));
  await ana.getByRole("button", { name: "Ben", exact: true }).waitFor();
  await ben.getByRole("button", { name: "Ana", exact: true }).waitFor();
  // Ben selects the NMOS; Ana sees that selection.
  const m1 = await at(ben, 0, 40);
  await ben.mouse.click(m1.x, m1.y);
  await until("Ana sees Ben's selection", () => state<boolean>(ana, "(s, c, k) => k.peers[0].selection.parts.length === 1"));
  const anaAt = await at(ana, -70, -30);
  await ana.mouse.move(anaAt.x, anaAt.y);
  await until("Ben sees Ana's pointer", () => state<boolean>(ben, "(s, c, k) => !!k.peers[0]?.pointer"));
  assert.notEqual(await state(ana, "(s, c, k) => k.me.color"), await state(ana, "(s, c, k) => k.peers[0].color"), "everyone has their own colour");
  const benHover = await at(ben, 70, 10);
  await ben.mouse.move(benHover.x, benHover.y);
  await until("Ben's pointer moved on Ana's sheet", () => state<boolean>(ana, "(s, c, k) => Math.abs(k.peers[0].pointer.x - 70) < 2"));
  await new Promise((r) => setTimeout(r, 150));
  await ana.screenshot({ path: join(shots, "2-ana-sees-ben.png") });
  await ben.screenshot({ path: join(shots, "3-ben-sees-ana.png") });

  // ----- undo takes back only one's own edit -----
  await drag(ana, [0, 40], [80, 40]); // Ana moves M1
  await until("Ben sees M1 moved", async () => (await partAt(ben, "M1"))?.x === 80);
  await place(ben, "g", 140, 100); // then Ben adds a second ground
  await until("Ana sees the second ground", async () => (await names(ana)).length === 5);
  await ana.getByRole("tab", { name: "Edit" }).click();
  assert.equal(await ana.locator(".titlebar").getByRole("button", { name: "Undo", exact: true }).isEnabled(), true);
  await ana.keyboard.press("Control+z");
  await until("Ana's move is undone for both", async () => (await partAt(ana, "M1"))?.x === 0 && (await partAt(ben, "M1"))?.x === 0);
  assert.equal((await names(ana)).length, 5, "Ben's later edit is untouched by Ana's undo");
  assert.equal((await names(ben)).length, 5);
  await ana.keyboard.press("Control+Shift+z");
  await until("redo moves it again for both", async () => (await partAt(ben, "M1"))?.x === 80);
  await converged(ana, ben, "the same project after undo and redo");

  // ----- the relay goes away: both keep working, and their edits merge when it is back -----
  await stopRelay();
  await ana.locator(".tb-share.offline").waitFor();
  await ben.locator(".tb-share.offline").waitFor();
  await drag(ana, [80, 40], [80, 140]); // Ana moves M1
  await drag(ben, [0, -40], [-100, -40]); // Ben moves M2 at the same time
  // Both also move the first ground, to different places.
  await drag(ana, [0, 105], [-60, 105]);
  await drag(ben, [0, 105], [60, 105]);
  assert.notEqual(await projectJson(ana), await projectJson(ben));
  await ana.screenshot({ path: join(shots, "4-ana-offline.png") });
  await startRelay();
  await ana.locator(".tb-share.connected").waitFor({ timeout: 30_000 });
  await ben.locator(".tb-share.connected").waitFor({ timeout: 30_000 });
  await converged(ana, ben, "the same project after reconnecting");
  assert.deepEqual(await partAt(ana, "M1"), { x: 80, y: 140 }, "Ana's offline move survived");
  assert.deepEqual(await partAt(ana, "M2"), { x: -100, y: -40 }, "Ben's offline move survived");
  const ground = await state<{ x: number }[]>(ana, "(s, cell) => cell.parts.filter(p => p.kind === 'gnd').map(p => ({ x: p.x }))");
  assert.ok(ground.some((g) => g.x === -60 || g.x === 60), "the part both moved ended in one of the two places");
  await until("presence returns after reconnecting", () => state<boolean>(ana, "(s, c, k) => k.peers.length === 1"), 20_000);

  // ----- following: Ana's view goes where Ben goes -----
  await ana.getByRole("button", { name: "Ben", exact: true }).click();
  // One schematic shows no tab strip; open the New cell dialog the way the title bar menu does.
  await ben.evaluate("window.latchworks.useApp.setState({ modal: 'new-cell' })");
  await ben.getByPlaceholder("nand2").fill("bias");
  await ben.getByRole("button", { name: "Create", exact: true }).click();
  await until("Ana follows Ben into the new schematic", () => state<boolean>(ana, "(s, cell) => cell.name === 'bias'"));
  await place(ben, "n", 0, 0);
  await until("Ana sees the part in the new schematic", async () => (await names(ana)).length === 1);
  await ana.screenshot({ path: join(shots, "5-ana-following.png") });
  await ben.screenshot({ path: join(shots, "6-ben-new-schematic.png") });

  // ----- everyone can keep their own copy as ordinary project files -----
  await ben.locator(".tb-share").click();
  const benDir = join(tempDir("latchworks-mp-"), "bens-copy");
  await ben.getByLabel("Folder for your copy").fill(benDir);
  await ben.getByRole("button", { name: "Save a copy" }).click();
  await until("Ben's copy is written", async () => existsSync(join(benDir, "project.json")));
  await ben.screenshot({ path: join(shots, "7-ben-session-dialog.png") });
  await ben.getByRole("button", { name: "Done" }).click();
  await place(ana, "p", 0, -60); // in "bias", after Ben saved
  await converged(ana, ben, "the same project at the end");
  await new Promise((r) => setTimeout(r, 1500)); // autosave on both sides
  for (const file of ["project.json", "cells/inverter.cell.json", "cells/bias.cell.json"].map((f) => f.replace("inverter", "main"))) {
    assert.equal(readFileSync(join(benDir, file), "utf8"), readFileSync(join(anaDir, file), "utf8"), `${file} is identical in both folders`);
  }

  // ----- testbenches: each person looks at their own; changes to different ones both stay -----
  const benches = (page: Page) => state<string>(page, "(s, cell) => [cell.testbench ?? 'default', ...(cell.testbenches ?? []).map(t => t.name + ':' + (t.name === (cell.testbench ?? 'default') ? cell.sim.stop : t.sim.stop))].join(' ')");
  await ana.evaluate(() => (window as any).latchworks.useApp.setState({ bottomTab: "specs", bottomOpen: true }));
  await ana.locator('[data-specs="more"]').click();
  await ana.locator('[data-specs="testbench-add"]').click();
  await until("Ben sees Ana's new testbench", async () => (await benches(ben)).startsWith("default default:"));
  assert.match(await benches(ana), /^tb default:\S+ tb:\S+$/, "Ana looks at her new testbench");
  assert.match(await benches(ben), /^default default:\S+ tb:\S+$/, "Ben still looks at default");
  await ana.evaluate(() => (window as any).latchworks.actions.edit((c: any) => ({ ...c, sim: { ...c.sim, stop: 7e-9 } })));
  await ben.evaluate(() => (window as any).latchworks.actions.edit((c: any) => ({ ...c, sim: { ...c.sim, stop: 3e-9 } })));
  await until("both changes on both sides", async () => (await benches(ana)) === "tb default:3e-9 tb:7e-9" && (await benches(ben)) === "default default:3e-9 tb:7e-9");
  await new Promise((r) => setTimeout(r, 1500)); // autosave
  const saved = JSON.parse(readFileSync(join(anaDir, "cells/bias.cell.json"), "utf8"));
  assert.equal(saved.testbench, undefined, "which testbench is shown is not saved");
  assert.deepEqual(saved.testbenches.map((t: { name: string }) => t.name), ["default", "tb"]);

  // ----- leaving -----
  await ben.locator(".tb-share").click();
  await ben.getByRole("button", { name: "Leave the session" }).click();
  await until("Ana sees Ben leave", () => state<boolean>(ana, "(s, c, k) => k.peers.length === 0"));
  await place(ben, "g", 0, 60);
  await new Promise((r) => setTimeout(r, 400));
  assert.notEqual(await projectJson(ana), await projectJson(ben), "after leaving, edits stay private");
  // Outside a session, undo is the ordinary whole-document undo again.
  await ben.keyboard.press("Control+z");
  assert.equal((await names(ben)).length, 2);

  assert.deepEqual(errors, [], "no errors in the browser console");
  console.log(`multiplayer e2e passed; screenshots in ${shots}`);
} finally {
  await browser.close();
  await stopRelay();
}
