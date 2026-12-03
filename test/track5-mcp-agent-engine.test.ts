// Track 5A end to end: the MCP server as a real subprocess over stdio driving ngspice on
// sky130 through a closed design loop (describe → patch → gm/ID → simulate → optimize → lint
// → layout/DRC/LVS/PEX → tapeout ZIP), and the server joining a live relay session as a Yjs
// peer whose edits and presence reach another participant in real time.

import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as awarenessProtocol from "../app/node_modules/y-protocols/awareness.js";
import * as Y from "../app/node_modules/yjs/dist/yjs.mjs";
import { decryptPayload, deriveRoomKeys, encryptPayload, frameAad } from "../app/src/collab/crypto.ts";
import { SharedProject, writeProject } from "../app/src/collab/shared.ts";
import { inverterCell } from "../app/src/model/examples.ts";
import type { Project } from "../core/model/types.ts";
import { validateGds } from "../core/gds.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { sha256Hex, unpackZip } from "../core/tapeout.ts";
import { writeProjectDir } from "../tools/cli.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const serverScript = join(root, "tools", "mcp-server.ts");
const relayScript = join(root, "relay", "server.js");
const pdk = loadPdk("sky130");

/** A JSON-RPC client over a child's stdio (newline-delimited). */
function mcpClient(child: ChildProcessWithoutNullStreams) {
  let buf = "";
  let id = 0;
  let stderr = "";
  const pending = new Map<number, (msg: any) => void>();
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => {
    buf += d;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
    }
  });
  const request = (method: string, params?: unknown, timeoutMs = 180_000) =>
    new Promise<any>((resolve, reject) => {
      const n = ++id;
      const t = setTimeout(() => reject(new Error(`${method} timed out. stderr:\n${stderr}`)), timeoutMs);
      pending.set(n, (m) => (clearTimeout(t), resolve(m)));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, ...(params !== undefined ? { params } : {}) }) + "\n");
    });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await request("tools/call", { name, arguments: args });
    assert.ok(r.result, `${name}: ${JSON.stringify(r.error)}`);
    assert.notEqual(r.result.isError, true, `${name} failed: ${r.result.content?.[0]?.text}\nstderr:\n${stderr}`);
    return r.result as { content: { type: string; text: string }[]; structuredContent: any };
  };
  const stop = () =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.on("exit", () => resolve());
      child.stdin.end();
      setTimeout(() => child.kill("SIGTERM"), 3000).unref();
    });
  return { request, call, stop, stderr: () => stderr };
}

async function initialize(c: ReturnType<typeof mcpClient>) {
  const init = await c.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "engine-test", version: "1" } });
  assert.equal(init.result.serverInfo.name, "latchworks");
  c.request("notifications/initialized").catch(() => {});
}

