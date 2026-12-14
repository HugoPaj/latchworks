// Review mode in a live session (src/collab/review-session.ts): an agent that joins through a
// relay proposes instead of editing while anyone in the session holds review on; a person's
// window accepts (one undo step, merged with concurrent edits) or rejects; an agent that ignores
// the setting is seen. Plain Yjs documents linked in memory, then a real relay (E2EE and
// plaintext) with the MCP server's connectSession.
// Run with `node --test test/review-relay.test.ts` in app/.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { startRelay } from "../../relay/relay.js";
import { Connection } from "../src/collab/connection.ts";
import { ReviewGate } from "../src/collab/review.ts";
import { acceptProposal, agentWrites, AgentReview, fieldChanges, pendingProposals, previewProposal, rejectProposal, reviewHolders, sessionReviewOn, setReviewHold } from "../src/collab/review-session.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { connectSession } from "../../tools/mcp-session.ts";
import type { Project } from "../../core/model/types.ts";

function sample(name = "demo"): Project {
  return {
    format: "latchworks.project/0",
    name,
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
const LOCAL = "local";

/** Peers in one room: every update reaches every other document, as through a relay. */
function room() {
  const docs: Y.Doc[] = [];
  const REMOTE = { remote: true };
  const join = (doc: Y.Doc) => {
    for (const other of docs) Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), REMOTE);
    for (const other of docs) Y.applyUpdate(other, Y.encodeStateAsUpdate(doc), REMOTE);
    doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      for (const other of docs) if (other !== doc) Y.applyUpdate(other, u, REMOTE);
    });
    docs.push(doc);
    return doc;
  };
  return { join, REMOTE };
}

function person(r: ReturnType<typeof room>, initial?: Project) {
  const doc = r.join(new Y.Doc());
  if (initial) doc.transact(() => writeProject(doc, null, initial), "start");
  const shared = new SharedProject(doc);
  const undo = new Y.UndoManager([doc.getMap("project"), doc.getMap("cells"), doc.getMap("comments")], { trackedOrigins: new Set([LOCAL]), captureTimeout: 0 });
  return {
    doc,
    shared,
    undo,
    edit(fn: (p: Project) => Project) {
      const prev = shared.read();
      doc.transact(() => writeProject(doc, prev, fn(prev)), LOCAL);
    },
  };
}

function agent(r: ReturnType<typeof room>, name = "Codex") {
  const doc = r.join(new Y.Doc());
  const notices: string[] = [];
  const review = new AgentReview(doc, { name: () => name, onNotice: (t) => notices.push(t) });
  return { doc, review, notices, edit: (fn: (p: Project) => Project) => review.write(fn(review.read())) };
}

test("review off: an agent's edit goes straight into the session", () => {
  const r = room();
  const ana = person(r, sample());
  const bot = agent(r);
  assert.equal(sessionReviewOn(bot.doc), false);
  bot.edit((p) => setValue(p, "r1", 2000));
  assert.equal(value(ana.shared.read(), "r1"), 2000);
  assert.equal(pendingProposals(ana.doc).length, 0);
  assert.equal(bot.review.note(), null);
});

