// Review tools through the real UI in headless Chromium: comments pinned to a part and saved
// in project.json; the job queue with a run's log; and an AI agent (the real MCP server over
// stdio) whose edits wait as a proposal with review on: rejected, then accepted and undone,
// both for an agent attached to the window and for one writing the project folder.
// Starts its own dev backend and Vite on spare ports.
//
//   node test/review.e2e.ts [screenshot-dir]

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, shotsDir, tempDir } from "./e2e-env.ts";
import { createTemplateCell } from "../../core/model/templates.ts";
import type { Project } from "../../core/model/types.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { writeProjectDir } from "../../tools/cli.ts";

const shots = shotsDir();
const root = join(import.meta.dirname, "..", "..");
const work = tempDir("latchworks-review-e2e-");
const liveDir = join(work, "live");
const uiPort = process.env.LATCHWORKS_REVIEW_UI_PORT ?? "5193";
const apiPort = process.env.LATCHWORKS_REVIEW_API_PORT ?? "5194";
const env = { ...process.env, LATCHWORKS_LIVE_DIR: liveDir, LATCHWORKS_UI_PORT: uiPort, LATCHWORKS_API_PORT: apiPort };

const children: ChildProcess[] = [];
const stopAll = () => children.forEach((c) => c.kill());
process.on("exit", stopAll);
children.push(spawn(process.execPath, [join(root, "tools", "dev-backend.ts")], { env, stdio: "ignore" }));
const backendPid = children[0].pid;
children.push(spawn(process.execPath, [join(root, "app", "node_modules", "vite", "bin", "vite.js")], { cwd: join(root, "app"), env, stdio: "ignore" }));
for (let i = 0; ; i++) {
  const ok = await fetch(`http://localhost:${uiPort}/`).then((r) => r.ok).catch(() => false);
  const api = await fetch(`http://127.0.0.1:${apiPort}/api/listPdks`, { method: "POST", body: "{}" }).then((r) => r.ok).catch(() => false);
  if (ok && api) break;
  if (i > 120) throw new Error("the dev servers did not start");
  await new Promise((r) => setTimeout(r, 500));
}

