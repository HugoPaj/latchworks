// Drives the real UI in headless Chromium and makes panels fail on purpose (the test-only
// window.latchworks.crashPanel hook): the failed panel shows a notice, everything around it
// keeps working, the design is untouched, "Reload this panel" brings it back, and the error
// details reach the clipboard. Then the whole window fails and the last-resort screen saves
// the project. Last, crash recovery: saves fail, the window is closed without warning, and
// the next window offers the unsaved changes, writing nothing to the folder until asked.
// Needs `npm run dev` and `npm run backend`.
//
//   node test/resilience.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";

const shots = shotsDir();
const browser = await launchBrowser();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const url = `http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`;
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(url).origin });
let page = await context.newPage();
const errors: string[] = [];
// The failures this test injects are logged on purpose; anything else is a real error.
const expected = (text: string) => /Test failure injected|\[latchworks\] The .* (panel failed|window failed)|The above error occurred|React will try to recreate|status of 500|Could not save/.test(text);
const watch = (p: typeof page) => {
  if (process.env.DEBUG_E2E) p.on("framenavigated", (f) => f === p.mainFrame() && console.log("navigated", f.url()));
  if (process.env.DEBUG_E2E) p.on("console", (m) => console.log("console", m.type(), m.text().slice(0, 200)));
  p.on("pageerror", (e) => !expected(String(e)) && errors.push(String(e)));
  p.on("console", (m) => m.type() === "error" && !expected(m.text()) && errors.push(m.text()));
};
watch(page);
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const crash = (panel: string) => page.evaluate(`window.latchworks.crashPanel(${JSON.stringify(panel)})`);
const fallback = (panel: string) => page.locator(`[data-panel-crash="${panel}"]`);
const design = () => page.evaluate(`JSON.stringify(window.latchworks.useApp.getState().project)`) as Promise<string>;

const dir = tempDir("latchworks-e2e-");
const pdk = process.env.PDK_CARD ?? "SKY130";

