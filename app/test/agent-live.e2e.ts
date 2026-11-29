// An AI agent editing the open project live, through the real UI in headless Chromium and the
// real MCP server (tools/mcp-server.ts over stdio, as Claude Code starts it). Starts its own
// dev backend and Vite on spare ports, with a private folder for the app's discovery file.
//
//   node test/agent-live.e2e.ts [screenshot-dir]
//
// Checks: the setup command and prompt in the Connect dialog; the agent attaching to the open
// window with only --project; its edit showing up live; Ctrl+Z undoing it; the autosaved file
// changing in one line; the Live peers list naming the agent and its edit; with the window
// closed, the agent working on the folder; and the window reloading a folder changed behind it.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createTemplateCell } from "../src/model/templates.ts";
import type { Project } from "../src/model/types.ts";
import { loadPdk } from "../../core/pdk-node.ts";
import { writeProjectDir } from "../../tools/cli.ts";

const shots = process.argv[2] ?? join(tmpdir(), "latchworks-shots");
mkdirSync(shots, { recursive: true });
const root = join(import.meta.dirname, "..", "..");
const work = mkdtempSync(join(tmpdir(), "latchworks-agent-e2e-"));
const liveDir = join(work, "live");
const uiPort = process.env.LATCHWORKS_UI_PORT ?? "5183";
const apiPort = process.env.LATCHWORKS_API_PORT ?? "5184";
const env = { ...process.env, LATCHWORKS_LIVE_DIR: liveDir, LATCHWORKS_UI_PORT: uiPort, LATCHWORKS_API_PORT: apiPort };

const children: ChildProcess[] = [];
const stopAll = () => children.forEach((c) => c.kill());
process.on("exit", stopAll);
const backend = spawn(process.execPath, [join(root, "tools", "dev-backend.ts")], { env, stdio: "ignore" });
const vite = spawn(process.execPath, [join(root, "app", "node_modules", "vite", "bin", "vite.js")], { cwd: join(root, "app"), env, stdio: "ignore" });
children.push(backend, vite);
for (let i = 0; ; i++) {
  const ok = await fetch(`http://localhost:${uiPort}/`).then((r) => r.ok).catch(() => false);
  const api = await fetch(`http://127.0.0.1:${apiPort}/api/listPdks`, { method: "POST", body: "{}" }).then((r) => r.ok).catch(() => false);
  if (ok && api) break;
  if (i > 120) throw new Error("the dev servers did not start");
  await new Promise((r) => setTimeout(r, 500));
}

// A project with a space in its folder name, as users have.
const pdk = loadPdk("sky130");
const dir = join(work, "my chips", "miller amp");
const cellFile = join(dir, "cells", "miller_opamp.cell.json");
mkdirSync(dir, { recursive: true });
const project: Project = { format: "latchworks.project/0", name: "miller amp", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [createTemplateCell("miller_opamp", pdk, "miller_opamp")] };
writeProjectDir(dir, project);
const original = readFileSync(cellFile, "utf8");