const pdk = loadPdk("sky130");
const dir = join(work, "review amp");
const cellFile = join(dir, "cells", "miller_opamp.cell.json");
mkdirSync(dir, { recursive: true });
const project: Project = { format: "latchworks.project/0", name: "review amp", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [createTemplateCell("miller_opamp", pdk, "miller_opamp")] };
writeProjectDir(dir, project);

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const cc = () => page.evaluate(() => (window as any).latchworks.useApp.getState().project?.cells[0].parts.find((p: any) => p.name === "CC")?.value as number | undefined);
const until = async (what: string, ok: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

function agent(args: string[]) {
  const child = spawn(process.execPath, [join(root, "tools", "mcp-server.ts"), ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let buf = "";
  let log = "";
  const waiting = new Map<number, (v: any) => void>();
  child.stdout.on("data", (d) => {
    buf += d;
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const msg = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  child.stderr.on("data", (d) => (log += d));
  let id = 0;
  const rpc = (method: string, params: unknown) =>
    new Promise<any>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    init: () => rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.0.0" } }),
    async tool(name: string, args: Record<string, unknown>): Promise<string> {
      const r = await rpc("tools/call", { name, arguments: args });
      assert.ok(!r.result?.isError, `${name}: ${r.result?.content?.[0]?.text ?? JSON.stringify(r.error)}\n${log}`);
      return r.result.content.map((c: { text?: string }) => c.text ?? "").join("\n");
    },
    stop: () => new Promise<void>((r) => (child.once("exit", () => r()), child.stdin.end())),
  };
}
const setCC = (value: string) => ({ cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value } }] });

try {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(`http://localhost:${uiPort}/`);
      await page.waitForFunction(() => (window as any).latchworks?.useApp.getState().pdks.length > 0, null, { timeout: 30_000 });
      await new Promise((r) => setTimeout(r, 500));
      await page.evaluate((d) => (window as any).latchworks.actions.openProject(d), dir);
      break;
    } catch (e) {
      if (attempt > 3) throw e;
    }
  }
  await page.locator("canvas.sheet").waitFor();
  await until("the discovery file", () => existsSync(liveDir) && readFileSync(join(liveDir, `${backendPid}.json`), "utf8").includes("review amp"));

  // ---- A comment on CC, from the selection, with the keyboard ----
  await page.evaluate(() => {
    const { useApp, actions } = (window as any).latchworks;
    const cc = useApp.getState().project.cells[0].parts.find((p: any) => p.name === "CC");
    actions.select([cc.id]);
  });
  await page.locator("canvas.sheet").focus();
  await page.keyboard.press("Control+Alt+m");
  await page.locator('[data-comment="new"]').fill("Is 1 pF enough phase margin?");
  await page.keyboard.press("Control+Enter");
  const thread = page.locator(".rv-thread").first();
  await thread.waitFor();
  assert.match(await thread.innerText(), /CC in miller_opamp/);
  await thread.locator('input[aria-label="Reply"]').fill("Checking at ss.");
  await thread.locator('input[aria-label="Reply"]').press("Enter");
  await until("the reply", async () => (await thread.innerText()).includes("Checking at ss."));
  await until("the comments saved in project.json", () => {
    const index = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
    return index.comments?.length === 2 && index.comments[1].replyTo === index.comments[0].id;
  });
  await shot("v1-comments");
  await thread.locator('[data-comment-action="resolve"]').click();
  await until("resolved and saved", () => JSON.parse(readFileSync(join(dir, "project.json"), "utf8")).comments[0].resolved === true);

  // ---- The job queue: a simulation, its progress gone, its log there ----
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ ribbonTab: "simulate" }));
  await page.locator('[data-tut-id="rb-simulate"]').click();
  await page.waitForFunction(() => ["done", "error"].includes((window as any).latchworks.useApp.getState().sim.status), null, { timeout: 60_000 });
  await page.keyboard.press("Control+Alt+j");
  const job = page.locator(".rv-job").first();
  await job.waitFor();
  assert.match(await job.innerText(), /Simulate miller_opamp/);
  assert.equal(await page.locator(".rv-job").count(), 1, "Ctrl+Enter posted the comment without also simulating");
  assert.equal(await job.getAttribute("data-job-status"), "done");
  await job.locator('[data-job-action="log"]').click();
  assert.ok((await job.locator('[data-job="log"]').innerText()).length > 20, "the run's simulator log is shown");
  await shot("v2-jobs");
  // With Live on, a comment is not a design change: nothing re-runs.
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ autoRun: true }));
  await page.locator('[data-review-tab="comments"]').click();
  await page.locator('[data-comment="add"]').click();
  await page.locator('[data-comment="new"]').fill("Live is on.");
  await page.locator('[data-comment="post"]').click();
  await until("the second comment", async () => (await page.locator(".rv-thread").count()) >= 1 && (await page.locator(".rv-dock").innerText()).includes("Live is on."));
  await page.locator('[data-review-tab="jobs"]').click();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await page.locator(".rv-job").count(), 1, "a comment does not start a Live re-run");
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ autoRun: false }));

  // ---- Review on: an attached agent's edit waits; rejected; then accepted and undone ----
  await page.keyboard.press("Control+Alt+r");
  await until("review on", () => page.evaluate(() => (window as any).latchworks.useCollab.getState().review === true));
  const a = agent(["--project", dir]);
  await a.init();
  await a.tool("describe_circuit", { cell: "miller_opamp" });
  await until("the agent attached", () => page.evaluate(() => (window as any).latchworks.useCollab.getState().agents.length === 1));
  await until("the agent seeing review on", async () => (await a.tool("review_comments", { action: "list" })).length > 0);
  const said = await a.tool("patch_schematic", setCC("2p"));
  assert.match(said, /This change is a proposal/, "the agent is told its edit waits for review");
  await page.locator('[data-review="banner"]').waitFor();
  assert.equal(await cc(), 1e-12, "the design on screen is unchanged");
  assert.match(await page.locator('[data-review="banner"]').innerText(), /Claude proposes: CC value 1p → 2p/);
  await page.locator('[data-review="banner"]').getByRole("button", { name: "Review" }).click();
  await page.getByRole("dialog", { name: "Compare versions" }).waitFor();
  assert.match(await page.locator(".cmp-head h2").innerText(), /Proposal for/);
  assert.match(await page.locator(".cmp-list").innerText(), /CC/);
  await shot("v3-proposal-compare");
  await page.locator('[data-review="cmp-reject"]').click();
  await until("the proposal gone", async () => (await page.locator('[data-review="banner"]').count()) === 0);
  assert.equal(await cc(), 1e-12);
  await until("the agent seeing the rejection", async () => !/value[^\n]*2p|2e-12/.test(await a.tool("describe_circuit", { cell: "miller_opamp" })), 4000);

  await a.tool("patch_schematic", setCC("3p"));
  await page.locator('[data-review="banner"]').waitFor();
  await page.locator('[data-review="banner"]').getByRole("button", { name: "Accept" }).click();
  await until("the accepted edit", async () => (await cc()) === 3e-12, 3000);
  await until("the accepted edit saved", () => readFileSync(cellFile, "utf8").includes("3e-12"));
  await page.locator("canvas.sheet").click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("Control+z");
  await until("Ctrl+Z taking the accepted proposal back", async () => (await cc()) === 1e-12, 3000);
  await a.stop();

  // ---- Review on, agent writing the folder: the change waits; rejected, the folder is written back ----
  const b = agent(["--project", dir, "--no-app"]);
  await b.init();
  await until("the window saved", () => !readFileSync(cellFile, "utf8").includes("3e-12"));
  await b.tool("patch_schematic", setCC("4p"));
  await page.locator('[data-review="banner"]').waitFor({ timeout: 6000 });
  assert.match(await page.locator('[data-review="banner"]').innerText(), /The project folder proposes/);
  assert.equal(await cc(), 1e-12);
  await shot("v4-folder-proposal");
  await page.locator('[data-review="banner"]').getByRole("button", { name: "Reject" }).click();
  await until("the folder written back", () => !readFileSync(cellFile, "utf8").includes("4e-12"));
  await b.tool("patch_schematic", setCC("5p"));
  await page.locator('[data-review="banner"]').waitFor({ timeout: 6000 });
  await page.locator('[data-review="banner"]').getByRole("button", { name: "Accept" }).click();
  await until("the folder change accepted", async () => (await cc()) === 5e-12, 3000);
  await b.stop();

  // ---- Review off again: the default, direct mode ----
  await page.keyboard.press("Control+Alt+r");
  await until("review off", () => page.evaluate(() => (window as any).latchworks.useCollab.getState().review === false));
  assert.deepEqual(errors, [], errors.join("\n"));
  console.log(`review e2e passed; screenshots in ${shots}`);
} finally {
  await browser.close();
  stopAll();
  rmSync(work, { recursive: true, force: true });
}