test("MCP over real stdio: closed-loop sky130 design → optimize → lint → layout → tapeout ZIP", { timeout: 600_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lw-mcp-"));
  try {
    const project: Project = { format: "latchworks.project/0", name: "mcp_chip", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ id: "c1", name: "amp", parts: [], wires: [], sim: { tran: false, stop: 1e-8, step: 1e-11, op: true } }] };
    writeProjectDir(dir, project);
    const child = spawn(process.execPath, [serverScript, "--project", dir, "--out", join(dir, "out")], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    const c = mcpClient(child);
    try {
      await initialize(c);
      const tools = (await c.request("tools/list")).result.tools;
      assert.equal(tools.length, 31);

      // 1. Look at the (empty) design.
      const d0 = await c.call("describe_circuit", { cell: "amp" });
      assert.match(d0.content[0].text, /Devices \(0\)/);

      // 2. Build an inverting gain stage semantically: no coordinates anywhere.
      const p = await c.call("patch_schematic", {
        cell: "amp",
        ops: [
          { op: "add_device", name: "MN", device: "nmos", params: { w: 1, l: 0.15 }, connections: { d: "out", g: "in", s: "0" } },
          { op: "add_device", name: "MP", device: "pmos", params: { w: 1, l: 0.15 }, connections: { d: "out", g: "in", s: "vdd" } },
          { op: "add_part", kind: "vsource", name: "VIN", props: { dc: 0.9 }, connections: { p: "in", n: "0" } },
          { op: "add_part", kind: "pin", name: "out", props: { dir: "out" } },
        ],
      });
      assert.equal(p.structuredContent.ok, true, JSON.stringify(p.structuredContent));
      assert.equal(p.structuredContent.checks.errors, 0);
      // Written to the project folder.
      const saved = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
      const cellFile = saved.cells.find((x: { name: string }) => x.name === "amp").file;
      assert.match(readFileSync(join(dir, cellFile), "utf8"), /"MN"/);
      const d1 = await c.call("describe_circuit", { cell: "amp" });
      assert.match(d1.content[0].text, /cmos_inverter: CMOS inverter MN\/MP: in → out/);

      // 3. Spec: the output must sit at mid-supply when the input does (a centred threshold).
      await c.call("set_specs", { cell: "amp", upsert: [{ name: "vout", analysis: "op", kind: "op", signal: "out", min: 0.86, max: 0.94 }] });

      // 4. gm/ID sizing of the NMOS with live ngspice characterization.
      const g = await c.call("size_with_gmid", { device: "nmos", gmId: 10, id: "20u", l: 0.15, applyTo: ["MN"], cell: "amp" });
      const sz = g.structuredContent.sizing;
      assert.equal(g.structuredContent.table.source, "ngspice");
      assert.ok(sz.w_um >= 0.42 && sz.w_um <= 100, `W ${sz.w_um}`);
      assert.ok(Math.abs(sz.gmId - 10) < 1, `gm/ID ${sz.gmId}`);
      // W, L, the finger count and m by the package's names; fT from the models' gate capacitance.
      assert.deepEqual(sz.params, { w: sz.w_um, l: 0.15, nf: sz.fingers, m: sz.m });
      assert.ok(sz.wFinger_um * sz.fingers - sz.w_um < 1e-9);
      assert.equal(sz.ftEstimated, false);
      assert.deepEqual(g.structuredContent.applied, [`set MN: w=${sz.w_um}, l=0.15, nf=${sz.fingers}, m=${sz.m}`]);

      // 5. Simulate: OP table with regions, spec value, custom measure.
      const s1 = await c.call("run_sim", { cell: "amp", measures: ["op: twice = 2*vmax(out)"], signals: ["out"] });
      const r1 = s1.structuredContent;
      assert.ok(r1.op.some((o: { device: string; region?: string }) => o.device === "MN" && o.region), JSON.stringify(r1.op));
      const vout0 = r1.measurements.find((m: { name: string }) => m.name === "vout").value;
      const twice = r1.measurements.find((m: { name: string }) => m.name === "twice").value;
      assert.ok(Math.abs(twice - 2 * vout0) < 1e-3, `${twice} vs ${vout0}`);
      assert.equal(r1.measurements[0].pass, false, `a wide NMOS and a narrow PMOS are off-centre (${vout0} V)`);
      const plot = await c.call("render_view_svg", { view: "schematic", cell: "amp" });
      assert.match(plot.content[0].text, /<svg[\s\S]*MN[\s\S]*<\/svg>$/);

      // 6. Optimize the PMOS width in an experiment, compare, promote.
      await c.call("experiment", { action: "fork", name: "opt", note: "centre the threshold" });
      const o = await c.call("optimize_circuit", { cell: "amp", experiment: "opt", params: [{ target: "MP.w", min: 0.42, max: 60, step: 0.01, scale: "log" }], maxEvals: 30, seed: 5 });
      assert.equal(o.structuredContent.best.feasible, true, o.structuredContent.message);
      assert.ok(o.structuredContent.best.values["MP.w"] > 1);
      const cmp = await c.call("experiment", { action: "compare", name: "opt", cell: "amp" });
      assert.match(cmp.structuredContent.verdict, /better/);
      await c.call("experiment", { action: "promote", name: "opt" });
      const s2 = await c.call("run_sim", { cell: "amp" });
      assert.equal(s2.structuredContent.measurements[0].pass, true, JSON.stringify(s2.structuredContent.measurements));

      // 7. Analog lint on the real operating point.
      const lint = await c.call("run_analog_lint", { cell: "amp", rerun: true });
      assert.equal(lint.structuredContent.checked.dc, true);
      assert.equal(lint.structuredContent.summary.errors, 0, JSON.stringify(lint.structuredContent.findings));

      // 8. Layout → DRC → LVS → PEX with the pre/post-layout comparison.
      const lay = await c.call("generate_and_verify_layout", { cell: "amp", simulate: true });
      const L = lay.structuredContent;
      assert.equal(L.drc.clean, true, JSON.stringify(L.drc));
      assert.equal(L.lvs.clean, true, L.lvs.summary);
      assert.ok(L.pex.totalCap_F > 0);
      assert.ok(Array.isArray(L.prePost.rows) && L.prePost.rows[0].name === "vout", JSON.stringify(L.prePost));
      const lsvg = await c.call("render_view_svg", { view: "layout", cell: "amp", ratsnest: true });
      assert.match(lsvg.content[0].text, /data-layer="MET1"/);

      // 9. Tapeout bundle: a valid ZIP with GDS, LEF, Liberty, SPICE, CACE and a SHA-256 manifest.
      const t = await c.call("build_tapeout_bundle", { cell: "amp", shuttle: "ihp-mpw" });
      const T = t.structuredContent;
      assert.ok(existsSync(T.zip), T.zip);
      const bytes = new Uint8Array(readFileSync(T.zip));
      assert.equal(sha256Hex(bytes), T.sha256);
      const files = unpackZip(bytes);
      for (const f of ["gds/amp.gds", "lef/amp.lef", "lib/amp.lib", "spice/amp.spice", "cace/cace.yaml", "manifest.json"]) assert.ok(files[f], `${f} in ${Object.keys(files).join(", ")}`);
      assert.ok(validateGds(files["gds/amp.gds"]).ok);
      const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
      assert.equal(manifest.pdk.id, "sky130");
      for (const f of manifest.files) assert.equal(f.sha256, sha256Hex(files[f.path]), f.path);
      assert.equal(T.lvsClean, true);
      assert.equal(T.drc, 0);
    } finally {
      await c.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- live session ----------

async function startRelay(): Promise<{ url: string; stop: () => Promise<void> }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 20000 + Math.floor(Math.random() * 30000);
    const child = spawn(process.execPath, [relayScript, "--port", String(port), "--host", "127.0.0.1"], { cwd: join(root, "relay"), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const ok = await new Promise<boolean>((resolve) => {
      child.stdout.on("data", (d) => ((out += d), String(d).includes("listening") && resolve(true)));
      child.stderr.on("data", (d) => (out += d));
      child.on("exit", () => resolve(false));
    });
    if (ok) return { url: `ws://127.0.0.1:${port}`, stop: () => new Promise((r) => (child.removeAllListeners("exit"), child.on("exit", () => r()), child.kill("SIGTERM"))) };
  }
  throw new Error("Could not start the relay. Run `npm ci` in relay/ first.");
}

/** A minimal app-like E2EE peer: handshake, encrypted Yjs sync and awareness, as app/src/collab/connection.ts does. */
async function peer(url: string, room: string, key: string, initial: Project | null) {
  const keys = await deriveRoomKeys(room, key);
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  if (initial) doc.transact(() => writeProject(doc, null, initial), "start");
  const awareness = new awarenessProtocol.Awareness(doc);
  awareness.setLocalState({ name: "Human", color: "#1c7ed6", cell: "", pointer: null, selection: { parts: [], wires: [] }, tool: "select" });
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  let sendChain = Promise.resolve();
  let recvChain = Promise.resolve();
  let replayDone = false;
  const enqueue = (type: number, payload: Uint8Array) => {
    sendChain = sendChain.then(async () => {
      if (ws.readyState !== 1) return;
      const packet = await encryptPayload(keys.encKey, payload, frameAad(room, type));
      if (ws.readyState !== 1) return;
      const out = new Uint8Array(1 + packet.byteLength);
      out[0] = type;
      out.set(packet, 1);
      ws.send(out);
    });
  };
  let synced!: () => void;
  const whenSynced = new Promise<void>((r) => (synced = r));
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin !== "remote" && replayDone) enqueue(0, u);
  });
  ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: 1, room, key: keys.authKey, e2ee: true }));
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      const msg = JSON.parse(e.data);
      if (msg.t === "synced") {
        recvChain = recvChain.then(() => {
          replayDone = true;
          const diff = Y.encodeStateAsUpdate(doc);
          if (diff.byteLength > 2 || (diff.byteLength === 2 && (diff[0] !== 0 || diff[1] !== 0))) enqueue(0, diff);
          enqueue(1, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
          synced();
        });
      }
      return;
    }
    const raw = new Uint8Array(e.data as ArrayBuffer);
    if (raw.byteLength < 2) return;
    const type = raw[0];
    const packet = raw.subarray(1);
    recvChain = recvChain.then(async () => {
      const plain = await decryptPayload(keys.encKey, packet, frameAad(room, type));
      if (type === 0 || type === 2) Y.applyUpdate(doc, plain, "remote");
      else if (type === 1) awarenessProtocol.applyAwarenessUpdate(awareness, plain, "remote");
    });
  };
  await whenSynced;
  await sendChain;
  return {
    doc,
    shared,
    awareness,
    close() {
      awareness.destroy();
      ws.close();
      doc.destroy();
    },
  };
}

