// Agents on this computer editing the open project (src/collab/agent-link.ts):
// run with `node --test test/agent-link.test.ts` in app/.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { AgentHub, describeEdit, mergeProjects, normalizePath, samePath } from "../src/collab/agent-link.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { toFiles } from "../src/model/files.ts";
import type { Project } from "../../core/model/types.ts";

// Awareness keeps a timer running; stop them all so the test run can end.
const awarenesses: Awareness[] = [];
const track = (a: Awareness) => (awarenesses.push(a), a);
after(() => awarenesses.forEach((a) => a.destroy()));

function sample(): Project {
  return {
    format: "latchworks.project/0",
    name: "demo",
    pdk: { id: "sky130", version: "1.0.0" },
    corner: "tt",
    cells: [
      {
        id: "c1",
        name: "amp",
        parts: [
          { id: "cc", kind: "cap", x: 0, y: 0, rot: 0, flip: false, name: "CC", value: 1e-12 },
          { id: "r1", kind: "res", x: 100, y: 0, rot: 0, flip: false, name: "R1", value: 1000 },
        ],
        wires: [{ id: "w1", x1: 40, y1: 0, x2: 0, y2: 0 }],
        sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
      },
    ],
  } as Project;
}

/** An agent at the other end of the link, the way tools/mcp-server.ts behaves. */
function agent() {
  const doc = new Y.Doc();
  const awareness = track(new Awareness(doc));
  const inbox: (string | Uint8Array)[] = [];
  let hub: AgentHub;
  let conn = 0;
  const send = (msg: Uint8Array) => hub.receive(conn, msg);
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    send(encoding.toUint8Array(enc));
  });
  return {
    doc,
    awareness,
    inbox,
    shared: new SharedProject(doc),
    attach(h: AgentHub, c: number) {
      hub = h;
      conn = c;
    },
    /** Handle what the hub sent, like the MCP server does. */
    deliver(data: string | Uint8Array) {
      inbox.push(data);
      if (typeof data === "string") {
        if (JSON.parse(data).t === "ok") {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 0);
          syncProtocol.writeSyncStep1(enc, doc);
          send(encoding.toUint8Array(enc));
        }
        return;
      }
      const dec = decoding.createDecoder(data);
      const type = decoding.readVarUint(dec);
      if (type === 0) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.readSyncMessage(dec, enc, doc, "remote");
        if (encoding.length(enc) > 1) send(encoding.toUint8Array(enc));
      } else applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), "remote");
    },
    announce(name: string) {
      awareness.setLocalState({ name, agent: true, cell: "c1" });
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 1);
      encoding.writeVarUint8Array(enc, encodeAwarenessUpdate(awareness, [doc.clientID]));
      send(encoding.toUint8Array(enc));
    },
  };
}

function setup() {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  doc.transact(() => writeProject(doc, null, sample()), "start");
  const awareness = track(new Awareness(doc));
  awareness.setLocalState({ name: "Me" });
  const agents = new Map<number, ReturnType<typeof agent>>();
  const closed: [number, string][] = [];
  let changes = 0;
  const hub = new AgentHub(doc, awareness, { send: (c, d) => agents.get(c)?.deliver(d), close: (c, r) => closed.push([c, r]) }, () => changes++);
  const connect = (conn: number, name: string) => {
    const a = agent();
    a.attach(hub, conn);
    agents.set(conn, a);
    hub.add(conn, { name });
    return a;
  };
  return { doc, shared, awareness, hub, connect, closed, changes: () => changes };
}

test("an agent receives the open project, and its edits land in the app's document as its own origin", () => {
  const app = setup();
  const undo = new Y.UndoManager([app.doc.getMap("project"), app.doc.getMap("cells")], { trackedOrigins: new Set(["local"]), captureTimeout: 0 });
  const a = app.connect(1, "Claude");
  assert.equal(JSON.parse(a.inbox[0] as string).t, "ok");
  assert.deepEqual(a.shared.read(), app.shared.read(), "the agent has the whole project after the first exchange");

  // The agent sets CC to 2p, as patch_schematic does.
  const origins: unknown[] = [];
  app.doc.on("afterTransaction", (tr: Y.Transaction) => origins.push(tr.origin));
  const prev = a.shared.read();
  const next = { ...prev, cells: prev.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "cc" ? { ...p, value: 2e-12 } : p)) })) };
  a.doc.transact(() => writeProject(a.doc, prev, next), "agent");
  assert.equal(app.shared.read().cells[0].parts[0].value, 2e-12);
  assert.ok(app.hub.isAgent(origins.at(-1)), "the edit arrived with the agent as origin");

  // The app's undo manager can take the agent's edit back when it tracks agents.
  undo.trackedOrigins.add(app.hub.list()[0]);
  const again = { ...next, cells: next.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "cc" ? { ...p, value: 3e-12 } : p)) })) };
  a.doc.transact(() => writeProject(a.doc, next, again), "agent");
  assert.equal(undo.undoStack.length, 1);
  undo.undo();
  assert.equal(app.shared.read().cells[0].parts[0].value, 2e-12);
  assert.equal(a.shared.read().cells[0].parts[0].value, 2e-12, "the undo reached the agent too");
});

