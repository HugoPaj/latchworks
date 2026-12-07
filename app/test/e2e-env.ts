// What every browser test shares: launching headless Chromium where it has room for its shared
// memory, and temporary folders that are removed when the test ends, passed or failed.
//
// Chromium as Playwright starts it keeps its shared memory (every frame it draws, every
// screenshot) in files in the temporary folder, not in /dev/shm. A page with screenshots at
// twice the pixel density needs about 250 MB there; with less, Chromium cannot capture the page
// ("Unable to capture screenshot") or its renderer crashes. So the folder's free space is
// checked first, /dev/shm is used when the temporary folder is short of room, and the test stops
// with what to do when neither has enough.
//
// LATCHWORKS_KEEP_E2E=1 keeps the project folders (and screenshots made without a folder) for a look.

import { existsSync, mkdirSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";

/** Free space Chromium needs for its shared memory, with a margin (measured peak: about 250 MB). */
export const CHROMIUM_SHM_MB = 400;

const keep = process.env.LATCHWORKS_KEEP_E2E === "1";
const made: string[] = [];
process.on("exit", () => {
  if (keep) return;
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
// A stopped test (Ctrl+C, or the runner killing it) still removes its folders.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));

/** A new temporary folder, removed when the test process ends. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** The screenshot folder: the one on the command line (kept), or a temporary one (removed at the end). */
export function shotsDir(arg = process.argv[2]): string {
  if (arg) {
    mkdirSync(arg, { recursive: true });
    return arg;
  }
  return tempDir("latchworks-shots-");
}

/** Free megabytes in the file system that holds `dir`; null when it cannot be read. */
export function freeMb(dir: string): number | null {
  try {
    const s = statfsSync(dir);
    return (s.bavail * s.bsize) / 2 ** 20;
  } catch {
    return null;
  }
}

/**
 * Where Chromium should keep its shared memory, from the free megabytes in the temporary folder
 * and in /dev/shm (null: unknown or missing): the temporary folder when it has room, else
 * /dev/shm when that has room. Throws, saying what to do, when neither has.
 */
export function pickShm(need: number, tempFree: number | null, shmFree: number | null, temp = "the temporary folder", shm = "/dev/shm"): "tmp" | "dev-shm" {
  if (tempFree === null || tempFree >= need) return "tmp";
  if (shmFree !== null && shmFree >= need) return "dev-shm";
  throw new Error(
    `Chromium needs about ${need} MB free for its shared memory, but ${temp} has ${Math.round(tempFree)} MB free` +
      (shmFree === null ? "" : ` and ${shm} ${Math.round(shmFree)} MB`) +
      `. Free some space in ${temp} (old latchworks-e2e-* folders are safe to delete), or set TMPDIR to a folder with room, then run the test again.`,
  );
}

/** pickShm for this computer. */
export function chromiumShm(need = CHROMIUM_SHM_MB, temp = tmpdir(), shm = "/dev/shm"): "tmp" | "dev-shm" {
  return pickShm(need, freeMb(temp), existsSync(shm) ? freeMb(shm) : null, temp, shm);
}

/** The longest path a Unix socket may have on Linux (sun_path is 108 bytes with its NUL). */
const SOCKET_PATH_MAX = 107;

/**
 * The temporary folder to give Chromium. It makes its singleton socket at
 * `<temp>/org.chromium.Chromium.XXXXXX/SingletonSocket` and aborts at start-up ("Socket path too
 * long") when that is over the socket limit, as under an agent whose TMPDIR is a deep folder. Such
 * a folder is swapped for `fallback`.
 */
export function chromiumTemp(temp = tmpdir(), fallback = "/tmp"): string {
  const socket = join(temp, "org.chromium.Chromium.XXXXXX", "SingletonSocket");
  return socket.length <= SOCKET_PATH_MAX || !existsSync(fallback) ? temp : fallback;
}

/** Headless Chromium for the browser tests (CHROMIUM picks the program). */
export async function launchBrowser(): Promise<Browser> {
  const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
  const temp = chromiumTemp();
  // Without this switch Chromium keeps its shared memory in /dev/shm.
  const ignoreDefaultArgs = chromiumShm(CHROMIUM_SHM_MB, temp) === "dev-shm" ? ["--disable-dev-shm-usage"] : undefined;
  const env = temp === tmpdir() ? undefined : { ...process.env, TMPDIR: temp };
  return chromium.launch({ executablePath, headless: true, ignoreDefaultArgs, env });
}

/** The value of the app's own drop-down (`<Select>` in src/ui/Select.tsx): its button carries it. */
export async function selectValue(select: Locator): Promise<string> {
  return (await select.getAttribute("data-value")) ?? "";
}

/** Picks a value in the app's own drop-down: opens its list and clicks the option. */
export async function chooseOption(select: Locator, value: string): Promise<void> {
  await select.click();
  await select.page().locator(`.select-menu [role=option][data-value=${JSON.stringify(value)}]`).click();
}

/**
 * Runs a ribbon command by its id: from its button on the tab, from its group's drop-down when
 * the ribbon has folded the button away for width, or from "More" when the whole group is hidden.
 */
export async function clickRibbon(page: Page, tab: string, id: string): Promise<void> {
  await page.locator(".rb-tab", { hasText: new RegExp(`^${tab}$`) }).click();
  const panel = page.locator('.rb-groups[role="tabpanel"]');
  // Commands tucked inside an interactive group footer declare their ids on data-footer-items.
  const foot = panel.locator(`:scope > .rb-group .rb-foot-btn[data-footer-items~="${id}"]`).first();
  if (await foot.count()) {
    await foot.click();
    return page.locator(`.menu [data-tut-id="rb-${id}"]`).click();
  }
  const button = panel.locator(`:scope > .rb-group [data-tut-id="rb-${id}"]`).first();
  await button.waitFor({ state: "attached" });
  // The ribbon measures its width after the tab is drawn, so let it settle before looking.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  if (await button.isVisible()) return button.click();
  const group = panel.locator(":scope > .rb-group", { has: page.locator(`[data-tut-id="rb-${id}"]`) });
  if (await group.evaluate((g) => g.classList.contains("rb-off"))) {
    await panel.locator(".rb-more-btn").click();
    return page.locator(`.rb-flyout [data-tut-id="rb-${id}"]`).click();
  }
  await group.locator(".rb-fold > .menu-wrap > .rb-btn").click();
  await page.locator(`.rb-fold-menu [data-command="${id}"]`).click();
}