test("review on: the agent's edit is held as a proposal; accepting applies it in one undo step", () => {
  const r = room();
  const ana = person(r, sample());
  const bot = agent(r);
  setReviewHold(ana.doc, "ana-key", "Ana", true);
  assert.equal(sessionReviewOn(bot.doc), true);
  assert.deepEqual(reviewHolders(bot.doc).map((h) => h.name), ["Ana"]);

  bot.edit((p) => setValue(p, "r1", 2000));
  bot.edit((p) => setValue(p, "cc", 2e-12));
  // The agent sees its own change; the session does not.
  assert.equal(value(bot.review.read(), "r1"), 2000);
  assert.equal(value(ana.shared.read(), "r1"), 1000);
  assert.match(bot.review.note() ?? "", /Waiting for review: .*Ana reviews/);

  const [rec] = pendingProposals(ana.doc);
  assert.equal(rec.agent, "Codex");
  assert.equal(rec.client, bot.doc.clientID);
  const pre = previewProposal(ana.doc, rec, ana.shared.read());
  assert.equal(pre.problem, null);
  assert.equal(value(pre.proposed, "r1"), 2000);
  assert.match(pre.summary, /R1 value 1k → 2k/);
  assert.deepEqual(pre.overlaps, []);

  const res = acceptProposal(ana.doc, rec.id, "Ana", LOCAL, { expected: rec.updated });
  assert.equal(res.ok, true);
  assert.equal(value(ana.shared.read(), "r1"), 2000);
  assert.equal(value(ana.shared.read(), "cc"), 2e-12);
  assert.equal(pendingProposals(ana.doc).length, 0);
  assert.match(bot.notices.join("\n"), /Ana accepted your proposal \((?!your change\))[^)]+\)/);
  assert.equal(bot.review.pendingId(), null);

  // One Ctrl+Z takes the whole proposal back.
  assert.equal(ana.undo.undoStack.length, 1);
  ana.undo.undo();
  assert.equal(value(ana.shared.read(), "r1"), 1000);
  assert.equal(value(ana.shared.read(), "cc"), 1e-12);
  assert.equal(value(bot.review.read(), "r1"), 1000);
});

test("rejecting takes the agent's change back on its side; the session never had it", () => {
  const r = room();
  const ana = person(r, sample());
  const bob = person(r);
  const bot = agent(r);
  setReviewHold(bob.doc, "bob-key", "Bob", true);
  bot.edit((p) => setValue(p, "r1", 5000));
  const [rec] = pendingProposals(ana.doc);
  assert.ok(rejectProposal(ana.doc, rec.id, "Ana"));
  assert.equal(value(bot.review.read(), "r1"), 1000);
  assert.equal(value(bob.shared.read(), "r1"), 1000);
  assert.match(bot.notices.join("\n"), /Ana rejected your proposal \((?!your change\))[^)]+\)/);
  assert.equal(pendingProposals(bob.doc).length, 0);
  // Its next edit is a new proposal on the current design.
  bot.edit((p) => setValue(p, "cc", 3e-12));
  const [next] = pendingProposals(bob.doc);
  assert.notEqual(next.id, rec.id);
  assert.equal(value(previewProposal(bob.doc, next).proposed, "r1"), 1000);
});

test("a concurrent human edit merges; one on the same field is named as an overlap", () => {
  const r = room();
  const ana = person(r, sample());
  const bot = agent(r);
  setReviewHold(ana.doc, "ana-key", "Ana", true);
  bot.edit((p) => setValue(p, "r1", 2000));
  // While the proposal waits, Ana changes another part: the agent sees it, the proposal keeps applying.
  ana.edit((p) => setValue(p, "cc", 5e-12));
  assert.equal(value(bot.review.read(), "cc"), 5e-12);
  assert.equal(value(bot.review.read(), "r1"), 2000);
  let [rec] = pendingProposals(ana.doc);
  let pre = previewProposal(ana.doc, rec);
  assert.deepEqual(pre.overlaps, []);
  assert.equal(value(pre.proposed, "cc"), 5e-12);

  // Now she changes the same field the agent changed.
  ana.edit((p) => setValue(p, "r1", 3300));
  [rec] = pendingProposals(ana.doc);
  pre = previewProposal(ana.doc, rec);
  assert.deepEqual(pre.overlaps, ["R1 value"]);
  const res = acceptProposal(ana.doc, rec.id, "Ana", LOCAL);
  assert.ok(res.ok && res.overlaps.includes("R1 value"));
  // Both peers end on the same design either way (the CRDT decides the field).
  assert.equal(value(ana.shared.read(), "cc"), 5e-12);
  assert.equal(value(ana.shared.read(), "r1"), value(bot.review.read(), "r1"));
});

test("a proposal changed while the person looked is refused; later edits wait as a new proposal", () => {
  const r = room();
  const ana = person(r, sample());
  const bot = agent(r);
  setReviewHold(ana.doc, "ana-key", "Ana", true);
  bot.edit((p) => setValue(p, "r1", 2000));
  const seen = pendingProposals(ana.doc)[0];
  bot.edit((p) => setValue(p, "cc", 4e-12));
  const stale = acceptProposal(ana.doc, seen.id, "Ana", LOCAL, { expected: seen.updated });
  assert.equal(stale.ok, false);
  const now = pendingProposals(ana.doc)[0];
  assert.equal(now.id, seen.id);
  assert.ok(acceptProposal(ana.doc, now.id, "Ana", LOCAL, { expected: now.updated }).ok);
  assert.equal(value(ana.shared.read(), "cc"), 4e-12);
  assert.equal(bot.review.pendingId(), null);
});