test("edits made in the app reach every agent; one agent's edits reach the others", () => {
  const app = setup();
  const a = app.connect(1, "A");
  const b = app.connect(2, "B");
  const prev = app.shared.read();
  app.doc.transact(() => writeProject(app.doc, prev, { ...prev, name: "renamed" }), "local");
  assert.equal(a.shared.read().name, "renamed");
  assert.equal(b.shared.read().name, "renamed");
  const p2 = a.shared.read();
  a.doc.transact(() => writeProject(a.doc, p2, { ...p2, corner: "ff" }), "agent");
  assert.equal(b.shared.read().corner, "ff");
});

test("presence: an agent appears with its name and disappears when it disconnects", () => {
  const app = setup();
  const a = app.connect(7, "Claude");
  a.announce("Claude");
  const names = () => [...app.awareness.getStates().values()].map((s) => s.name).sort();
  assert.deepEqual(names(), ["Claude", "Me"]);
  assert.deepEqual(a.awareness.getStates().size, 2, "the agent sees the person too");
  app.hub.remove(7);
  assert.deepEqual(names(), ["Me"]);
  assert.equal(app.hub.list().length, 0);
  app.connect(8, "Other");
  app.hub.destroy();
  assert.deepEqual(app.closed, [[8, "project-closed"]]);
});

test("a garbled message closes only that agent", () => {
  const app = setup();
  app.connect(1, "A");
  app.hub.receive(1, new Uint8Array([0, 9, 9, 9]));
  assert.deepEqual(app.closed, [[1, "bad-message"]]);
  assert.equal(app.hub.list().length, 0);
});

test("paths: the same folder however it is written", () => {
  assert.ok(samePath("C:\\Users\\Ana\\My Chip\\", "c:/users/ana/my chip"));
  assert.ok(samePath("\\\\?\\C:\\x", "C:\\x"));
  assert.ok(samePath("/home/ana/chip/", "/home/ana/chip"));
  assert.ok(!samePath("/home/ana/Chip", "/home/ana/chip"), "case matters outside Windows");
  assert.equal(normalizePath("/"), "/");
});

test("mergeProjects keeps both sides' changes; the disk wins the same field", () => {
  const base = sample();
  const ours = { ...base, cells: base.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "r1" ? { ...p, value: 2000 } : p)) })) };
  const theirs = { ...base, cells: base.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "cc" ? { ...p, value: 2e-12 } : p)) })) };
  const merged = mergeProjects(base, ours, theirs);
  const parts = merged.cells[0].parts;
  assert.equal(parts.find((p) => p.id === "r1")!.value, 2000);
  assert.equal(parts.find((p) => p.id === "cc")!.value, 2e-12);
  assert.deepEqual(merged.cells[0].wires, base.cells[0].wires, "untouched wires keep their exact form");

  const clash = { ...base, cells: base.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "cc" ? { ...p, value: 5e-12 } : p)) })) };
  for (let i = 0; i < 20; i++) assert.equal(mergeProjects(base, clash, theirs).cells[0].parts.find((p) => p.id === "cc")!.value, 2e-12);
  // Nothing changed on our side: the result is the disk, file for file.
  assert.deepEqual(toFiles(mergeProjects(base, base, theirs)), toFiles(theirs));
});

test("describeEdit says what an agent changed, in a line", () => {
  const base = sample();
  const cc = { ...base, cells: base.cells.map((c) => ({ ...c, parts: c.parts.map((p) => (p.id === "cc" ? { ...p, value: 2e-12 } : p)) })) };
  assert.equal(describeEdit(base, cc), "CC value 1p → 2p");
  const added = { ...base, cells: base.cells.map((c) => ({ ...c, parts: [...c.parts, { id: "r9", kind: "res", x: 0, y: 0, rot: 0, flip: false, name: "R9", value: 10 }] })) } as Project;
  assert.equal(describeEdit(base, added), "added R9");
  assert.equal(describeEdit(base, { ...base, corner: "ss" }), "corner tt → ss");
  assert.equal(describeEdit(base, base), "changed the project");
});
