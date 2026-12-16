// Renders the README's and the website's screenshots from the real UI in headless Chromium:
// the start page, the guided tour's form, the simulated inverter in the light and the dark
// theme, and its generated layout. 1440 × 900 at twice the pixel density (2880 × 1800).
// Needs `npm run dev` and `npm run backend`. Rerun it after a visible UI change:
//
//   cd app && node test/readme-screenshots.ts
//
// Writes docs/screenshots/*.png and copies the website's three into website/assets/.

import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, tempDir } from "./e2e-env.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = join(root, "docs", "screenshots");
const site = join(root, "website", "assets");
mkdirSync(out, { recursive: true });

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
await page.addInitScript(() => localStorage.setItem("latchworks.theme", "light"));
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));

const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300)))));
const shot = async (name: string) => {
  await page.mouse.move(0, 899);
  await settle();
  await page.screenshot({ path: join(out, `${name}.png`) });
};
const theme = async (t: "light" | "dark") => {
  await page.evaluate(`window.latchworks.actions.setTheme(${JSON.stringify(t)})`);
  await settle();
};

async function at(x: number, y: number) {
  const box = (await page.locator("canvas.sheet").boundingBox())!;
  const v = (await page.evaluate("window.latchworksView()")) as { x: number; y: number; zoom: number };
  return { x: box.x + (x - v.x) * v.zoom, y: box.y + (y - v.y) * v.zoom };
}
async function click(x: number, y: number) {
  const p = await at(x, y);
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
  await page.keyboard.press((await page.evaluate("window.latchworksWiring?.()")) ? "Enter" : "Escape");
}

const dir = tempDir("latchworks-shots-");
await page.goto(`http://localhost:${process.env.LATCHWORKS_UI_PORT ?? 5173}/`);
await page.getByText("Guided tour").waitFor();
await shot("start");

await page.getByText("Guided tour").click();
await page.locator(".pdk-card", { hasText: "SKY130" }).first().click();
await page.locator(".new-form .grow input").fill(dir);
await shot("new-project");

await page.getByRole("button", { name: "Start the tutorial" }).click();
await page.locator("canvas.sheet").waitFor();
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
await page.locator('[data-tut-id="rb-simulate"]').click();
await page.locator(".wave-canvas").waitFor({ timeout: 30_000 });
await page.evaluate(`window.latchworks.useApp.setState({ tutorial: false })`);
// Fit the sheet and put a cursor on the plot, as someone reading the result would.
await page.locator("canvas.sheet").click({ position: { x: 5, y: 5 } });
await page.keyboard.press("f");
const sheet = (await page.locator("canvas.sheet").boundingBox())!;
await page.mouse.move(sheet.x + sheet.width / 2, sheet.y + sheet.height / 2);
await page.keyboard.down("Control");
for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -100);
await page.keyboard.up("Control");
const plot = (await page.locator(".wave-canvas").first().boundingBox())!;
await page.mouse.click(plot.x + plot.width * 0.48, plot.y + plot.height * 0.5);
await shot("editor-light");
await theme("dark");
await page.getByRole("tab", { name: "Draw" }).click();
await shot("editor-dark");

await page.locator(".workspace").click();
await page.getByRole("menuitem", { name: /Layout/ }).click();
await page.locator('[data-layout="generate"]').click();
await page.locator('[data-layout="canvas"]').waitFor();
await page.waitForFunction("!window.latchworks.useLayout.getState().drcBusy");
await page.locator('[data-layout="canvas"]').click({ position: { x: 5, y: 5 } });
await page.keyboard.press("f");
await page.locator(".toast").waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
await shot("layout-dark");

for (const name of ["editor-dark", "editor-light", "new-project"]) copyFileSync(join(out, `${name}.png`), join(site, `${name}.png`));
await browser.close();
if (errors.length) console.error(`page errors:\n${errors.join("\n")}`);
console.log(`wrote ${out}`);