test("an agent that ignores the setting is seen writing into the design; an accepted proposal is not", () => {
  const r = room();
  const ana = person(r, sample());
  const legacy = r.join(new Y.Doc());
  const bot = agent(r);
  setReviewHold(ana.doc, "ana-key", "Ana", true);
  const agents = new Set([legacy.clientID, bot.doc.clientID]);
  const seen: number[][] = [];
  ana.doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.origin === r.REMOTE) seen.push(agentWrites(tr, agents));
  });
  // The new agent: its proposal record is in the document, not in the design.
  bot.edit((p) => setValue(p, "r1", 2000));
  assert.deepEqual(seen.flat(), []);
  // An older MCP server writes straight in.
  const view = new SharedProject(legacy);
  const prev = view.read();
  legacy.transact(() => writeProject(legacy, prev, setValue(prev, "cc", 9e-12)), "agent");
  assert.deepEqual(seen.flat(), [legacy.clientID]);
  seen.length = 0;
  // A person accepting an agent's changes made on this computer (review.ts) is not flagged in other
  // windows, although they carry that agent's own client id.
  const bob = person(r);
  const bobSeen: number[] = [];
  const local = new Y.Doc();
  bob.doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (tr.origin === r.REMOTE) bobSeen.push(...agentWrites(tr, new Set([...agents, local.clientID])));
  });
  const gate = new ReviewGate(ana.doc);
  Y.applyUpdate(local, Y.encodeStateAsUpdate(gate.staging));
  local.on("update", (u: Uint8Array) => Y.applyUpdate(gate.staging, u, { name: "Local agent" }));
  const lv = new SharedProject(local);
  const lp = lv.read();
  local.transact(() => writeProject(local, lp, setValue(lp, "cc", 6e-12)));
  assert.deepEqual(gate.agents(), ["Local agent"]);
  gate.accept(LOCAL);
  assert.equal(value(bob.shared.read(), "cc"), 6e-12);
  assert.deepEqual(bobSeen, []);
  gate.destroy();
  lv.destroy();
  view.destroy();
});

test("a proposal that touches the review settings is refused; letting go of review drops absent holders", () => {
  const r = room();
  const ana = person(r, sample());
  setReviewHold(ana.doc, "ana-key", "Ana", true);
  setReviewHold(ana.doc, "gone-key", "Gone", true);
  // A forged proposal whose update also clears the holders.
  const fork = new Y.Doc();
  Y.applyUpdate(fork, Y.encodeStateAsUpdate(ana.doc));
  fork.getMap("reviewHolders").clear();
  const update = Y.encodeStateAsUpdate(fork, Y.encodeStateVector(ana.doc));
  ana.doc.getMap("reviewProposals").set("p-forged", { v: 1, agent: "Mallory", client: 1, at: 1, updated: 1, summary: "", update, changes: [] });
  const res = acceptProposal(ana.doc, "p-forged", "Ana", LOCAL);
  assert.equal(res.ok, false);
  assert.match((res as { problem: string }).problem, /review settings/);
  assert.equal(reviewHolders(ana.doc).length, 2);
  setReviewHold(ana.doc, "ana-key", "Ana", false, new Set(["ana-key"]));
  assert.equal(sessionReviewOn(ana.doc), false);
});