const executablePath = process.env.CHROMIUM ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find(existsSync);
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
let page = await context.newPage();
const errors: string[] = [];
const watch = (p: typeof page) => {
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
};
watch(page);
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`) });
const cc = () => page.evaluate(() => (window as any).latchworks.useApp.getState().project?.cells[0].parts.find((p: any) => p.name === "CC")?.value as number | undefined);
const until = async (what: string, ok: () => Promise<boolean> | boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function openProject() {
  // Vite may reload the page once while it optimizes dependencies on a first run.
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
  // The window advertises the open project for agents.
  await until("the discovery file", () => existsSync(liveDir) && readFileSync(join(liveDir, `${backend.pid}.json`), "utf8").includes("miller amp"));
}

/** The MCP server, started the way the setup command starts it, driven over stdio. */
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
    child,
    log: () => log,
    init: () => rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.0.0" } }),
    async tool(name: string, args: Record<string, unknown>) {
      const r = await rpc("tools/call", { name, arguments: args });
      assert.ok(!r.result?.isError, `${name}: ${r.result?.content?.[0]?.text ?? JSON.stringify(r.error)}\n${log}`);
      return r.result.content[0].text as string;
    },
    stop: () => new Promise<void>((r) => (child.once("exit", () => r()), child.stdin.end())),
  };
}

try {
  await openProject();

  // ---- The Connect dialog: one command to paste, one prompt to copy ----
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ modal: "agent" }));
  // The browser build fills in the checkout the dev backend runs from.
  await until("the checkout path", async () => !(await page.locator('[data-agent="setup-command"]').innerText()).includes("/path/to/"));
  const command = await page.locator('[data-agent="setup-command"]').innerText();
  assert.match(command, /^claude mcp add --scope user latchworks -- /);
  assert.ok(command.includes(`'${dir}'`), `the command names the project folder, quoted: ${command}`);
  assert.equal(await page.locator('[data-agent="starter-prompt"]').innerText(), "Use the latchworks tools to describe the open circuit.");
  await page.getByRole("button", { name: "Copy the setup command" }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  assert.equal(await page.getByText("relay.example.com").count(), 0, "no placeholder relay anywhere");
  await shot("a1-connect");
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ modal: null }));

  // ---- The agent attaches with only --project, and edits live ----
  const a = agent(["--project", dir]);
  await a.init();
  const described = await a.tool("describe_circuit", { cell: "miller_opamp" });
  assert.match(described, /CC/);
  await until("the agent in the peers list", () => page.evaluate(() => (window as any).latchworks.useCollab.getState().peers.some((p: any) => p.name === "Claude" && p.agent)));
  assert.equal(await page.evaluate(() => (window as any).latchworks.useCollab.getState().status), "local");
  const t0 = Date.now();
  await a.tool("patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "2p" } }] });
  await until("the edit in the window", async () => (await cc()) === 2e-12, 2000);
  console.log(`edit visible in the window ${Date.now() - t0} ms after the tool call started`);
  await until("the toast", () => page.locator(".toast", { hasText: "Claude" }).count().then((n) => n > 0), 2000).catch(() => {});
  await shot("a2-live-edit");

  // The window saves it; the file changes in exactly one line.
  await until("the autosave", () => readFileSync(cellFile, "utf8") !== original);
  const diff = (a: string, b: string) => b.split("\n").filter((line, i) => line !== a.split("\n")[i]);
  const changed = diff(original, readFileSync(cellFile, "utf8"));
  assert.equal(changed.length, 1, `one line changed:\n${changed.join("\n")}`);
  assert.match(changed[0], /2e-12/);

  // ---- Live peers: who is connected and what it just changed ----
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ modal: "agent" }));
  await page.getByRole("tab", { name: /Live peers/ }).click();
  await page.locator('[data-agent="last-change"]', { hasText: "CC value 1p → 2p" }).waitFor({ timeout: 3000 });
  await shot("a3-peers");
  await page.evaluate(() => (window as any).latchworks.useApp.setState({ modal: null }));

  // ---- Ctrl+Z in the window undoes the agent's edit, everywhere ----
  await page.locator("canvas.sheet").click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("Control+z");
  await until("the undo", async () => (await cc()) === 1e-12, 2000);
  await until("the undo saved", () => readFileSync(cellFile, "utf8") === original);

  // ---- An edit in the window reaches the agent ----
  await page.evaluate(() => (window as any).latchworks.actions.editProject((p: any) => ({ ...p, corner: "ff" })));
  await until("the agent seeing the window's edit", async () => /corner ff/.test(await a.tool("describe_circuit", { cell: "miller_opamp" })));

  // ---- The window closes: the agent carries on with the folder ----
  await page.close();
  await until("the agent leaving the window", () => a.log().includes("connection to the Latchworks app") || a.log().includes("closed"), 8000).catch(() => {});
  // The dev backend outlives the page; forget the project as the desktop app does when it quits.
  await fetch(`http://127.0.0.1:${apiPort}/api/agentLinkProject`, { method: "POST", body: JSON.stringify({ dir: null }) });
  await new Promise((r) => setTimeout(r, 1200));
  await a.tool("patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "3p" } }] });
  const onDisk = diff(original, readFileSync(cellFile, "utf8"));
  assert.equal(onDisk.length, 1, `folder mode: one line changed:\n${onDisk.join("\n")}`);
  assert.match(onDisk[0], /3e-12/);

  // Reopening the window shows the change.
  page = await context.newPage();
  watch(page);
  await openProject();
  assert.equal(await cc(), 3e-12);

  // ---- With --no-app the agent writes behind the window's back: it reloads, with a toast ----
  const b = agent(["--project", dir, "--no-app"]);
  await b.init();
  await b.tool("patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "4p" } }] });
  await until("the window reloading the folder", async () => (await cc()) === 4e-12, 4000);
  await page.locator(".toast", { hasText: "Updated from the project folder" }).waitFor({ timeout: 3000 });
  await shot("a4-reloaded");
  // An unsaved edit in the window and a change on disk both survive.
  await page.evaluate(() => (window as any).latchworks.actions.editProject((p: any) => ({ ...p, cells: p.cells.map((c: any) => ({ ...c, parts: c.parts.map((x: any) => (x.name === "CL" ? { ...x, value: 5e-12 } : x)) })) })));
  await b.tool("patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "6p" } }] });
  await until("both edits", async () => (await cc()) === 6e-12, 4000);
  await until("both edits saved", () => {
    const text = readFileSync(cellFile, "utf8");
    return text.includes("6e-12") && text.includes("5e-12");
  });
  await b.stop();
  await a.stop();
  assert.deepEqual(errors, [], errors.join("\n"));
  console.log(`agent-live e2e passed; screenshots in ${shots}`);
} finally {
  await browser.close();
  stopAll();
  rmSync(work, { recursive: true, force: true });
}
