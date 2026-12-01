// Review mode for AI agents (src/collab/review.ts): an agent's edits wait in a staging copy
// until the user accepts (one undo step) or rejects them (the agent sees them taken back).
// Run with `node --test test/review.test.ts` in app/.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { Awareness } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { AgentHub } from "../src/collab/agent-link.ts";
import { ReviewGate } from "../src/collab/review.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import type { Project } from "../../core/model/types.ts";

const awarenesses: Awareness[] = [];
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
        wires: [],
        sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
      },
    ],
  } as Project;
}

const setValue = (p: Project, id: string, value: number): Project => ({ ...p, cells: p.cells.map((c) => ({ ...c, parts: c.parts.map((x) => (x.id === id ? { ...x, value } : x)) })) });
const value = (p: Project, id: string) => p.cells[0].parts.find((x) => x.id === id)?.value;

/** An agent connected through the hub, like tools/mcp-server.ts. */
function agentPeer(hub: () => AgentHub, conn: number) {
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  const send = (msg: Uint8Array) => hub().receive(conn, msg);
  doc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    send(encoding.toUint8Array(enc));
  });
  return {
    doc,
    shared,
    deliver(data: string | Uint8Array) {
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
      if (decoding.readVarUint(dec) !== 0) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.readSyncMessage(dec, enc, doc, "remote");
      if (encoding.length(enc) > 1) send(encoding.toUint8Array(enc));
    },
    edit(fn: (p: Project) => Project) {
      const prev = shared.read();
      doc.transact(() => writeProject(doc, prev, fn(prev)), "agent");
    },
  };
}

function setup() {
  const main = new Y.Doc();
  main.transact(() => writeProject(main, null, sample()), "start");
  const shared = new SharedProject(main);
  const awareness = new Awareness(main);
  awarenesses.push(awareness);
  const undo = new Y.UndoManager([main.getMap("project"), main.getMap("cells"), main.getMap("comments")], { trackedOrigins: new Set(["local"]), captureTimeout: 0 });
  const gate = new ReviewGate(main);
  let agent: ReturnType<typeof agentPeer> | null = null;
  const hub: AgentHub = new AgentHub(gate.staging, awareness, { send: (_c, d) => agent?.deliver(d), close: () => {} });
  agent = agentPeer(() => hub, 1);
  hub.add(1, { name: "Claude" });
  const user = (fn: (p: Project) => Project) => {
    const prev = shared.read();
    main.transact(() => writeProject(main, prev, fn(prev)), "local");
  };
  return { main, shared, gate, hub, agent, undo, user };
}

test("an agent's edit waits as a proposal; the design on screen does not change", () => {
  const t = setup();
  let changes = 0;
  t.gate.onChange(() => changes++);
  assert.deepEqual(t.agent.shared.read(), t.shared.read(), "the agent receives the open project");
  t.agent.edit((p) => setValue(p, "cc", 2e-12));
  assert.equal(value(t.shared.read(), "cc"), 1e-12, "the window's document is unchanged");
  assert.equal(t.gate.pending(), true);
  assert.deepEqual(t.gate.agents(), ["Claude"]);
  assert.equal(value(t.gate.proposed(), "cc"), 2e-12);
  assert.equal(value(t.gate.base(), "cc"), 1e-12);
  assert.ok(changes >= 1);
});

test("the user's edits reach the agent while a proposal waits, and accepting merges both as one undo step", () => {
  const t = setup();
  t.agent.edit((p) => setValue(p, "cc", 2e-12));
  t.user((p) => setValue(p, "r1", 2000));
  assert.equal(value(t.agent.shared.read(), "r1"), 2000, "the agent works on the current design");
  assert.equal(value(t.gate.proposed(), "r1"), 2000);
  const before = t.undo.undoStack.length;
  t.gate.accept("local");
  assert.equal(t.gate.pending(), false);
  assert.equal(value(t.shared.read(), "cc"), 2e-12);
  assert.equal(value(t.shared.read(), "r1"), 2000);
  assert.equal(t.undo.undoStack.length, before + 1, "accepting is one undo step");
  t.undo.undo();
  assert.equal(value(t.shared.read(), "cc"), 1e-12, "Ctrl+Z takes the accepted proposal back");
  assert.equal(value(t.shared.read(), "r1"), 2000, "and leaves the user's own edit");
});

test("rejecting takes the agent's changes back, for the agent too", () => {
  const t = setup();
  t.agent.edit((p) => ({ ...setValue(p, "cc", 5e-12), cells: p.cells.map((c) => ({ ...c, parts: [...c.parts.map((x) => (x.id === "cc" ? { ...x, value: 5e-12 } : x)), { id: "r9", kind: "res", x: 200, y: 0, rot: 0, flip: false, name: "R9", value: 10 } as never] })) }));
  assert.equal(t.gate.proposed().cells[0].parts.length, 3);
  t.gate.reject();
  assert.equal(t.gate.pending(), false);
  assert.deepEqual(t.gate.proposed(), t.shared.read());
  assert.equal(value(t.agent.shared.read(), "cc"), 1e-12, "the agent sees the value taken back");
  assert.equal(t.agent.shared.read().cells[0].parts.length, 2, "and the added part gone");
  // A later proposal is judged on its own.
  t.agent.edit((p) => setValue(p, "r1", 47));
  t.gate.accept("local");
  assert.equal(value(t.shared.read(), "r1"), 47);
  assert.equal(value(t.shared.read(), "cc"), 1e-12, "the rejected change stays out");
  assert.equal(t.shared.read().cells[0].parts.length, 2);
});

test("turning review off hands the agent the real document again", () => {
  const t = setup();
  t.hub.setDoc(t.main);
  t.gate.destroy();
  t.agent.edit((p) => setValue(p, "cc", 9e-12));
  assert.equal(value(t.shared.read(), "cc"), 9e-12, "edits apply directly again");
  // And on: a fresh gate between them.
  const gate = new ReviewGate(t.main);
  t.hub.setDoc(gate.staging);
  t.agent.edit((p) => setValue(p, "cc", 3e-12));
  assert.equal(value(t.shared.read(), "cc"), 9e-12);
  assert.equal(gate.pending(), true);
  gate.destroy();
});