await page.goto(url);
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
  useApp.setState({ tutorial: false, bottomOpen: true, bottomTab: "checks" });
  actions.edit((c) => inverterCell(pdk, c));
})()`);
const before = await design();

// ---- One side panel fails: the rest of the window keeps working ----
await crash("browser");
await fallback("browser").waitFor();
assert.match(await fallback("browser").innerText(), /The browser panel stopped working/);
assert.match(await fallback("browser").innerText(), /Your design is intact/);
await page.locator("canvas.sheet").waitFor();
assert.equal(await page.locator(".rb-tabs").count(), 1, "the ribbon is still there");
await page.getByRole("button", { name: "Operating point" }).click();
await page.getByRole("button", { name: "Checks", exact: false }).first().click();
await page.locator(".checks, .checks-empty").first().waitFor();
assert.equal(await design(), before, "the design is unchanged");
await shot("resilience-panel-failed");

// The error details reach the clipboard.
await fallback("browser").getByRole("button", { name: "Copy error details" }).click();
await fallback("browser").getByRole("button", { name: "Copied" }).waitFor();
const copied = (await page.evaluate("navigator.clipboard.readText()")) as string;
assert.match(copied, /^Panel: browser$/m);
assert.match(copied, /Test failure injected into the browser panel/);

// "Reload this panel" brings it back.
await fallback("browser").getByRole("button", { name: "Reload this panel" }).click();
await page.locator('aside.browser[aria-label="Browser"]').waitFor();
assert.equal(await fallback("browser").count(), 0);

// ---- A results tab fails; the other tabs still open ----
await page.evaluate(`window.latchworks.useApp.setState({ bottomTab: "waves", bottomOpen: true })`);
await crash("waves");
await fallback("waves").waitFor();
await page.getByRole("button", { name: "Checks", exact: false }).first().click();
await page.locator(".checks, .checks-empty").first().waitFor();
await page.evaluate(`window.latchworks.useApp.setState({ bottomTab: "waves" })`);
await fallback("waves").getByRole("button", { name: "Reload this panel" }).click();
assert.equal(await fallback("waves").count(), 0);

// ---- A whole workspace fails; switching back to the schematic still works ----
await page.evaluate(`window.latchworks.actions.setWorkspace("layout")`);
await crash("layout");
await fallback("layout").waitFor();
assert.match(await fallback("layout").innerText(), /The layout workspace panel stopped working/);
await shot("resilience-layout-failed");
await fallback("layout").getByRole("button", { name: "Reload this panel" }).click();
assert.equal(await fallback("layout").count(), 0);
await page.evaluate(`window.latchworks.actions.setWorkspace("schematic")`);
await page.locator("canvas.sheet").waitFor();
assert.equal(await design(), before, "the design is unchanged after the failures");

// ---- The whole window fails: the last-resort screen saves the project ----
await page.evaluate(`window.latchworks.actions.edit((c) => ({ ...c, name: "inverter_saved_from_crash" }))`);
const projectDir = (await page.evaluate("window.latchworks.useApp.getState().dir")) as string;
await crash("app");
await fallback("app").waitFor();
assert.match(await fallback("app").innerText(), /Latchworks could not draw this window/);
await shot("resilience-window-failed");
await fallback("app").getByRole("button", { name: "Save the project" }).click();
await fallback("app").getByText(/^Saved /).waitFor();
assert.match(readFileSync(join(projectDir, "project.json"), "utf8"), /inverter_saved_from_crash/, "the save reached the folder");
await fallback("app").getByRole("button", { name: "Reload the window" }).click();
await page.getByText("Guided tour").waitFor();

// ---- Crash recovery ----
const stored = () => page.evaluate(`(async () => (await (await import("/src/bridge.ts")).backend()).listRecovery())()`) as Promise<string[]>;
const mine = async (dir: string) => (await stored()).map((t) => JSON.parse(t)).filter((x) => x.dir === dir);
const projectJson = (dir: string) => readFileSync(join(dir, "project.json"), "utf8");
async function unsavedEdit(name: string) {
  // The disk refuses every save from now on (a full disk, a lost network drive).
  await page.route("**/api/writeProject", (r) => r.fulfill({ status: 500, body: "No space left on device" }));
  await page.evaluate(`window.latchworks.actions.editProject((p) => ({ ...p, name: ${JSON.stringify(name)} }))`);
  await page.waitForFunction(`window.latchworks.useApp.getState().saveState === "error"`);
  const dir = (await page.evaluate("window.latchworks.useApp.getState().dir")) as string;
  for (let i = 0; i < 40 && !(await mine(dir)).length; i++) await page.waitForTimeout(250);
  assert.equal((await mine(dir)).length, 1, "a recovery copy is kept while saving fails");
  assert.doesNotMatch(projectJson(dir), new RegExp(name), "the folder does not have the change");
  // The window goes away without a chance to save.
  await page.close({ runBeforeUnload: false });
  page = await context.newPage();
  watch(page);
  await page.goto(url);
  return dir;
}
await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: pdk }).first().click();
await page.locator(".new-form .grow input").fill(tempDir("latchworks-e2e-"));
await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
await page.waitForFunction(`window.latchworks.useApp.getState().saveState === "saved"`);
const crashedDir = await unsavedEdit("amp_recovered");

// The start screen lists it; opening it asks first and leaves the folder alone.
const card = page.getByRole("region", { name: "Unsaved changes from an earlier run" });
await card.getByText("amp_recovered").waitFor();
await shot("recovery-start-screen");
await card.locator("li", { hasText: crashedDir }).getByRole("button", { name: "Open and review" }).click();
const prompt = page.getByRole("dialog", { name: "Recover unsaved changes" });
await prompt.waitFor();
assert.match(await prompt.innerText(), /less than a minute ago|minute/);
assert.match(await prompt.innerText(), new RegExp(crashedDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
await shot("recovery-prompt");
assert.doesNotMatch(projectJson(crashedDir), /amp_recovered/, "nothing written before the user chooses");
await prompt.getByRole("button", { name: "Recover unsaved changes" }).click();
await prompt.waitFor({ state: "detached" });
assert.equal(await page.evaluate("window.latchworks.useApp.getState().project.name"), "amp_recovered");
for (let i = 0; i < 40 && !/amp_recovered/.test(projectJson(crashedDir)); i++) await page.waitForTimeout(250);
assert.match(projectJson(crashedDir), /amp_recovered/, "recovered, then saved by autosave");
assert.deepEqual(await mine(crashedDir), [], "the recovery copy is gone once recovered");

// Discarding from the start screen keeps the project as it was saved.
const discardedDir = await unsavedEdit("amp_discarded");
const card2 = page.getByRole("region", { name: "Unsaved changes from an earlier run" });
await card2.locator("li", { hasText: discardedDir }).getByRole("button", { name: "Discard" }).click();
await card2.locator("li", { hasText: discardedDir }).waitFor({ state: "detached" });
assert.deepEqual(await mine(discardedDir), []);
assert.match(projectJson(discardedDir), /amp_recovered/);
assert.doesNotMatch(projectJson(discardedDir), /amp_discarded/);

assert.deepEqual(errors, [], "no unexpected errors in the page");
await browser.close();
console.log("resilience e2e: OK");