test("fieldChanges keys items by id", () => {
  const a = sample();
  const b = setValue(a, "r1", 47);
  const { changes } = fieldChanges(a, b);
  assert.deepEqual(changes, [{ path: ["cells", "#c1", "parts", "#r1", "value"], from: "1000", to: "47" }]);
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, check: () => boolean, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await wait(25);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

for (const e2ee of [true, false]) {
  test(`through a relay (${e2ee ? "end-to-end encrypted" : "plaintext"}): the MCP server's edits wait for a person's decision`, async () => {
    const relay = await startRelay({ port: 0, host: "127.0.0.1" });
    const roomId = `review-relay-${e2ee ? "e2ee" : "plain"}`;
    const secret = "SecretKeyForReviewRelay0123456789abc";
    const doc = new Y.Doc();
    const shared = new SharedProject(doc);
    doc.transact(() => writeProject(doc, null, sample("RELAY_REVIEW")), "start");
    const aw = new Awareness(doc);
    aw.setLocalState({ name: "Ana", color: "#1c7ed6" });
    const conn = new Connection(relay.url, roomId, secret, doc, aw, () => {}, { e2ee });
    try {
      await conn.whenSynced(5000);
      setReviewHold(doc, "ana-key", "Ana", true);
      const { store, live } = await connectSession(`${relay.url}#${roomId}.${secret}`, "MCP Agent", () => sample("FALLBACK"), () => {}, { e2ee });
      try {
        await until("the agent sees review on", () => live.review?.held() === true);
        store.write(setValue(store.read(), "r1", 2200));
        assert.equal(value(store.read(), "r1"), 2200);
        await until("Ana sees the proposal", () => pendingProposals(doc).length === 1);
        assert.equal(value(shared.read(), "r1"), 1000);
        assert.match(live.reviewNote?.() ?? "", /Waiting for review/);
        const rec = pendingProposals(doc)[0];
        assert.equal(rec.agent, "MCP Agent");
        assert.ok(acceptProposal(doc, rec.id, "Ana", LOCAL).ok);
        assert.equal(value(shared.read(), "r1"), 2200);
        await until("the agent hears it was accepted", () => live.review!.pendingId() === null);
        assert.match((live.reviewNotices?.() ?? []).join("\n"), /Ana accepted/);

        // Rejected: the agent's view goes back.
        store.write(setValue(store.read(), "cc", 7e-12));
        await until("second proposal", () => pendingProposals(doc).length === 1);
        assert.ok(rejectProposal(doc, pendingProposals(doc)[0].id, "Ana"));
        await until("the agent sees it taken back", () => value(store.read(), "cc") === 1e-12);
        assert.equal(value(shared.read(), "cc"), 1e-12);

        // Review off: straight through.
        setReviewHold(doc, "ana-key", "Ana", false);
        await until("the agent sees review off", () => live.review?.held() === false);
        store.write(setValue(store.read(), "cc", 8e-12));
        await until("Ana receives the direct edit", () => value(shared.read(), "cc") === 8e-12);
      } finally {
        live.close();
        await wait(60);
      }
    } finally {
      conn.destroy();
      aw.destroy();
      shared.destroy();
      doc.destroy();
      await relay.close();
    }
  });
}

test("the window (session.ts): a relay agent's proposal shows, is accepted in one step, and an agent that ignores review is caught and undone", async () => {
  if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
    (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
  }
  const { useApp } = await import("../src/store.ts");
  const { collab, review, useCollab } = await import("../src/collab/session.ts");
  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  useApp.setState({ project: sample("WINDOW_REVIEW"), dir: "/tmp/lw-review-relay", cellId: "c1" });
  const opened: { close(): void }[] = [];
  try {
    const link = collab.start(relay.url, "Ana");
    await until("relay connected", () => useCollab.getState().status === "connected");
    review.set(true);
    await until("the session reviews", () => useCollab.getState().sessionReview.on);
    assert.deepEqual(useCollab.getState().sessionReview.holders, ["you"]);

    const { store, live } = await connectSession(link, "Claude", () => sample("X"), () => {});
    opened.push(live);
    await until("the agent sees review on", () => live.review!.held());
    store.write(setValue(store.read(), "r1", 4700));
    await until("Ana's window lists the proposal", () => useCollab.getState().remote.length === 1);
    const [p] = useCollab.getState().remote;
    assert.equal(p.agents[0], "Claude");
    assert.match(p.summary, /R1 value 1k → 4\.7k/);
    assert.equal(value(useApp.getState().project!, "r1"), 1000);
    assert.equal(value(review.projects(p.id)!.proposed, "r1"), 4700);
    // Review cannot be turned off while it waits.
    review.set(false);
    assert.equal(useCollab.getState().review, true);
    review.accept(p.id);
    assert.equal(value(useApp.getState().project!, "r1"), 4700);
    await until("the list empties", () => useCollab.getState().remote.length === 0);
    await until("the agent hears it", () => live.review!.pendingId() === null);

    // An older MCP server writes into the shared document directly.
    const old = await connectSession(link, "Old agent", () => sample("X"), () => {});
    opened.push(old.live);
    await until("Ana sees the old agent", () => useCollab.getState().peers.some((x) => x.name === "Old agent" && x.agent));
    const before = old.live.doc;
    const view = new SharedProject(before);
    const cur = view.read();
    before.transact(() => writeProject(before, cur, setValue(cur, "cc", 9e-12)), "agent");
    view.destroy();
    await until("Ana's window flags it", () => useCollab.getState().direct.length === 1);
    assert.equal(useCollab.getState().direct[0].agent, "Old agent");
    assert.equal(value(useApp.getState().project!, "cc"), 9e-12);
    review.undoDirect(useCollab.getState().direct[0].key);
    assert.equal(value(useApp.getState().project!, "cc"), 1e-12);
    assert.equal(value(useApp.getState().project!, "r1"), 4700);
    await until("the undo reaches the agents", () => value(store.read(), "cc") === 1e-12);

    // Rejected through the window.
    store.write(setValue(store.read(), "cc", 2e-12));
    await until("second proposal", () => useCollab.getState().remote.length === 1);
    review.reject(useCollab.getState().remote[0].id);
    await until("the agent sees it taken back", () => value(store.read(), "cc") === 1e-12);

    review.set(false);
    assert.equal(useCollab.getState().review, false);
    await until("the agent sees review off", () => !live.review!.held());
  } finally {
    for (const l of opened) l.close();
    collab.leave();
    useApp.setState({ project: null });
    await wait(60);
    await relay.close();
  }
});

test("the MCP server in a relay session: its tool reply says the edit waits for review, and the next one says what was decided", async () => {
  const { createMcpServer, handleJsonRpc } = await import("../../tools/mcp-server.ts");
  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  const roomId = "review-relay-mcp";
  const secret = "SecretKeyForReviewRelayMcp0123456789";
  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  doc.transact(() => writeProject(doc, null, sample("MCP_REVIEW")), "start");
  const aw = new Awareness(doc);
  aw.setLocalState({ name: "Ana", color: "#1c7ed6" });
  const conn = new Connection(relay.url, roomId, secret, doc, aw, () => {});
  const server = await createMcpServer({ session: `${relay.url}#${roomId}.${secret}`, name: "Claude", log: () => {} });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as { result: { content: { text: string }[]; isError?: boolean } };
    return r.result;
  };
  try {
    await conn.whenSynced(5000);
    setReviewHold(doc, "ana-key", "Ana", true);
    await until("the server sees review on", () => server.live!.review!.held());
    const added = await call("review_comments", { action: "add", cell: "amp", part: "R1", text: "Why 1k?" });
    assert.ok(!added.isError, added.content.map((c) => c.text).join("\n"));
    assert.match(added.content.map((c) => c.text).join("\n"), /Waiting for review: .*Ana reviews AI edits in this session/s);
    await until("Ana sees the proposal", () => pendingProposals(doc).length === 1);
    assert.equal(shared.read().comments, undefined);
    assert.ok(acceptProposal(doc, pendingProposals(doc)[0].id, "Ana", LOCAL).ok);
    assert.equal(shared.read().comments?.[0].text, "Why 1k?");
    await until("the server hears it", () => server.live!.review!.pendingId() === null);
    const listed = await call("review_comments", { action: "list" });
    assert.match(listed.content.map((c) => c.text).join("\n"), /Ana accepted your proposal/);
    assert.doesNotMatch(listed.content.map((c) => c.text).join("\n"), /Waiting for review/);
  } finally {
    await server.close();
    await wait(60);
    conn.destroy();
    aw.destroy();
    shared.destroy();
    doc.destroy();
    await relay.close();
  }
});
