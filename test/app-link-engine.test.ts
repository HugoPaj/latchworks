// The MCP server attaching to the Latchworks app on this computer (tools/app-link.ts), against
// a stand-in for the app: a localhost listener that checks the key the way
// app/src-tauri/src/agent_link.rs does and hands messages to the app's AgentHub
// (app/src/collab/agent-link.ts). Needs `npm ci` in app/ (Yjs); no simulator.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as Y from "../app/node_modules/yjs/dist/yjs.mjs";
import { Awareness } from "../app/node_modules/y-protocols/awareness.js";
import { AgentHub } from "../app/src/collab/agent-link.ts";
import { SharedProject, writeProject } from "../app/src/collab/shared.ts";
import { createTemplateCell } from "../app/src/model/templates.ts";
import type { Project } from "../app/src/model/types.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { decodeFrames, encodeFrame, findApp } from "../tools/app-link.ts";
import { readProjectDir, writeProjectDir } from "../tools/cli.ts";
import { createMcpServer, handleJsonRpc, type McpServer } from "../tools/mcp-server.ts";

const pdk = loadPdk("sky130");
const temp = mkdtempSync(join(tmpdir(), "latchworks-applink-"));
const liveDir = join(temp, "live");
mkdirSync(liveDir);
process.env.LATCHWORKS_LIVE_DIR = liveDir;
const cleanups: (() => void | Promise<void>)[] = [];
after(async () => {
  for (const f of cleanups.reverse()) await f();
  rmSync(temp, { recursive: true, force: true });
});

function projectFolder(name: string): string {
  const dir = join(temp, name);
  const cell = createTemplateCell("miller_opamp", pdk, "miller_opamp");
  const project: Project = { format: "latchworks.project/0", name, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
  mkdirSync(dir, { recursive: true });
  writeProjectDir(dir, project);
  return dir;
}

/** A stand-in for the desktop app with `dir` open. */
async function fakeApp(dir: string, opts: { key?: string } = {}) {
  const key = opts.key ?? "k".repeat(40);
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  doc.transact(() => writeProject(doc, null, readProjectDir(dir)), "start");
  const awareness = new Awareness(doc);
  awareness.setLocalState({ name: "Ana" });
  const sockets = new Map<number, Socket>();
  const hub = new AgentHub(doc, awareness, {
    send: (c, d) => sockets.get(c)?.write(encodeFrame(d)),
    close: (c, reason) => {
      sockets.get(c)?.end(encodeFrame(JSON.stringify({ t: "error", reason })));
    },
  });
  let next = 1;
  const server: Server = createServer((sock) => {
    const conn = next++;
    let buf = Buffer.alloc(0);
    let hello = false;
    sock.on("data", (chunk) => {
      buf = decodeFrames(Buffer.concat([buf, chunk]), (data) => {
        if (!hello) {
          const h = JSON.parse(data as string);
          if (h.key !== key) return void sock.end(encodeFrame(JSON.stringify({ t: "error", reason: "wrong-key" })));
          hello = true;
          sockets.set(conn, sock);
          hub.add(conn, h);
          return;
        }
        hub.receive(conn, typeof data === "string" ? data : new Uint8Array(data));
      });
    });
    sock.on("close", () => (sockets.delete(conn), hub.remove(conn)));
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const file = join(liveDir, `${process.pid}-${port}.json`);
  writeFileSync(file, JSON.stringify({ format: "latchworks.live/0", pid: process.pid, port, key, project: dir, updated: Date.now() }));
  const stop = async () => {
    rmSync(file, { force: true });
    for (const s of sockets.values()) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    awareness.destroy();
  };
  cleanups.push(stop);
  return { doc, shared, hub, awareness, stop, port };
}

let id = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const res = (await handleJsonRpc(server, { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[]; isError?: boolean } };
  assert.ok(!res.result.isError, res.result.content[0]?.text);
  const text = res.result.content[0].text;
  return text.startsWith("{") ? JSON.parse(text) : text;
}

const ccValue = (p: Project) => p.cells[0].parts.find((x) => x.name === "CC")!.value;
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("an MCP server for an open project edits it live in the app, and falls back to the folder when the app goes away", async () => {
  const dir = projectFolder("live_chip");
  const before = readFileSync(join(dir, "cells", "miller_opamp.cell.json"), "utf8");
  const app = await fakeApp(dir);
  assert.equal(findApp(dir)?.port, app.port);
  assert.equal(findApp(join(dir, "..")), null);

  const logs: string[] = [];
  const server = await createMcpServer({ projectDir: dir, appLink: true, name: "Claude", log: (s) => logs.push(s) });
  cleanups.push(() => server.close());
  assert.equal(server.store.kind, "app", logs.join("\n"));
  await until(() => [...app.awareness.getStates().values()].some((s) => s.name === "Claude"));

  await callTool(server, "patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "2p" } }] });
  await until(() => ccValue(app.shared.read()) === 2e-12);
  assert.equal(readFileSync(join(dir, "cells", "miller_opamp.cell.json"), "utf8"), before, "the agent leaves saving to the app");

  // An edit in the app reaches the agent.
  const p = app.shared.read();
  app.doc.transact(() => writeProject(app.doc, p, { ...p, corner: "ff" }), "local");
  await until(() => server.store.read().corner === "ff");

  // The app quits: the next call works on the folder.
  await app.stop();
  await until(() => server.store.kind === "project");
  await callTool(server, "patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "3p" } }] });
  const after = readFileSync(join(dir, "cells", "miller_opamp.cell.json"), "utf8");
  const changed = after.split("\n").filter((line, i) => line !== before.split("\n")[i]);
  assert.equal(changed.length, 1, `a one-value edit changes one line of the cell file:\n${changed.join("\n")}`);
  assert.match(changed[0], /3e-12/);
});

test("the server attaches when the app opens the project later, and ignores apps with other projects or wrong keys", async () => {
  const dir = projectFolder("later_chip");
  const other = await fakeApp(projectFolder("other_chip"));
  const server = await createMcpServer({ projectDir: dir, appLink: true, log: () => {} });
  cleanups.push(() => server.close());
  assert.equal(server.store.kind, "project", "an app with another project open is left alone");
  await other.stop();

  const bad = await fakeApp(dir, { key: "x".repeat(40) });
  // The advertised key differs from the one the listener expects: the server must not hang.
  const file = join(liveDir, `${process.pid}-${bad.port}.json`);
  writeFileSync(file, JSON.stringify({ format: "latchworks.live/0", pid: process.pid, port: bad.port, key: "y".repeat(40), project: dir, updated: Date.now() }));
  server.appLookedAt = 0;
  await callTool(server, "describe_circuit", {});
  assert.equal(server.store.kind, "project");
  await bad.stop();

  const app = await fakeApp(dir);
  server.appLookedAt = 0;
  await callTool(server, "patch_schematic", { cell: "miller_opamp", ops: [{ op: "set_params", name: "CC", params: { value: "4p" } }] });
  assert.equal(server.store.kind, "app");
  await until(() => ccValue(app.shared.read()) === 4e-12);
});

test("a stale file from an app that is gone is ignored", () => {
  writeFileSync(join(liveDir, "999999999.json"), JSON.stringify({ format: "latchworks.live/0", pid: 999_999_999, port: 1, key: "k".repeat(40), project: temp, updated: Date.now() }));
  assert.equal(findApp(temp), null);
});