async function until<T>(what: string, f: () => T | undefined | null | false, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("MCP live session: patch_schematic propagates to a Yjs peer in real time with Awareness presence", { timeout: 120_000 }, async () => {
  const relay = await startRelay();
  const room = `room${Date.now().toString(36)}`;
  const key = "k".repeat(8) + Math.random().toString(36).slice(2, 14).padEnd(12, "x");
  const project: Project = { format: "latchworks.project/0", name: "shared_chip", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
  project.cells.push(inverterCell(pdk));
  const human = await peer(relay.url, room, key, project);
  const child = spawn(process.execPath, [serverScript, "--session", `${relay.url}#${room}.${key}`, "--name", "Latchworks AI"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  const c = mcpClient(child);
  try {
    await initialize(c);
    // The agent sees the human's project.
    const d = await c.call("describe_circuit", { cell: "inverter" });
    assert.match(d.content[0].text, /# inverter/);
    assert.match(d.content[0].text, /cmos_inverter/);
    // The agent is present in the room under its name.
    const ai = await until("agent presence", () => [...human.awareness.getStates().values()].find((s) => s?.name === "Latchworks AI"));
    assert.equal(ai.agent, true);

    // The agent edits; the human's document gets it without anyone saving anything.
    const p = await c.call("patch_schematic", { cell: "inverter", ops: [{ op: "add_part", kind: "cap", name: "CLOAD", props: { value: "20f" }, connections: { p: "out", n: "0" } }] });
    assert.equal(p.structuredContent.ok, true, JSON.stringify(p.structuredContent));
    const part = await until("CLOAD in the peer's document", () => human.shared.read().cells[0].parts.find((x) => x.name === "CLOAD"));
    assert.equal(part.value, 20e-15);
    // The presence moved onto the part the agent just placed.
    const state = await until("cursor on CLOAD", () => [...human.awareness.getStates().values()].find((s) => s?.name === "Latchworks AI" && s.selection?.parts?.includes(part.id)));
    assert.equal(state.cell, human.shared.read().cells[0].id);
    assert.ok(state.pointer && typeof state.pointer.x === "number", JSON.stringify(state));
    assert.equal(state.tool, "place");

    // And the other way round: the human's edit reaches the agent.
    const cell = human.shared.read().cells[0];
    const next: Project = { ...human.shared.read(), cells: [{ ...cell, parts: cell.parts.map((x) => (x.name === "CLOAD" ? { ...x, value: 50e-15 } : x)) }] };
    human.doc.transact(() => writeProject(human.doc, human.shared.read(), next));
    const seen = await (async () => {
      for (let i = 0; i < 200; i++) {
        const t = (await c.call("describe_circuit", { cell: "inverter" })).content[0].text;
        if (/CLOAD cap 50fF/.test(t)) return t;
        await new Promise((r) => setTimeout(r, 50));
      }
      return "";
    })();
    assert.match(seen, /CLOAD cap 50fF/);
  } finally {
    await c.stop();
    human.close();
    await relay.stop();
  }
});
